import { createHash, X509Certificate } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IosXcodePreparationStore } from '../database/stores/ios-xcode-preparation-store.js'
import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'
import { IosSigningMaterialsService, parseSigningMaterialsPolicy } from './signing-materials.js'
import { inventoryBuildProduct, IosUnsignedBuildService, registrationDigest, type UnsignedBuildPolicy } from './unsigned-build.js'
import type { IosXcodeCatalogService } from './xcode-catalog.js'
import { checkedFile, checkedRoot, verifyRegisteredTemplate } from './xcode-inputs.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const shaPattern = /^[a-f0-9]{64}$/
const relative = (value: unknown): value is string => typeof value === 'string' && !!value && !path.isAbsolute(value) && !value.includes('\\') && value.split('/').every(part => !!part && part !== '.' && part !== '..')

/** Separate, expiring administrator approval; public metadata agreement cannot create this grant. */
export interface SignedBuildApproval {
  schemaVersion: 1
  purpose: 'approved_ios_development_build'
  preparationId: string
  specificationSha256: string
  registrationSha256: string
  materialsPolicySha256: string
  developerDirectory: string
  keychainPath: string
  expiresAt: string
}
export interface SignedBuildOptions {
  templatesRoot: string
  buildsRoot: string
  developerDirectory: string
  materialsRoot?: string
  materialsPolicyRelativePath?: string
  reviewedMaterialsPolicySha256?: string
  approvalRelativePath?: string
  reviewedApprovalSha256?: string
  scratchRoot: string
}
export interface SignedBuildEvidence {
  schemaVersion: 1
  purpose: 'approved_ios_development_build'
  preparationId: string
  status: 'not_configured' | 'blocked' | 'accepted'
  stage: string
  startedAt: string
  finishedAt: string
  executionEnabled: false
  installAuthorized: false
  signingAttempted: boolean
  signingPerformed: boolean
  keychainAccessed: boolean
  effectiveProfileAuthorization: 'device_verification_required'
  specificationSha256?: string
  approvalSha256?: string
  runDirectory?: string
  commands: { tool: string; args: string[]; code: number; stdoutTruncated: boolean; stderrTruncated: boolean }[]
  product?: { path: string; sha256: string; bundleId: string; certificateSha256: string; profileSha256: string; files: Awaited<ReturnType<typeof inventoryBuildProduct>> }
  failure?: { code: string; message: string }
  remainingGates: string[]
}
class SignedBuildError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
function fail(code: string, message: string): never { throw new SignedBuildError(code, message) }

/**
 * Reads a real preparation, rechecks it, then runs a reviewed unsigned build and manual Xcode signing.
 * No HTTP-controlled approval, identity discovery in default keychains, unlock/import, device or DB writes.
 * Accepted means local signature/product checks ONLY, never installation or queue authorization.
 */
export class IosSignedBuildService {
  private readonly options: SignedBuildOptions
  private readonly policy: UnsignedBuildPolicy
  constructor(
    options: SignedBuildOptions,
    policy: UnsignedBuildPolicy,
    private readonly preparations: Pick<IosXcodePreparationStore, 'get'>,
    private readonly catalog: Pick<IosXcodeCatalogService, 'preflight'>,
    private readonly runner: ProcessRunner,
    private readonly clock: () => number = Date.now,
  ) { this.options = structuredClone(options); this.policy = structuredClone(policy) }

  async build(preparationId: string, signal?: AbortSignal): Promise<SignedBuildEvidence> {
    const result: SignedBuildEvidence = {
      schemaVersion: 1, purpose: 'approved_ios_development_build', preparationId, status: 'blocked', stage: 'approval',
      startedAt: new Date(this.clock()).toISOString(), finishedAt: '', executionEnabled: false, installAuthorized: false,
      signingAttempted: false, signingPerformed: false, keychainAccessed: false, effectiveProfileAuthorization: 'device_verification_required', commands: [],
      remainingGates: ['APPLE_EFFECTIVE_PROFILE_AND_DEVICE_ACCEPTANCE', 'TRUSTED_DEVICE_BINDING_AND_READINESS', 'FORMAL_TASK_PROMOTION_AND_DISPATCH', 'SINGLE_VIDEO_END_TO_END_ACCEPTANCE'],
    }
    let lock: string | undefined
    try {
      const o = this.options, { template } = this.policy
      if (signal?.aborted) fail('SIGNED_BUILD_CANCELLED', '签名构建已取消。')
      if (!o.approvalRelativePath && !o.reviewedApprovalSha256) {
        result.status = 'not_configured'; fail('SIGNING_BUILD_APPROVAL_REQUIRED', '缺少独立签名构建审批；不会访问钥匙串或使用本机身份。')
      }
      if (!o.materialsRoot || !path.isAbsolute(o.materialsRoot) || !relative(o.approvalRelativePath) || !o.reviewedApprovalSha256 || !shaPattern.test(o.reviewedApprovalSha256) || !relative(o.materialsPolicyRelativePath) || !o.reviewedMaterialsPolicySha256 || !shaPattern.test(o.reviewedMaterialsPolicySha256)) fail('INVALID_SIGNING_BUILD_CONFIGURATION', '管理员审批与签名资料配置不完整。')
      for (const root of [o.templatesRoot, o.buildsRoot, o.developerDirectory, o.scratchRoot]) if (!path.isAbsolute(root)) fail('INVALID_SIGNING_BUILD_CONFIGURATION', '所有受控根目录必须使用绝对路径。')
      const roots = [o.materialsRoot, o.templatesRoot, o.buildsRoot, o.scratchRoot].map(root => path.resolve(root))
      for (const [index, a] of roots.entries()) for (const b of roots.slice(index + 1)) if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) fail('INVALID_SIGNING_BUILD_CONFIGURATION', '资料、模板、构建和临时目录必须相互独立。')
      await privateRoot(o.materialsRoot)
      const approval = parseApproval(await readPinned(o.materialsRoot, o.approvalRelativePath, o.reviewedApprovalSha256, 16 * 1024))
      result.approvalSha256 = o.reviewedApprovalSha256
      const binding = { id: template.id, version: template.version, registrationSha256: registrationDigest(template), bundleId: template.bundleId }
      if (binding.registrationSha256 !== this.policy.reviewedRegistrationSha256 || approval.registrationSha256 !== binding.registrationSha256 || approval.preparationId !== preparationId || approval.materialsPolicySha256 !== o.reviewedMaterialsPolicySha256 || approval.developerDirectory !== o.developerDirectory) fail('SIGNING_BUILD_APPROVAL_MISMATCH', '签名审批不匹配工程、准备记录、资料或工具链。')
      const guard = async () => {
        if (signal?.aborted) fail('SIGNED_BUILD_CANCELLED', '签名构建已取消。')
        if (Date.parse(approval.expiresAt) <= this.clock()) fail('SIGNING_BUILD_APPROVAL_EXPIRED', '签名构建审批已过期。')
        await readPinned(o.materialsRoot!, o.approvalRelativePath!, o.reviewedApprovalSha256!, 16 * 1024)
        await readPinned(o.materialsRoot!, o.materialsPolicyRelativePath!, o.reviewedMaterialsPolicySha256!, 32 * 1024)
        const preparation = this.preparations.get(preparationId)
        if (!preparation || preparation.status !== 'awaiting_execution_gates') fail('PREPARATION_NOT_ACTIVE', '准备记录不存在或已取消；禁止继续签名构建。')
        if (preparation!.specificationSha256 !== approval.specificationSha256 || hash(preparation!.specification) !== approval.specificationSha256) fail('SIGNING_BUILD_SPECIFICATION_MISMATCH', '准备配置不匹配签名审批。')
        const spec = preparation.specification
        if (spec.template.id !== template.id || spec.template.version !== template.version || spec.template.snapshotSha256 !== hash(template.files) || spec.build.scheme !== template.scheme || spec.build.configuration !== template.configuration || spec.build.bundleId !== template.bundleId || spec.protocolId !== template.protocolId || spec.sdk.name !== template.sdkName || spec.sdk.version !== template.sdkVersion || spec.sdk.sha256 !== hash(template.files.filter(file => file.path.startsWith(`${template.sdkName}/`))) || spec.resources.count !== template.resourcePaths.length || spec.resources.sha256 !== hash(template.files.filter(file => template.resourcePaths.includes(file.path)))) fail('PREPARATION_TEMPLATE_MISMATCH', '准备快照不属于本次受控构建策略。')
        return preparation!
      }
      const preparation = await guard()
      result.specificationSha256 = preparation.specificationSha256
      const recheck = async () => {
        const current = await guard(), spec = current.specification
        const checked = await this.catalog.preflight({ templateId: spec.template.id, templateVersion: spec.template.version, videoArtifactIds: spec.videos.map(video => video.artifactId), deviceId: spec.deviceId })
        if (checked.specificationSha256 !== approval.specificationSha256) fail('SIGNING_BUILD_CONFIGURATION_CHANGED', '模板、视频或设备配置发生变化；请重新准备和审批。')
      }
      result.stage = 'configuration'; await recheck()
      const materialBytes = await readPinned(o.materialsRoot, o.materialsPolicyRelativePath, o.reviewedMaterialsPolicySha256, 32 * 1024)
      const materials = parseSigningMaterialsPolicy(materialBytes, binding)
      if (!materials.devices.some(device => device.deviceId === preparation.specification.deviceId)) fail('SIGNING_DEVICE_NOT_APPROVED', '准备记录的设备不在签名资料审批范围内。')
      result.stage = 'public_materials'
      const metadata = await new IosSigningMaterialsService({ materialsRoot: o.materialsRoot, policyRelativePath: o.materialsPolicyRelativePath, reviewedPolicySha256: o.reviewedMaterialsPolicySha256, scratchRoot: o.scratchRoot }, binding, this.runner, this.clock).check(signal)
      if (metadata.status !== 'metadata_matches') fail('SIGNING_MATERIALS_BLOCKED', '公开签名资料诊断未通过；未访问签名钥匙串。')
      const certificate = await readPinned(o.materialsRoot, materials.certificate.path, materials.certificate.sha256, 64 * 1024)
      const identity = createHash('sha1').update(certificate).digest('hex').toUpperCase()
      const cert = new X509Certificate(certificate)
      if (Date.parse(cert.validTo) < this.clock() + 3600_000) fail('SIGNING_CERTIFICATE_EXPIRED', '签名证书有效期不足。')
      const profile = await readPinned(o.materialsRoot, materials.profile.path, materials.profile.sha256, 2 * 1024 * 1024)
      // No unlock/import/search-list mutations. Only the explicitly approved dedicated keychain.
      await privateRoot(path.dirname(approval.keychainPath))
      const keychain = await lstat(approval.keychainPath)
      if (!keychain.isFile() || keychain.isSymbolicLink() || keychain.nlink !== 1 || keychain.size <= 0 || keychain.size > 64 * 1024 * 1024 || (keychain.mode & 0o077) !== 0 || (process.getuid && keychain.uid !== process.getuid()) || await realpath(approval.keychainPath) !== approval.keychainPath) fail('UNSAFE_SIGNING_KEYCHAIN', '指定钥匙串必须是当前用户的私有独立文件。')
      await checkedRoot(path.dirname(o.buildsRoot)); await mkdir(o.buildsRoot, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
      await privateRoot(o.buildsRoot)
      const lockRoot = path.join(o.buildsRoot, 'signing-locks')
      await mkdir(lockRoot, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }); await privateRoot(lockRoot)
      const candidate = path.join(lockRoot, hash(preparationId))
      try { await mkdir(candidate, { mode: 0o700 }); lock = candidate }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('SIGNING_BUILD_LOCKED', '同一准备记录已有构建或遗留锁；禁止并发，崩溃后需要管理员核对。'); throw error }
      await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ preparationId, approvalSha256: o.reviewedApprovalSha256, pid: process.pid, startedAt: result.startedAt }), { flag: 'wx', mode: 0o600 })
      result.stage = 'unsigned_build'; await guard()
      const unsigned = await new IosUnsignedBuildService({ templatesRoot: o.templatesRoot, buildsRoot: o.buildsRoot, developerDirectory: o.developerDirectory }, this.policy, this.runner).build(signal)
      result.runDirectory = unsigned.runDirectory
      if (unsigned.status !== 'succeeded' || !unsigned.product) fail('UNSIGNED_BUILD_BLOCKED', '受控无签名构建或产物检查未通过。')
      const source = path.join(unsigned.runDirectory, 'source'), home = path.join(unsigned.runDirectory, 'home'), temporary = path.join(unsigned.runDirectory, 'tmp')
      const execute = async (tool: string, args: string[], timeoutMs = 30_000) => {
        await guard()
        let observed: ProcessResult
        try {
          observed = await this.runner.run('/usr/bin/env', ['-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', `HOME=${home}`, `CFFIXED_USER_HOME=${home}`, `TMPDIR=${temporary}/`, `DEVELOPER_DIR=${o.developerDirectory}`, 'LANG=en_US.UTF-8', tool, ...args], { cwd: source, timeoutMs, maxOutputBytes: 4 * 1024 * 1024, killGraceMs: 3000, signal })
        } catch (error) {
          if (!(error instanceof ProcessError) || !error.result) throw error
          observed = error.result
          await recordCommand(tool, args, observed)
          fail('SIGNING_COMMAND_FAILED', '签名或验收命令失败、超时或被中止；退出文本不能替代成功。')
        }
        await recordCommand(tool, args, observed)
        if (observed!.code !== 0 || observed!.stdoutTruncated || observed!.stderrTruncated) fail('SIGNING_OBSERVATION_FAILED', '签名或验收命令失败或输出不完整。')
        await guard(); return observed!
      }
      const recordCommand = async (tool: string, args: string[], observed: ProcessResult) => {
        const index = result.commands.length
        result.commands.push({ tool, args, code: observed.code, stdoutTruncated: !!observed.stdoutTruncated, stderrTruncated: !!observed.stderrTruncated })
        await writeFile(path.join(unsigned.runDirectory, `signed-${index}.stdout.log`), observed.stdout, { flag: 'wx', mode: 0o600 })
        await writeFile(path.join(unsigned.runDirectory, `signed-${index}.stderr.log`), observed.stderr, { flag: 'wx', mode: 0o600 })
      }
      result.stage = 'identity'; result.keychainAccessed = true
      const identities = await execute('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', approval.keychainPath])
      const matches = identities.stdout.split('\n').filter(line => new RegExp(`^\\s*\\d+\\)\\s+${identity}\\s+"[^"\\r\\n]+"\\s*$`).test(line))
      if (matches.length !== 1) fail('APPROVED_IDENTITY_UNAVAILABLE', '指定钥匙串中未观测到唯一、有效的审批签名身份；不会改用其他身份。')
      // HOME is private to this build. Both documented/legacy Xcode profile locations use the exact pin.
      for (const directory of ['Library/MobileDevice/Provisioning Profiles', 'Library/Developer/Xcode/UserData/Provisioning Profiles']) {
        const destination = path.join(home, directory); await mkdir(destination, { recursive: true, mode: 0o700 })
        await writeFile(path.join(destination, `${materials.profile.uuid}.mobileprovision`), profile, { flag: 'wx', mode: 0o600 })
      }
      result.stage = 'signed_build'; await recheck()
      const derived = path.join(unsigned.runDirectory, 'signed-derived-data')
      result.signingAttempted = true
      await execute(path.join(o.developerDirectory, 'usr/bin/xcodebuild'), [
        '-project', path.join(source, template.projectRelativePath), '-scheme', template.scheme, '-configuration', 'Debug', '-sdk', 'iphoneos', '-destination', 'generic/platform=iOS', '-derivedDataPath', derived,
        '-disableAutomaticPackageResolution', '-skipPackageUpdates', '-onlyUsePackageVersionsFromResolvedFile',
        'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES', 'CODE_SIGN_STYLE=Manual', `CODE_SIGN_IDENTITY=${identity}`, `DEVELOPMENT_TEAM=${materials.teamId}`,
        `PROVISIONING_PROFILE=${materials.profile.uuid}`, `PROVISIONING_PROFILE_SPECIFIER=${materials.profile.uuid}`, `OTHER_CODE_SIGN_FLAGS=--keychain ${approval.keychainPath}`, 'COMPILER_INDEX_STORE_ENABLE=NO', 'build',
      ], 10 * 60 * 1000)
      result.signingPerformed = true
      result.stage = 'product_acceptance'
      await verifyRegisteredTemplate(unsigned.runDirectory, { ...template, rootRelativePath: 'source' }, false, [`${template.projectRelativePath}/project.xcworkspace`, `${template.projectRelativePath}/project.xcworkspace/xcshareddata`])
      const app = path.join(derived, 'Build/Products/Debug-iphoneos', `${this.policy.productName}.app`)
      await checkedRoot(app)
      const files = await inventoryBuildProduct(app)
      const embedded = files.find(file => file.path === 'embedded.mobileprovision')
      if (!embedded || embedded.sha256 !== materials.profile.sha256 || embedded.sizeBytes !== profile.length) fail('SIGNED_PROFILE_MISMATCH', '签名产物嵌入的 profile 与审批不一致。')
      const appInfo = JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Info.plist')])).stdout)
      if (appInfo.CFBundleIdentifier !== template.bundleId || appInfo.CFBundleExecutable !== this.policy.productName || appInfo.DTPlatformName !== 'iphoneos' || JSON.stringify(appInfo.CFBundleSupportedPlatforms) !== '["iPhoneOS"]') fail('SIGNED_PRODUCT_IDENTITY_MISMATCH', '签名 App 身份或平台不匹配。')
      const framework = path.join(app, 'Frameworks', template.sdkName)
      const frameworks = await readdir(path.dirname(framework))
      if (frameworks.length !== 1 || frameworks[0] !== template.sdkName || files.some(file => /(?:^|\/)(?:PlugIns|Watch|AppClips)\//.test(file.path) || /\.(?:dylib|appex|app)(?:\/|$)/.test(file.path) || (file.path.match(/\.framework\//g)?.length ?? 0) > 1 || (file.path.includes('.framework/') && !file.path.startsWith(`Frameworks/${template.sdkName}/`)))) fail('UNEXPECTED_NESTED_CODE', '首期签名产物只允许登记的单一 SDK framework。')
      const frameworkInfo = JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(framework, 'Info.plist')])).stdout)
      const originalInfo = JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(source, template.sdkName, 'Info.plist')])).stdout)
      if (frameworkInfo.CFBundleIdentifier !== originalInfo.CFBundleIdentifier || frameworkInfo.CFBundleExecutable !== path.basename(template.sdkName, '.framework') || typeof frameworkInfo.CFBundleIdentifier !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(frameworkInfo.CFBundleIdentifier)) fail('SIGNED_SDK_IDENTITY_MISMATCH', '签名 framework 身份与登记不一致。')
      for (const resource of template.resourcePaths) {
        const input = template.files.find(file => file.path === resource), output = files.find(file => file.path === path.posix.basename(resource))
        if (!input || !output || input.sha256 !== output.sha256 || input.sizeBytes !== output.sizeBytes) fail('SIGNED_RESOURCE_MISMATCH', '签名产物算法资源缺失或变化。')
      }
      // Only the two reviewed executable slots may change through compilation/signing.
      // No extra dylib, plug-in, helper, or signed resource is silently admitted.
      const mutable = new Set([this.policy.productName, 'Info.plist', `Frameworks/${template.sdkName}/${path.basename(template.sdkName, '.framework')}`])
      const signaturePaths = new Set(['embedded.mobileprovision', '_CodeSignature/CodeResources', `Frameworks/${template.sdkName}/_CodeSignature/CodeResources`])
      for (const file of files) {
        const original = unsigned.product.files.find(input => input.path === file.path)
        if (signaturePaths.has(file.path)) continue
        if (!original || (!mutable.has(file.path) && (original.sha256 !== file.sha256 || original.sizeBytes !== file.sizeBytes))) fail('SIGNED_PAYLOAD_MISMATCH', '签名产物包含额外文件或未批准的资源变化。')
      }
      if (unsigned.product.files.some(input => !files.some(file => file.path === input.path))) fail('SIGNED_PAYLOAD_MISMATCH', '签名产物缺少无签名验收中的文件。')
      for (const [index, bundle] of [app, framework].entries()) {
        const identifier = index === 0 ? template.bundleId : frameworkInfo.CFBundleIdentifier
        const requirement = `anchor apple generic and certificate leaf = H"${identity}" and certificate leaf[subject.OU] = "${materials.teamId}" and identifier "${identifier}"`
        await execute('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '-R', requirement, bundle])
        const prefix = path.join(unsigned.runDirectory, `signed-certificate-${index}-`)
        await execute('/usr/bin/codesign', ['--display', '--extract-certificates', prefix, bundle])
        await checkedFile(unsigned.runDirectory, `${prefix}0`, certificate.length, materials.certificate.sha256)
        const executable = index === 0 ? this.policy.productName : frameworkInfo.CFBundleExecutable
        const architectures = await execute('/usr/bin/xcrun', ['lipo', '-archs', path.join(bundle, executable)])
        const platform = await execute('/usr/bin/xcrun', ['vtool', '-show-build', path.join(bundle, executable)])
        if (architectures.stdout.trim() !== 'arm64' || !/^\s*platform IOS\s*$/m.test(platform.stdout) || /platform IOSSIMULATOR/.test(platform.stdout)) fail('SIGNED_ARCHITECTURE_MISMATCH', '签名二进制不是已批准的 arm64 iPhoneOS 平台。')
      }
      // Strip only a private COPY of the signed SDK, never the original or accepted product.
      // Exact equality is intentionally conservative: unfamiliar signing padding/layout fails closed.
      const sdkName = path.basename(template.sdkName, '.framework')
      const signedSdk = files.find(file => file.path === `Frameworks/${template.sdkName}/${sdkName}`)!
      const sdkCopy = path.join(unsigned.runDirectory, 'sdk-signature-comparison')
      await writeFile(sdkCopy, (await checkedFile(app, path.join(framework, sdkName), signedSdk.sizeBytes, signedSdk.sha256, true))!, { flag: 'wx', mode: 0o600 })
      await execute('/usr/bin/codesign', ['--remove-signature', sdkCopy])
      const originalSdk = template.files.find(file => file.path === `${template.sdkName}/${sdkName}`)!
      try { await checkedFile(unsigned.runDirectory, sdkCopy, originalSdk.sizeBytes, originalSdk.sha256) }
      catch { fail('SIGNED_SDK_PAYLOAD_MISMATCH', '去除签名后的 SDK 副本与登记二进制不一致；禁止仅凭签名身份通过。') }
      const frameworkEntitlementsPath = path.join(unsigned.runDirectory, 'framework-entitlements.plist')
      await execute('/usr/bin/codesign', ['--display', '--entitlements', frameworkEntitlementsPath, framework])
      let frameworkHasEntitlements = true
      try { await lstat(frameworkEntitlementsPath) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') frameworkHasEntitlements = false; else throw error }
      if (frameworkHasEntitlements) {
        const entitlements = JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', frameworkEntitlementsPath])).stdout)
        if (!entitlements || Array.isArray(entitlements) || typeof entitlements !== 'object' || Object.keys(entitlements).length !== 0) fail('SIGNED_FRAMEWORK_ENTITLEMENTS', '首期 SDK framework 不允许包含签名权限。')
      }
      const entitlementsPath = path.join(unsigned.runDirectory, 'signed-entitlements.plist')
      await execute('/usr/bin/codesign', ['--display', '--entitlements', entitlementsPath, app])
      const entitlements = JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', entitlementsPath])).stdout)
      const appId = `${materials.applicationIdentifierPrefix}.${template.bundleId}`
      const expected = { 'application-identifier': appId, 'com.apple.developer.team-identifier': materials.teamId, 'get-task-allow': true, 'keychain-access-groups': [appId] }
      if (Object.keys(entitlements).sort().join('|') !== Object.keys(expected).sort().join('|') || Object.entries(expected).some(([key, value]) => JSON.stringify(entitlements[key]) !== JSON.stringify(value))) fail('SIGNED_ENTITLEMENTS_MISMATCH', '实际签名权限不符合首期最小 development 权限，未知权限一律拒绝。')
      await recheck()
      if (hash(await inventoryBuildProduct(app)) !== hash(files)) fail('SIGNED_PRODUCT_CHANGED', '产物在验收期间发生变化。')
      result.product = { path: app, sha256: hash(files), bundleId: template.bundleId, certificateSha256: materials.certificate.sha256, profileSha256: materials.profile.sha256, files }
      result.status = 'accepted'; result.stage = 'complete'
    } catch (error) {
      result.failure = error instanceof SignedBuildError ? { code: error.code, message: error.message } : { code: 'SIGNED_BUILD_FAILED', message: `阶段 ${result.stage} 失败；请核对私有证据。未授予安装或执行权限。` }
    } finally {
      if (lock) {
        try { await rm(lock, { recursive: true }) }
        catch { result.status = 'blocked'; result.product = undefined; result.failure = { code: 'SIGNING_LOCK_CLEANUP_FAILED', message: '构建锁清理失败，需管理员核对，禁止自动恢复。' } }
      }
    }
    result.finishedAt = new Date(this.clock()).toISOString()
    if (result.runDirectory) await writeFile(path.join(result.runDirectory, 'signed-build-evidence.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    return result
  }
}

function parseApproval(bytes: Buffer): SignedBuildApproval {
  const value = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  const fields = ['schemaVersion', 'purpose', 'preparationId', 'specificationSha256', 'registrationSha256', 'materialsPolicySha256', 'developerDirectory', 'keychainPath', 'expiresAt']
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field)) || value.schemaVersion !== 1 || value.purpose !== 'approved_ios_development_build' || typeof value.preparationId !== 'string' || !/^ios-preparation-[a-f0-9-]{36}$/.test(value.preparationId) || ['specificationSha256', 'registrationSha256', 'materialsPolicySha256'].some(field => typeof value[field] !== 'string' || !shaPattern.test(value[field] as string)) || typeof value.developerDirectory !== 'string' || !path.isAbsolute(value.developerDirectory) || typeof value.keychainPath !== 'string' || !/^\/[A-Za-z0-9_./-]+\.keychain-db$/.test(value.keychainPath) || path.resolve(value.keychainPath) !== value.keychainPath || typeof value.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.expiresAt) || !Number.isFinite(Date.parse(value.expiresAt))) fail('INVALID_SIGNING_BUILD_APPROVAL', '独立签名审批结构、路径或摘要无效。')
  return value as unknown as SignedBuildApproval
}
async function privateRoot(root: string) {
  await checkedRoot(root)
  const stat = await lstat(root)
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail('UNSAFE_SIGNING_DIRECTORY', '签名目录必须是当前用户的私有目录。')
}
async function readPinned(root: string, filename: string, expected: string, maximum: number) {
  const absolute = path.join(root, filename), stat = await lstat(absolute)
  if (stat.size <= 0 || stat.size > maximum || (stat.mode & 0o022) !== 0) fail('UNSAFE_SIGNING_INPUT', '签名输入大小或权限不安全。')
  return (await checkedFile(root, absolute, stat.size, expected, true))!
}
