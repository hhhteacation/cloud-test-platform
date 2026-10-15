import { createHash, X509Certificate } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosExecutionLeaseClaim, IosTaskExecutionLeaseStore } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosXcodeBuildStore } from '../database/stores/ios-xcode-build-store.js'
import type { ProcessRunner } from '../process.js'
import { IosSigningMaterialsService, parseSigningMaterialsPolicy } from './signing-materials.js'
import { inventoryBuildProduct, registrationDigest, type UnsignedBuildPolicy } from './unsigned-build.js'
import { describeXcodeTemplate } from './xcode-catalog.js'
import { checkedFile, checkedRoot } from './xcode-inputs.js'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sha = /^[a-f0-9]{64}$/
const relative = (value: string) => !!value && !path.isAbsolute(value) && !value.includes('\\') && value.split('/').every(part => !!part && part !== '.' && part !== '..')

export interface IosSignedProductVerifierOptions {
  productsRoot: string
  materialsRoot: string
  materialsPolicyRelativePath: string
  reviewedMaterialsPolicySha256: string
  scratchRoot: string
  developerDirectory: string
}
export interface VerifiedIosInstallProduct {
  /** Private verified copy. Lifetime ends ONLY after the awaited callback settles. */
  appPath: string
  acceptedAppPath: string
  bundleId: string
  productSha256: string
  applicationArtifactId: string
  version: string
  bundleVersion: string
  /** Revalidated signed Info.plist executable identity used by process control. */
  executableName: string
}
export class IosSignedProductVerificationError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
function fail(code: string, message: string): never { throw new IosSignedProductVerificationError(code, message) }
function within(root: string, candidate: string) {
  const r = path.relative(root, candidate)
  if (!r || r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r)) fail('IOS_SIGNED_PRODUCT_PATH_INVALID', '验收产物必须位于受控根目录内。')
}
async function privateRoot(root: string) {
  await checkedRoot(root)
  const stat = await lstat(root)
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail('IOS_SIGNED_PRODUCT_DIRECTORY_UNSAFE', '复验目录必须由当前用户私有管理。')
}
async function pinned(root: string, name: string, expected: string, limit: number) {
  const filename = path.join(root, name), stat = await lstat(filename)
  if (stat.size <= 0 || stat.size > limit || (stat.mode & 0o022) !== 0) fail('IOS_SIGNED_PRODUCT_INPUT_UNSAFE', '复验输入大小或权限不安全。')
  return (await checkedFile(root, filename, stat.size, expected, true))!
}

/** Installation preflight, not a signing, trust or dispatch authority. Resolve
 * ONLY durable accepted-build identities. Independently recheck public signing
 * materials and actual signatures. Keep a fresh private verified copy alive
 * until installation settles; never pass the mutable accepted path to a device.
 * No keychain, build, device, trust bypass, or production activation here. */
export class IosSignedProductVerifier {
  private readonly options: IosSignedProductVerifierOptions
  private readonly policy: UnsignedBuildPolicy
  constructor(options: IosSignedProductVerifierOptions, policy: UnsignedBuildPolicy,
    private readonly builds: Pick<IosXcodeBuildStore, 'acceptedExecutionProduct'>,
    private readonly leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable'>,
    private readonly runner: ProcessRunner, private readonly clock: () => number = Date.now) {
    this.options = structuredClone(options); this.policy = structuredClone(policy)
    const roots = [options.productsRoot, options.materialsRoot, options.scratchRoot]
    if (roots.some(root => !path.isAbsolute(root) || path.resolve(root) !== root)
      || roots.some((root, i) => roots.some((other, j) => i !== j && (root === other || root.startsWith(`${other}${path.sep}`))))
      || !path.isAbsolute(options.developerDirectory) || path.resolve(options.developerDirectory) !== options.developerDirectory
      || !relative(options.materialsPolicyRelativePath) || !sha.test(options.reviewedMaterialsPolicySha256)
      || !sha.test(policy.reviewedRegistrationSha256) || registrationDigest(policy.template) !== policy.reviewedRegistrationSha256
      || !/^[A-Za-z0-9_-]+$/.test(policy.productName)) fail('IOS_SIGNED_PRODUCT_CONFIGURATION_INVALID', '签名复验配置、输入登记 pin 或受控目录无效。')
  }

  /** Guard remains live during every command and before entering the callback.
   * The caller must hold the same cross-process physical fence around this
   * entire method and install via the callback. Abort never races its settlement. */
  async withVerifiedProduct<T>(claimInput: IosExecutionLeaseClaim, executionInput: DeviceRunExecution,
    signal: AbortSignal, install: (product: Readonly<VerifiedIosInstallProduct>) => Promise<T>): Promise<T> {
    const claim = structuredClone(claimInput), execution = structuredClone(executionInput), o = this.options, { template } = this.policy
    const active = () => {
      if (signal.aborted) fail('IOS_SIGNED_PRODUCT_CANCELLED', '安装前签名产物复验已取消。')
      this.leases.assertExecutable(claim)
    }
    active()
    const source = this.builds.acceptedExecutionProduct(claim, execution), product = source.product
    const registered = describeXcodeTemplate(template), spec = source.specification
    if (spec.schemaVersion !== 1 || spec.preparationMode !== 'xcode_project'
      || !isDeepStrictEqual(spec.template, { id: registered.id, version: registered.version, snapshotSha256: registered.snapshotSha256 })
      || !isDeepStrictEqual(spec.build, { scheme: registered.scheme, configuration: registered.configuration, bundleId: registered.bundleId })
      || !isDeepStrictEqual(spec.sdk, registered.sdk) || !isDeepStrictEqual(spec.resources, registered.resources) || spec.protocolId !== registered.protocolId
      || product.bundleId !== template.bundleId || product.sha256 !== claim.productSha256
      || !sha.test(product.certificateSha256) || !sha.test(product.profileSha256) || !sha.test(source.approvalSha256)
      || digest(product.files) !== product.sha256) fail('IOS_SIGNED_PRODUCT_POLICY_MISMATCH', '正式验收产物与管理员登记策略不匹配。')
    if (!path.isAbsolute(source.runDirectory) || !path.isAbsolute(product.path) || !product.path.endsWith(`/${this.policy.productName}.app`)) fail('IOS_SIGNED_PRODUCT_PATH_INVALID', '验收路径无效。')
    await privateRoot(o.productsRoot); within(o.productsRoot, source.runDirectory); await privateRoot(source.runDirectory)
    within(source.runDirectory, product.path); await checkedRoot(product.path)
    await privateRoot(o.materialsRoot); await privateRoot(o.scratchRoot); await checkedRoot(o.developerDirectory)
    const binding = { id: template.id, version: template.version, registrationSha256: this.policy.reviewedRegistrationSha256, bundleId: template.bundleId }
    const policyBytes = await pinned(o.materialsRoot, o.materialsPolicyRelativePath, o.reviewedMaterialsPolicySha256, 32 * 1024)
    const materials = parseSigningMaterialsPolicy(policyBytes, binding)
    if (!materials.devices.some(device => device.deviceId === claim.deviceId && device.udid.toUpperCase() === source.deviceSerial.toUpperCase())
      || materials.certificate.sha256 !== product.certificateSha256 || materials.profile.sha256 !== product.profileSha256) fail('IOS_SIGNED_PRODUCT_MATERIALS_MISMATCH', '产物签名材料或目标 UDID 与审批不匹配。')
    const materialCheck = () => new IosSigningMaterialsService({ materialsRoot: o.materialsRoot, policyRelativePath: o.materialsPolicyRelativePath,
      reviewedPolicySha256: o.reviewedMaterialsPolicySha256, scratchRoot: o.scratchRoot }, binding, this.runner, this.clock).check(signal)
    const guard = async () => {
      active()
      if (!isDeepStrictEqual(this.builds.acceptedExecutionProduct(claim, execution), source)) fail('IOS_SIGNED_PRODUCT_SOURCE_CHANGED', '正式产物来源在复验期间变化。')
      await pinned(o.materialsRoot, o.materialsPolicyRelativePath, o.reviewedMaterialsPolicySha256, 32 * 1024)
      active()
    }
    await guard()
    if ((await materialCheck()).status !== 'metadata_matches') fail('IOS_SIGNED_PRODUCT_MATERIALS_BLOCKED', '签名资料元信息或当前有效期检查未通过；没有设备授权。')
    const certificate = await pinned(o.materialsRoot, materials.certificate.path, materials.certificate.sha256, 64 * 1024)
    const profile = await pinned(o.materialsRoot, materials.profile.path, materials.profile.sha256, 2 * 1024 * 1024)
    const cert = new X509Certificate(certificate), identity = createHash('sha1').update(certificate).digest('hex').toUpperCase()
    const work = await mkdtemp(path.join(o.scratchRoot, 'install-product-'))
    try {
      const app = path.join(work, `${this.policy.productName}.app`)
      await mkdir(app, { mode: 0o700 })
      const checkInventory = async (root: string) => {
        await checkedRoot(root)
        const actual = await inventoryBuildProduct(root)
        if (!isDeepStrictEqual(actual, product.files) || digest(actual) !== product.sha256) fail('IOS_SIGNED_PRODUCT_CHANGED', '验收产物缺失、变化或链接不安全。')
      }
      await checkInventory(product.path)
      for (const file of product.files) {
        active()
        const destination = path.join(app, file.path)
        // Inventory paths are trusted only AFTER equality with the bounded real inventory above.
        if (!relative(file.path)) fail('IOS_SIGNED_PRODUCT_PATH_INVALID', 'Invalid product inventory path.')
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        const bytes = (await checkedFile(product.path, path.join(product.path, file.path), file.sizeBytes, file.sha256, true))!
        const stat = await lstat(path.join(product.path, file.path))
        await writeFile(destination, bytes, { flag: 'wx', mode: stat.mode & 0o100 ? 0o700 : 0o600 })
      }
      await checkInventory(product.path); await checkInventory(app); await guard()
      const execute = async (tool: string, args: string[]) => {
        await guard()
        const result = await this.runner.run('/usr/bin/env', ['-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', `HOME=${work}`, `CFFIXED_USER_HOME=${work}`,
          `TMPDIR=${work}/`, `DEVELOPER_DIR=${o.developerDirectory}`, 'LANG=en_US.UTF-8', tool, ...args],
        { cwd: work, timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, killGraceMs: 3000, signal })
        if (result.code !== 0 || result.stdoutTruncated || result.stderrTruncated) fail('IOS_SIGNED_PRODUCT_OBSERVATION_FAILED', '签名验收命令失败或输出不完整。')
        await guard(); return result
      }
      const jsonPlist = async (filename: string) => JSON.parse((await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', filename])).stdout) as Record<string, unknown>
      const info = await jsonPlist(path.join(app, 'Info.plist'))
      if (!info || info.CFBundleIdentifier !== template.bundleId || info.CFBundleExecutable !== this.policy.productName
        || info.DTPlatformName !== 'iphoneos' || !isDeepStrictEqual(info.CFBundleSupportedPlatforms, ['iPhoneOS'])) fail('IOS_SIGNED_PRODUCT_IDENTITY_MISMATCH', 'App 身份或平台与登记不一致。')
      if (typeof info.CFBundleShortVersionString !== 'string' || !/^\d+(?:\.\d+){0,2}$/.test(info.CFBundleShortVersionString) || info.CFBundleShortVersionString.length > 64
        || typeof info.CFBundleVersion !== 'string' || !/^\d+(?:\.\d+){0,2}(?:[dabf]c?\d+)?$/.test(info.CFBundleVersion) || info.CFBundleVersion.length > 64) fail('IOS_SIGNED_PRODUCT_VERSION_INVALID', '签名产物缺少有效应用版本；不使用默认版本。')
      const framework = path.join(app, 'Frameworks', template.sdkName)
      const frameworks = await readdir(path.dirname(framework))
      if (frameworks.length !== 1 || frameworks[0] !== template.sdkName || product.files.some(file => /(?:^|\/)(?:PlugIns|Watch|AppClips)\//.test(file.path)
        || /\.(?:dylib|appex|app)(?:\/|$)/.test(file.path) || (file.path.match(/\.framework\//g)?.length ?? 0) > 1
        || (file.path.includes('.framework/') && !file.path.startsWith(`Frameworks/${template.sdkName}/`)))) fail('IOS_SIGNED_PRODUCT_NESTED_CODE', '首期只允许登记的单一 SDK framework。')
      const frameworkInfo = await jsonPlist(path.join(framework, 'Info.plist'))
      if (!frameworkInfo || typeof frameworkInfo.CFBundleIdentifier !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(frameworkInfo.CFBundleIdentifier)
        || frameworkInfo.CFBundleExecutable !== path.basename(template.sdkName, '.framework')) fail('IOS_SIGNED_PRODUCT_SDK_IDENTITY_MISMATCH', '签名 SDK 身份无效。')
      const profileFile = product.files.find(file => file.path === 'embedded.mobileprovision')
      if (!profileFile || profileFile.sha256 !== materials.profile.sha256 || profileFile.sizeBytes !== profile.length) fail('IOS_SIGNED_PRODUCT_PROFILE_MISMATCH', '嵌入描述文件不是审批的原始 bytes。')
      for (const resource of template.resourcePaths) {
        const input = template.files.find(file => file.path === resource), output = product.files.find(file => file.path === path.posix.basename(resource))
        if (!input || !output || input.sha256 !== output.sha256 || input.sizeBytes !== output.sizeBytes) fail('IOS_SIGNED_PRODUCT_RESOURCE_MISMATCH', '算法资源与登记不匹配。')
      }
      for (const [index, bundle] of [app, framework].entries()) {
        const identifier = index === 0 ? template.bundleId : frameworkInfo.CFBundleIdentifier
        const requirement = `anchor apple generic and certificate leaf = H"${identity}" and certificate leaf[subject.OU] = "${materials.teamId}" and identifier "${identifier}"`
        await execute('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '-R', requirement, bundle])
        const prefix = path.join(work, `certificate-${index}-`)
        await execute('/usr/bin/codesign', ['--display', '--extract-certificates', prefix, bundle])
        await checkedFile(work, `${prefix}0`, certificate.length, materials.certificate.sha256)
        const executable = index === 0 ? this.policy.productName : frameworkInfo.CFBundleExecutable as string
        const architectures = await execute('/usr/bin/xcrun', ['lipo', '-archs', path.join(bundle, executable)])
        const platform = await execute('/usr/bin/xcrun', ['vtool', '-show-build', path.join(bundle, executable)])
        if (architectures.stdout.trim() !== 'arm64' || !/^\s*platform IOS\s*$/m.test(platform.stdout) || /platform IOSSIMULATOR/.test(platform.stdout)) fail('IOS_SIGNED_PRODUCT_ARCHITECTURE_MISMATCH', '签名产物不是登记的 arm64 iPhoneOS 二进制。')
        const entitlementsPath = path.join(work, `entitlements-${index}.plist`)
        await execute('/usr/bin/codesign', ['--display', '--entitlements', entitlementsPath, bundle])
        let present = true
        try { await lstat(entitlementsPath) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') present = false; else throw error }
        if (index === 0 && !present) fail('IOS_SIGNED_PRODUCT_ENTITLEMENTS_MISMATCH', 'App 缺少签名权限。')
        if (present) {
          const entitlements = await jsonPlist(entitlementsPath), appId = `${materials.applicationIdentifierPrefix}.${template.bundleId}`
          const expected = index === 0 ? { 'application-identifier': appId, 'com.apple.developer.team-identifier': materials.teamId, 'get-task-allow': true, 'keychain-access-groups': [appId] } : {}
          if (!isDeepStrictEqual(entitlements, expected)) fail('IOS_SIGNED_PRODUCT_ENTITLEMENTS_MISMATCH', 'App 或 SDK 实际签名权限不符合首期最小权限策略。')
        }
      }
      // Do not remove a signature from the installation copy. Current signed bytes
      // already match the immutable full inventory accepted at build time.
      if (!Number.isFinite(this.clock()) || Date.parse(cert.validFrom) > this.clock() || Date.parse(cert.validTo) < this.clock() + 3600_000
        || (await materialCheck()).status !== 'metadata_matches') fail('IOS_SIGNED_PRODUCT_MATERIALS_BLOCKED', '签名资料在复验结束时未生效、过期或有效期不足。')
      await checkInventory(app); await guard()
      const value = await install(Object.freeze({ appPath: app, acceptedAppPath: product.path, bundleId: product.bundleId, productSha256: product.sha256,
        applicationArtifactId: source.applicationArtifactId, version: info.CFBundleShortVersionString, bundleVersion: info.CFBundleVersion, executableName: info.CFBundleExecutable }))
      active()
      return value
    } finally {
      // Always await physical command settlement BEFORE reaching cleanup; never
      // Promise.race(install, abort) or remove a path still used by devicectl.
      await rm(work, { recursive: true, force: true })
    }
  }
}
