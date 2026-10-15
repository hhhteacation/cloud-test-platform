import { createHash, X509Certificate } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { ProcessRunner } from '../process.js'
import { IosSignedProductVerifier, type IosSignedProductVerifierOptions, type VerifiedIosInstallProduct } from './signed-product-verifier.js'
import type { SigningMaterialsPolicy } from './signing-materials.js'
import { publicCertificate } from './test-support/synthetic-signing-certificate.js'
import { inventoryBuildProduct, registrationDigest, type UnsignedBuildPolicy } from './unsigned-build.js'
import { describeXcodeTemplate, type RegisteredXcodeTemplate } from './xcode-catalog.js'

const bytesHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const digest = (value: unknown) => bytesHash(JSON.stringify(value))
const cert = new X509Certificate(publicCertificate), now = Date.parse(cert.validFrom) + 60_000
const bundleId = 'com.morphoinc.VideoStabilizerDemoAPO', udid = '00008150-000404A80E62401C'
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

// Real bounded file IO, materials validation and verifier. Only subprocess
// observations / durable source and lease provider are simulations, not Apple
// signature acceptance, physical exclusivity, installation or device trust.
async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-install-verifier-'))); dirs.push(base)
  const productsRoot = path.join(base, 'products'), materialsRoot = path.join(base, 'materials'), scratchRoot = path.join(base, 'scratch'), developerDirectory = path.join(base, 'developer')
  for (const root of [productsRoot, materialsRoot, scratchRoot, developerDirectory]) await mkdir(root, { mode: 0o700 })
  const runDirectory = path.join(productsRoot, 'run-1'), app = path.join(runDirectory, 'Demo.app')
  await mkdir(app, { recursive: true, mode: 0o700 })
  const inputs = [
    { path: 'SDK.framework/Info.plist', sizeBytes: 4, sha256: bytesHash('info') },
    { path: 'SDK.framework/SDK', sizeBytes: 3, sha256: bytesHash('sdk') },
    { path: 'Demo/weights.bin', sizeBytes: 7, sha256: bytesHash('weights') },
  ]
  const template: RegisteredXcodeTemplate = { id: 'demo', name: 'Demo', version: 'v1', rootRelativePath: 'demo/v1', projectRelativePath: 'Demo.xcodeproj',
    scheme: 'Demo', configuration: 'Debug', bundleId, protocolId: 'manifest-v1', sdkName: 'SDK.framework', sdkVersion: 'v1', resourcePaths: ['Demo/weights.bin'], files: inputs }
  const policy: UnsignedBuildPolicy = { template, productName: 'Demo', reviewedRegistrationSha256: registrationDigest(template) }
  const materials: SigningMaterialsPolicy = { schemaVersion: 1, mode: 'development', template: { id: 'demo', version: 'v1', registrationSha256: policy.reviewedRegistrationSha256, bundleId },
    teamId: 'TESTTEAM01', applicationIdentifierPrefix: 'OLDPREFIX1', certificate: { path: 'developer.cer', sha256: bytesHash(publicCertificate) },
    profile: { path: 'development.mobileprovision', sha256: bytesHash('approved-profile'), uuid: '11111111-2222-3333-4444-555555555555' }, devices: [{ deviceId: 'iphone', udid }] }
  const appInfo = { CFBundleIdentifier: bundleId, CFBundleExecutable: 'Demo', DTPlatformName: 'iphoneos', CFBundleSupportedPlatforms: ['iPhoneOS'], CFBundleShortVersionString: '1.0', CFBundleVersion: '2' }
  const frameworkInfo = { CFBundleIdentifier: 'com.example.sdk', CFBundleExecutable: 'SDK' }
  const entitlements: Record<string, unknown> = { 'application-identifier': `OLDPREFIX1.${bundleId}`, 'com.apple.developer.team-identifier': 'TESTTEAM01', 'get-task-allow': true, 'keychain-access-groups': [`OLDPREFIX1.${bundleId}`] }
  const metadata: Record<string, unknown> = { uuid: materials.profile.uuid, createdAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(),
    teams: ['TESTTEAM01'], prefixes: ['OLDPREFIX1'], platforms: ['iOS'], devices: [udid], allDevices: false, certificates: [publicCertificate.toString('base64')], hasDerProfile: true,
    entitlements: { 'application-identifier': `OLDPREFIX1.${bundleId}`, 'com.apple.developer.team-identifier': 'TESTTEAM01', 'get-task-allow': true } }
  const files = new Map<string, string>([['Info.plist', JSON.stringify(appInfo)], ['Demo', 'app'], ['weights.bin', 'weights'], ['embedded.mobileprovision', 'approved-profile'],
    ['_CodeSignature/CodeResources', 'app-seal'], ['Frameworks/SDK.framework/SDK', 'sdk-signed'], ['Frameworks/SDK.framework/Info.plist', JSON.stringify(frameworkInfo)], ['Frameworks/SDK.framework/_CodeSignature/CodeResources', 'sdk-seal']])
  for (const [filename, value] of files) { await mkdir(path.dirname(path.join(app, filename)), { recursive: true, mode: 0o700 }); await writeFile(path.join(app, filename), value, { mode: filename === 'Demo' || filename.endsWith('/SDK') ? 0o700 : 0o600 }) }
  await writeFile(path.join(materialsRoot, 'developer.cer'), publicCertificate, { mode: 0o600 })
  await writeFile(path.join(materialsRoot, 'development.mobileprovision'), 'approved-profile', { mode: 0o600 })
  const materialBytes = JSON.stringify(materials)
  await writeFile(path.join(materialsRoot, 'policy.json'), materialBytes, { mode: 0o600 })
  const registered = describeXcodeTemplate(template)
  const specification = { schemaVersion: 1 as const, preparationMode: 'xcode_project' as const,
    template: { id: registered.id, version: registered.version, snapshotSha256: registered.snapshotSha256 }, build: { scheme: 'Demo', configuration: 'Debug', bundleId },
    sdk: registered.sdk, resources: registered.resources, protocolId: registered.protocolId, deviceId: 'iphone', videos: [{ artifactId: 'video-1', sha256: bytesHash('video'), sizeBytes: 5 }] }
  const inventory = await inventoryBuildProduct(app)
  const source = { runDirectory, approvalSha256: 'f'.repeat(64), product: { path: app, sha256: digest(inventory), bundleId, certificateSha256: materials.certificate.sha256, profileSha256: materials.profile.sha256, files: inventory },
    specification, applicationArtifactId: 'app-1', deviceSerial: udid }
  const claim: IosExecutionLeaseClaim = { leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'iphone', bundleId,
    targetKey: bytesHash(udid), ownerId: 'owner-1', fencingToken: 1, specificationSha256: digest(specification), productSha256: source.product.sha256, leaseDeadlineAt: new Date(now + 120_000).toISOString() }
  const execution: DeviceRunExecution = { taskId: claim.taskId, runId: claim.runId, deviceId: claim.deviceId, deviceSerial: udid, deviceName: 'synthetic phone', platform: 'ios', apkPath: app, apkPackageName: bundleId,
    videos: [], videoPath: '/unused/video.mp4', videoOriginalName: 'video.mp4', timeoutSeconds: 300, taskStatus: 'running', runStatus: 'running' }
  const runner = vi.fn<ProcessRunner['run']>(async (_command, args, options) => {
    if (args.includes('/usr/bin/openssl')) { await writeFile(path.join(options!.cwd!, 'signer.pem'), cert.toString()); await writeFile(path.join(options!.cwd!, 'payload.plist'), 'synthetic plist'); return { code: 0, stdout: '', stderr: '' } }
    if (args.includes('/usr/bin/python3')) return { code: 0, stdout: JSON.stringify(metadata), stderr: '' }
    if (args.includes('/usr/bin/plutil')) return { code: 0, stdout: await readFile(args.at(-1)!, 'utf8'), stderr: '' }
    if (args.includes('--extract-certificates')) await writeFile(`${args[args.indexOf('--extract-certificates') + 1]}0`, publicCertificate)
    if (args.includes('--entitlements') && args.at(-1)!.endsWith('.app')) await writeFile(args[args.indexOf('--entitlements') + 1], JSON.stringify(entitlements))
    if (args.includes('lipo')) return { code: 0, stdout: 'arm64\n', stderr: '' }
    if (args.includes('vtool')) return { code: 0, stdout: 'platform IOS\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  const builds = { acceptedExecutionProduct: vi.fn(() => structuredClone(source)) }, leases = { assertExecutable: vi.fn() }
  const options: IosSignedProductVerifierOptions = { productsRoot, materialsRoot, scratchRoot, developerDirectory, materialsPolicyRelativePath: 'policy.json', reviewedMaterialsPolicySha256: bytesHash(materialBytes) }
  const service = (overrides: Partial<IosSignedProductVerifierOptions> = {}, policyOverride = policy, clock = () => now) => new IosSignedProductVerifier({ ...options, ...overrides }, policyOverride, builds, leases, { run: runner }, clock)
  const controller = new AbortController(), install = vi.fn(async (product: Readonly<VerifiedIosInstallProduct>) => product.version)
  const verify = () => service().withVerifiedProduct(claim, execution, controller.signal, install)
  const wrap = (effect: (args: string[], execution: Parameters<ProcessRunner['run']>[2]) => Promise<void>) => {
    const original = runner.getMockImplementation()!
    runner.mockImplementation(async (command, args, execution) => { const value = await original(command, args, execution); await effect(args, execution); return value })
  }
  const acceptChanges = async () => { source.product.files = await inventoryBuildProduct(app); source.product.sha256 = digest(source.product.files); claim.productSha256 = source.product.sha256 }
  return { base, app, source, options, policy, materials, metadata, appInfo, entitlements, controller, execution, claim, runner, builds, leases, install, service, verify, wrap, acceptChanges }
}

describe('installation-time signature revalidation and private-copy lifetime', () => {
  it('checks local signed bytes and returns real versions only inside an awaited install callback', async () => {
    const f = await fixture()
    f.install.mockImplementation(async product => {
      expect(product).toMatchObject({ acceptedAppPath: f.app, bundleId, productSha256: f.claim.productSha256, applicationArtifactId: 'app-1', version: '1.0', bundleVersion: '2', executableName: 'Demo' })
      expect(product.appPath).not.toBe(f.app); expect(Object.isFrozen(product)).toBe(true)
      expect(await inventoryBuildProduct(product.appPath)).toEqual(f.source.product.files)
      expect((await lstat(path.join(product.appPath, 'Demo'))).mode & 0o777).toBe(0o700)
      return 'installed'
    })
    expect(await f.verify()).toBe('installed')
    const copy = f.install.mock.calls[0][0].appPath
    await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await inventoryBuildProduct(f.app)).toEqual(f.source.product.files)
    expect(await readdir(f.options.scratchRoot)).toEqual([])
    for (const [tool, args, options] of f.runner.mock.calls) {
      expect(tool).toBe('/usr/bin/env'); expect(args[0]).toBe('-i'); expect(options!.signal).toBe(f.controller.signal)
      expect(args.join(' ')).not.toMatch(/find-identity|unlock-keychain|xcodebuild|devicectl|--remove-signature/)
      if (args.includes('--verify')) expect(args).toEqual(expect.arrayContaining(['--strict', '--all-architectures', '-R']))
    }
  })

  it('retains the copy until installation actually settles, even after abort', async () => {
    const f = await fixture(); let finish!: () => void, entered!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve }), entering = new Promise<void>(resolve => { entered = resolve })
    f.install.mockImplementation(async product => { entered(); await pending; expect(await lstat(product.appPath)).toBeDefined(); return 'settled' })
    const operation = f.verify(); const assertion = expect(operation).rejects.toThrow('已取消')
    await entering; f.controller.abort()
    expect(await lstat(f.install.mock.calls[0][0].appPath)).toBeDefined()
    finish(); await assertion
    expect(await readdir(f.options.scratchRoot)).toEqual([])
  })

  it('cleans the private copy after installation failure, retaining original signed bytes', async () => {
    const f = await fixture(); f.install.mockRejectedValue(new Error('INSTALL_FAILED'))
    await expect(f.verify()).rejects.toThrow('INSTALL_FAILED')
    expect(await readdir(f.options.scratchRoot)).toEqual([])
    expect(await inventoryBuildProduct(f.app)).toEqual(f.source.product.files)
  })

  it('cannot install through a cancelled or stale lease', async () => {
    const f = await fixture(); f.controller.abort()
    await expect(f.verify()).rejects.toThrow('已取消'); expect(f.runner).not.toHaveBeenCalled()
    const g = await fixture(); g.leases.assertExecutable.mockImplementation(() => { throw new Error('STALE_LEASE') })
    await expect(g.verify()).rejects.toThrow('STALE_LEASE'); expect(g.runner).not.toHaveBeenCalled(); expect(g.install).not.toHaveBeenCalled()
  })

  it.each(['productsRoot', 'materialsRoot', 'scratchRoot', 'developerDirectory'] as const)('rejects unsafe configured %s', async key => {
    const f = await fixture()
    expect(() => f.service({ [key]: 'relative' })).toThrow('配置')
  })
  it.each(['material-pin', 'template-pin', 'nested-root'] as const)('does not invent approval after %s', async reason => {
    const f = await fixture()
    if (reason === 'material-pin') expect(() => f.service({ reviewedMaterialsPolicySha256: 'bad' })).toThrow()
    if (reason === 'template-pin') expect(() => f.service({}, { ...f.policy, reviewedRegistrationSha256: '0'.repeat(64) })).toThrow()
    if (reason === 'nested-root') expect(() => f.service({ scratchRoot: path.join(f.options.productsRoot, 'scratch') })).toThrow()
  })

  it.each(['profile', 'certificate', 'udid', 'spec', 'approval'] as const)('rejects inconsistent accepted source %s', async reason => {
    const f = await fixture()
    if (reason === 'profile') f.source.product.profileSha256 = 'a'.repeat(64)
    if (reason === 'certificate') f.source.product.certificateSha256 = 'b'.repeat(64)
    if (reason === 'udid') f.source.deviceSerial = '00008150-0000000000000000'
    if (reason === 'spec') f.source.specification.sdk.version = 'changed'
    if (reason === 'approval') f.source.approvalSha256 = ''
    await expect(f.verify()).rejects.toThrow(); expect(f.install).not.toHaveBeenCalled()
  })
  it.each(['missing', 'changed', 'link', 'extra'] as const)('rejects %s signed files before installation', async reason => {
    const f = await fixture(), filename = path.join(f.app, 'Demo')
    if (reason === 'missing') await rm(filename)
    if (reason === 'changed') await writeFile(filename, 'changed')
    if (reason === 'link') { await rm(filename); await symlink(path.join(f.app, 'weights.bin'), filename) }
    if (reason === 'extra') await writeFile(path.join(f.app, 'extra'), 'unaccepted')
    await expect(f.verify()).rejects.toThrow(); expect(f.install).not.toHaveBeenCalled()
  })

  it.each(['expiration', 'creation', 'device', 'certificate', 'prefix'] as const)('blocks nonmatching current profile metadata %s', async reason => {
    const f = await fixture()
    if (reason === 'expiration') f.metadata.expiresAt = new Date(now + 59_000).toISOString()
    if (reason === 'creation') f.metadata.createdAt = new Date(now + 1).toISOString()
    if (reason === 'device') f.metadata.devices = []
    if (reason === 'certificate') f.metadata.certificates = []
    if (reason === 'prefix') f.metadata.prefixes = ['TESTTEAM01']
    await expect(f.verify()).rejects.toThrow('元信息'); expect(f.install).not.toHaveBeenCalled()
  })
  it('rechecks certificate validity with the current clock, not build-time acceptance', async () => {
    const f = await fixture()
    await expect(f.service({}, f.policy, () => Date.parse(cert.validTo)).withVerifiedProduct(f.claim, f.execution, f.controller.signal, f.install)).rejects.toThrow('元信息')
    expect(f.install).not.toHaveBeenCalled()
  })

  it.each(['bundle', 'platform', 'executable', 'version', 'bundle-version'] as const)('rejects inconsistent signed Info.plist %s', async reason => {
    const f = await fixture()
    if (reason === 'bundle') f.appInfo.CFBundleIdentifier = 'other.bundle'
    if (reason === 'platform') f.appInfo.DTPlatformName = 'iphonesimulator'
    if (reason === 'executable') f.appInfo.CFBundleExecutable = 'Other'
    if (reason === 'version') f.appInfo.CFBundleShortVersionString = ''
    if (reason === 'bundle-version') f.appInfo.CFBundleVersion = 'invalid'
    await writeFile(path.join(f.app, 'Info.plist'), JSON.stringify(f.appInfo)); await f.acceptChanges()
    await expect(f.verify()).rejects.toThrow(); expect(f.install).not.toHaveBeenCalled()
  })
  it('rejects extra embedded code even if a new file inventory is presented', async () => {
    const f = await fixture(); await mkdir(path.join(f.app, 'PlugIns')); await writeFile(path.join(f.app, 'PlugIns', 'malicious'), 'extra')
    await f.acceptChanges(); await expect(f.verify()).rejects.toThrow('单一'); expect(f.install).not.toHaveBeenCalled()
  })
  it('rejects incorrect embedded profile bytes despite an accepted inventory', async () => {
    const f = await fixture(); await writeFile(path.join(f.app, 'embedded.mobileprovision'), 'wrong-profile'); await f.acceptChanges()
    await expect(f.verify()).rejects.toThrow('描述文件'); expect(f.install).not.toHaveBeenCalled()
  })
  it('rejects changed algorithm resources despite an accepted inventory', async () => {
    const f = await fixture(); await writeFile(path.join(f.app, 'weights.bin'), 'wrong-resource'); await f.acceptChanges()
    await expect(f.verify()).rejects.toThrow('算法资源'); expect(f.install).not.toHaveBeenCalled()
  })
  it('rejects extra App entitlements', async () => {
    const f = await fixture(); f.entitlements['unexpected-entitlement'] = true
    await expect(f.verify()).rejects.toThrow('最小权限'); expect(f.install).not.toHaveBeenCalled()
  })
  it('rejects SDK entitlements', async () => {
    const f = await fixture()
    f.wrap(async args => { if (args.includes('--entitlements') && args.at(-1)!.endsWith('.framework')) await writeFile(args[args.indexOf('--entitlements') + 1], JSON.stringify({ unexpected: true })) })
    await expect(f.verify()).rejects.toThrow('最小权限'); expect(f.install).not.toHaveBeenCalled()
  })
  it.each(['signature', 'truncated', 'certificate', 'architecture', 'platform'] as const)('refuses failed cryptographic/tool observation %s', async reason => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, options) => {
      const result = await original(command, args, options)
      if (reason === 'signature' && args.includes('--verify')) return { ...result, code: 1 }
      if (reason === 'truncated' && args.includes('--verify')) return { ...result, stderrTruncated: true }
      if (reason === 'certificate' && args.includes('--extract-certificates')) await writeFile(`${args[args.indexOf('--extract-certificates') + 1]}0`, 'wrong cert')
      if (reason === 'architecture' && args.includes('lipo')) return { ...result, stdout: 'arm64 x86_64' }
      if (reason === 'platform' && args.includes('vtool')) return { ...result, stdout: 'platform IOSSIMULATOR' }
      return result
    })
    await expect(f.verify()).rejects.toThrow(); expect(f.install).not.toHaveBeenCalled()
    expect(await readdir(f.options.scratchRoot)).toEqual([])
  })

  it.each(['source', 'policy', 'lease', 'copy'] as const)('refuses mid-verification %s change before installing', async reason => {
    const f = await fixture(); let changed = false
    f.wrap(async args => {
      if (!args.includes('--verify') || changed) return; changed = true
      if (reason === 'source') f.source.approvalSha256 = 'e'.repeat(64)
      if (reason === 'policy') await writeFile(path.join(f.options.materialsRoot, 'policy.json'), '{}')
      if (reason === 'lease') f.leases.assertExecutable.mockImplementation(() => { throw new Error('STALE_LEASE') })
      if (reason === 'copy') await writeFile(path.join(args.at(-1)!, 'Demo'), 'changed-after-check')
    })
    await expect(f.verify()).rejects.toThrow(); expect(f.install).not.toHaveBeenCalled()
    expect(await readdir(f.options.scratchRoot)).toEqual([])
  })
  it('does not let changes to accepted source after copying affect installed bytes', async () => {
    const f = await fixture(); let changed = false
    f.wrap(async args => { if (args.includes('--verify') && !changed) { changed = true; await writeFile(path.join(f.app, 'Demo'), 'concurrent-source-change') } })
    f.install.mockImplementation(async product => { expect(await readFile(path.join(product.appPath, 'Demo'), 'utf8')).toBe('app'); return 'safe-copy' })
    expect(await f.verify()).toBe('safe-copy')
  })
  it('requires private scratch and products roots', async () => {
    const f = await fixture(); await chmod(f.options.scratchRoot, 0o755)
    await expect(f.verify()).rejects.toThrow('私有'); expect(f.install).not.toHaveBeenCalled()
  })
})
