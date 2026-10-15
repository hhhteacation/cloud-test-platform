import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, statfs, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'
import type { RegisteredXcodeTemplate } from './xcode-catalog.js'
import { checkedRoot, verifyRegisteredTemplate } from './xcode-inputs.js'

export const registrationDigest = (template: RegisteredXcodeTemplate) => createHash('sha256').update(JSON.stringify(template)).digest('hex')
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const BUILD_TIMEOUT_MS = 10 * 60 * 1000
const OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_PRODUCT_BYTES = 256 * 1024 * 1024

/** Administrator-owned policy, never deserialized from HTTP or a preflight specification. */
export interface UnsignedBuildPolicy {
  template: RegisteredXcodeTemplate
  reviewedRegistrationSha256: string
  productName: string
}
export interface UnsignedBuildEvidence {
  schemaVersion: 1
  purpose: 'unsigned_iphoneos_build_check'
  status: 'succeeded' | 'failed'
  stage: string
  startedAt: string
  finishedAt: string
  templateId: string
  templateVersion: string
  registrationSha256: string
  snapshotSha256: string
  signing: 'disabled'
  installAuthorized: false
  runDirectory: string
  commands: { tool: string; args: string[]; code: number; stdoutTruncated: boolean; stderrTruncated: boolean }[]
  product?: { path: string; bundleId: string; executable: string; platform: 'iPhoneOS'; sha256: string; files: { path: string; sizeBytes: number; sha256: string }[] }
  failure?: string
}

class BuildCheckError extends Error {}

/**
 * Copies hash-verified bytes into a private fresh directory, compiles without signing,
 * and inspects an unsigned device-SDK product. No DB, device, keychain or install commands.
 * This is NOT an OS sandbox, an execution manifest, a signing gate or an installation permit.
 */
export class IosUnsignedBuildService {
  private readonly policy: UnsignedBuildPolicy
  constructor(
    private readonly options: { templatesRoot: string; buildsRoot: string; developerDirectory: string },
    policy: UnsignedBuildPolicy,
    private readonly runner: ProcessRunner,
  ) { this.policy = structuredClone(policy) }

  async build(signal?: AbortSignal): Promise<UnsignedBuildEvidence> {
    const { template } = this.policy
    // Check administrative approval before mkdir, source reads, or process execution.
    if (registrationDigest(template) !== this.policy.reviewedRegistrationSha256) throw new BuildCheckError('工程登记与构建审查版本不一致；需要重新审查，禁止自动批准。')
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(this.policy.productName) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(template.scheme) || template.configuration !== 'Debug' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.xcodeproj$/.test(template.projectRelativePath)) throw new BuildCheckError('构建策略包含不支持的工程参数。')
    const buildsRoot = path.resolve(this.options.buildsRoot)
    const templatesRoot = path.resolve(this.options.templatesRoot)
    if (buildsRoot === templatesRoot || buildsRoot.startsWith(`${templatesRoot}${path.sep}`) || templatesRoot.startsWith(`${buildsRoot}${path.sep}`)) throw new BuildCheckError('构建目录和模板目录必须独立。')
    await checkedRoot(templatesRoot)
    await checkedRoot(path.dirname(buildsRoot))
    await mkdir(buildsRoot, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
    await checkedRoot(buildsRoot)
    const rootStat = await lstat(buildsRoot)
    if ((rootStat.mode & 0o022) !== 0 || (process.getuid && rootStat.uid !== process.getuid())) throw new BuildCheckError('构建目录必须属于当前服务用户，且不能由其他用户写入。')
    const disk = await statfs(buildsRoot)
    if (disk.bavail * disk.bsize < 1024 * 1024 * 1024) throw new BuildCheckError('构建前可用磁盘空间不足 1 GiB。')
    const runDirectory = await mkdtemp(path.join(buildsRoot, 'unsigned-'))
    await chmod(runDirectory, 0o700)
    const evidence: UnsignedBuildEvidence = {
      schemaVersion: 1, purpose: 'unsigned_iphoneos_build_check', status: 'failed', stage: 'capture_inputs',
      startedAt: new Date().toISOString(), finishedAt: '', templateId: template.id, templateVersion: template.version,
      registrationSha256: registrationDigest(template), snapshotSha256: digest(template.files), signing: 'disabled',
      installAuthorized: false, runDirectory, commands: [],
    }
    const home = path.join(runDirectory, 'home'), temporary = path.join(runDirectory, 'tmp')
    const source = path.join(runDirectory, 'source'), derivedData = path.join(runDirectory, 'derived-data')
    try {
      if (signal?.aborted) throw new BuildCheckError('构建已取消。')
      const captured = await verifyRegisteredTemplate(templatesRoot, template, true)
      this.inspectReviewedInputs(captured)
      for (const dir of [home, temporary, source]) await mkdir(dir, { mode: 0o700 })
      for (const [relative, bytes] of captured) {
        const destination = path.join(source, relative)
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, bytes, { flag: 'wx', mode: 0o400 })
      }
      // Verify the staged tree, rather than granting execution based on an earlier HTTP preflight.
      await verifyRegisteredTemplate(runDirectory, { ...template, rootRelativePath: 'source' })
      evidence.stage = 'toolchain'
      const developerDirectory = path.resolve(this.options.developerDirectory)
      await checkedRoot(developerDirectory)
      const xcodebuild = path.join(developerDirectory, 'usr/bin/xcodebuild')
      if (!path.isAbsolute(developerDirectory) || (await realpath(xcodebuild)) !== xcodebuild || !(await lstat(xcodebuild)).isFile()) throw new BuildCheckError('Xcode 工具链路径不可用。')
      const execute = async (tool: string, args: string[], timeoutMs = 30_000, expectedCode = 0) => {
        if (signal?.aborted) throw new BuildCheckError('构建已取消。')
        let result: ProcessResult
        let interrupted = false
        try {
          result = await this.runner.run('/usr/bin/env', [
            '-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', `HOME=${home}`, `TMPDIR=${temporary}/`,
            `CFFIXED_USER_HOME=${home}`, `DEVELOPER_DIR=${developerDirectory}`, 'LANG=en_US.UTF-8', tool, ...args,
          ], { cwd: source, timeoutMs, maxOutputBytes: OUTPUT_BYTES, killGraceMs: 3000, signal })
        } catch (error) {
          if (!(error instanceof ProcessError) || !error.result) throw error
          result = error.result
          // BoundedProcessRunner throws on ordinary non-zero exit as well as termination.
          // Accept ONLY its explicit ordinary-exit error for the unsigned codesign probe.
          interrupted = expectedCode === 0 || error.message !== '/usr/bin/env 执行失败' || result.code !== expectedCode
        }
        const index = evidence.commands.length
        evidence.commands.push({ tool, args, code: result.code, stdoutTruncated: !!result.stdoutTruncated, stderrTruncated: !!result.stderrTruncated })
        await writeFile(path.join(runDirectory, `${index}.stdout.log`), result.stdout, { flag: 'wx', mode: 0o600 })
        await writeFile(path.join(runDirectory, `${index}.stderr.log`), result.stderr, { flag: 'wx', mode: 0o600 })
        if (signal?.aborted || interrupted || result.code !== expectedCode || (evidence.stage !== 'build' && (result.stdoutTruncated || result.stderrTruncated))) throw new BuildCheckError(`阶段 ${evidence.stage} 命令失败、超时、取消或观测不完整（退出码 ${result.code}）。`)
        return result
      }
      await execute(xcodebuild, ['-version'])
      evidence.stage = 'build'
      await execute(xcodebuild, [
        '-project', path.join(source, template.projectRelativePath), '-scheme', template.scheme, '-configuration', 'Debug',
        '-sdk', 'iphoneos', '-destination', 'generic/platform=iOS', '-derivedDataPath', derivedData,
        '-disableAutomaticPackageResolution', '-skipPackageUpdates', '-onlyUsePackageVersionsFromResolvedFile',
        'CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'CODE_SIGN_IDENTITY=', 'DEVELOPMENT_TEAM=',
        'PROVISIONING_PROFILE_SPECIFIER=', 'COMPILER_INDEX_STORE_ENABLE=NO', 'build',
      ], BUILD_TIMEOUT_MS)
      evidence.stage = 'verify_inputs_after_build'
      // Xcode creates these two empty bookkeeping directories even with package resolution disabled.
      // No generated files are permitted, and the original catalog remains strictly unchanged.
      await verifyRegisteredTemplate(runDirectory, { ...template, rootRelativePath: 'source' }, false, [
        `${template.projectRelativePath}/project.xcworkspace/xcshareddata/swiftpm`,
        `${template.projectRelativePath}/project.xcworkspace/xcshareddata/swiftpm/configuration`,
      ])
      evidence.stage = 'inspect_product'
      const app = path.join(derivedData, 'Build/Products/Debug-iphoneos', `${this.policy.productName}.app`)
      await checkedRoot(app)
      const files = await inventoryBuildProduct(app)
      if (files.some(file => file.path === 'embedded.mobileprovision' || file.path.includes('_CodeSignature/'))) throw new BuildCheckError('无签名检查产物含签名或 provisioning 数据。')
      const plistResult = await execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Info.plist')])
      const plist = JSON.parse(plistResult.stdout) as Record<string, unknown>
      if (plist.CFBundleIdentifier !== template.bundleId || plist.CFBundleExecutable !== this.policy.productName || plist.DTPlatformName !== 'iphoneos' || JSON.stringify(plist.CFBundleSupportedPlatforms) !== '["iPhoneOS"]') throw new BuildCheckError('产物 Bundle ID、可执行文件或目标平台与登记不一致。')
      const binary = path.join(app, this.policy.productName)
      const frameworkName = path.basename(template.sdkName, '.framework')
      const embeddedBinary = `Frameworks/${template.sdkName}/${frameworkName}`
      const originalBinary = template.files.find(file => file.path === `${template.sdkName}/${frameworkName}`)
      const embedded = files.find(file => file.path === embeddedBinary)
      if (!originalBinary || !embedded || embedded.sha256 !== originalBinary.sha256 || embedded.sizeBytes !== originalBinary.sizeBytes) throw new BuildCheckError('嵌入 SDK 二进制内容与登记不一致。')
      for (const resource of template.resourcePaths) {
        const original = template.files.find(file => file.path === resource)
        const built = files.find(file => file.path === path.posix.basename(resource))
        if (!original || !built || built.sha256 !== original.sha256 || built.sizeBytes !== original.sizeBytes) throw new BuildCheckError('产物算法资源缺失或内容变化。')
      }
      for (const executable of [binary, path.join(app, embeddedBinary)]) {
        const architecture = await execute('/usr/bin/xcrun', ['lipo', '-archs', executable])
        if (architecture.stdout.trim() !== 'arm64') throw new BuildCheckError('无签名检查仅支持 arm64 SDK 与 App。')
        const platform = await execute('/usr/bin/xcrun', ['vtool', '-show-build', executable])
        if (!/^\s*platform IOS\s*$/m.test(platform.stdout) || /platform IOSSIMULATOR/.test(platform.stdout)) throw new BuildCheckError('二进制不是 iPhoneOS 目标平台。')
      }
      const signature = await execute('/usr/bin/codesign', ['-d', '--verbose=4', app], 30_000, 1)
      if (!signature.stderr.includes('code object is not signed at all')) throw new BuildCheckError('无法确认产物未签名。')
      const finalFiles = await inventoryBuildProduct(app)
      if (digest(finalFiles) !== digest(files)) throw new BuildCheckError('产物在检查期间发生变化。')
      evidence.product = { path: app, bundleId: template.bundleId, executable: this.policy.productName, platform: 'iPhoneOS', sha256: digest(files), files }
      evidence.status = 'succeeded'; evidence.stage = 'complete'
    } catch (error) {
      evidence.failure = error instanceof BuildCheckError ? error.message : `阶段 ${evidence.stage} 失败；请查看本地证据并重新检查输入或工具链。`
    }
    evidence.finishedAt = new Date().toISOString()
    await writeFile(path.join(runDirectory, 'build-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    return evidence
  }

  private inspectReviewedInputs(captured: Map<string, Buffer>) {
    // Exact registration approval remains the primary control, not these denylist checks.
    const project = captured.get(`${this.policy.template.projectRelativePath}/project.pbxproj`)?.toString('utf8')
    const scheme = captured.get(`${this.policy.template.projectRelativePath}/xcshareddata/xcschemes/${this.policy.template.scheme}.xcscheme`)?.toString('utf8')
    if (!project || !scheme || /PBXShellScriptBuildPhase|PBXBuildRule|shellScript|XCRemoteSwiftPackageReference|XCLocalSwiftPackageReference|baseConfigurationReference|PBXLegacyTarget/.test(project) || /ExecutionAction|PreActions|PostActions/.test(scheme)) throw new BuildCheckError('首期不允许构建脚本、外部依赖或 Scheme 执行动作。')
  }
}

export async function inventoryBuildProduct(root: string) {
  const files: { path: string; sizeBytes: number; sha256: string }[] = []
  let total = 0, entriesSeen = 0
  const scan = async (directory: string, depth: number): Promise<void> => {
    if (depth > 16) throw new BuildCheckError('产物目录深度超限。')
    const entries = await readdir(directory, { withFileTypes: true })
    entriesSeen += entries.length
    if (entriesSeen > 1024) throw new BuildCheckError('产物条目数超限。')
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name), relative = path.relative(root, absolute).split(path.sep).join('/')
      if (entry.isSymbolicLink()) throw new BuildCheckError('产物含链接。')
      if (entry.isDirectory()) { await checkedRoot(absolute); await scan(absolute, depth + 1); continue }
      const stat = await lstat(absolute)
      if (!entry.isFile() || !stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || (total += stat.size) > MAX_PRODUCT_BYTES) throw new BuildCheckError('产物文件类型、链接数或总大小不安全。')
      // Read through a no-follow descriptor and verify its identity before and after reading.
      const bytes = await (async () => {
        const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const before = await handle.stat()
          if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size) throw new BuildCheckError('产物读取前变化。')
          const buffer = Buffer.alloc(stat.size)
          let offset = 0
          while (offset < buffer.length) {
            const read = await handle.read(buffer, offset, buffer.length - offset, null)
            if (!read.bytesRead) throw new BuildCheckError('产物读取不完整。')
            offset += read.bytesRead
          }
          const after = await handle.stat()
          const final = await lstat(absolute)
          if (after.size !== before.size || after.nlink !== 1 || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || final.dev !== before.dev || final.ino !== before.ino || final.isSymbolicLink()) throw new BuildCheckError('产物读取期间变化。')
          return buffer
        } finally { await handle.close() }
      })()
      const hash = createHash('sha256').update(bytes).digest('hex')
      files.push({ path: relative, sizeBytes: stat.size, sha256: hash })
    }
  }
  await scan(root, 0)
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
}
