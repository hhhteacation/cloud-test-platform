import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { ProcessError, type ProcessRunner } from '../process.js'
import { IosSignedBuildService, type SignedBuildApproval, type SignedBuildOptions } from './signed-build.js'
import { registrationDigest } from './unsigned-build.js'
import type { SigningMaterialsPolicy } from './signing-materials.js'
import { IosXcodeCatalogService, type RegisteredXcodeTemplate } from './xcode-catalog.js'
import { IosXcodePreparationService } from './xcode-preparations.js'

// Synthetic public test certificate only; no private key or real Apple identity.
import { publicCertificate } from './test-support/synthetic-signing-certificate.js'
const cert = new X509Certificate(publicCertificate)
const now = Date.parse(cert.validFrom) + 60_000
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const dirs: string[] = [], databases: PlatformDatabase[] = []

async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-approved-signing-'))); dirs.push(base)
  const templatesRoot = path.join(base, 'templates'), buildsRoot = path.join(base, 'builds'), materialsRoot = path.join(base, 'materials'), scratchRoot = path.join(base, 'scratch'), artifactsDir = path.join(base, 'artifacts'), keychainRoot = path.join(base, 'keychain')
  for (const root of [templatesRoot, buildsRoot, materialsRoot, artifactsDir, keychainRoot]) await mkdir(root, { mode: 0o700 })
  const frameworkInfo = JSON.stringify({ CFBundleIdentifier: 'com.example.sdk', CFBundleExecutable: 'SDK' })
  const inputs = new Map<string, Buffer>([
    ['Demo.xcodeproj/project.pbxproj', Buffer.from('project reviewed')],
    ['Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme', Buffer.from('<Scheme />')],
    ['SDK.framework/SDK', Buffer.from('sdk-binary')], ['SDK.framework/Info.plist', Buffer.from(frameworkInfo)],
    ['Demo/Assets/weights.bin', Buffer.from('weights')],
  ])
  const template: RegisteredXcodeTemplate = { id: 'demo', name: 'Demo', version: 'v1', rootRelativePath: 'demo/v1', projectRelativePath: 'Demo.xcodeproj', scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo', protocolId: 'demo-v1', sdkName: 'SDK.framework', sdkVersion: '1', resourcePaths: ['Demo/Assets/weights.bin'], files: [] }
  for (const [relative, bytes] of inputs) {
    const absolute = path.join(templatesRoot, template.rootRelativePath, relative)
    await mkdir(path.dirname(absolute), { recursive: true }); await writeFile(absolute, bytes)
    template.files.push({ path: relative, sizeBytes: bytes.length, sha256: sha(bytes) })
  }
  const developerDirectory = path.join(base, 'Developer'); await mkdir(path.join(developerDirectory, 'usr/bin'), { recursive: true })
  await writeFile(path.join(developerDirectory, 'usr/bin/xcodebuild'), 'fake', { mode: 0o700 })
  const db = new PlatformDatabase({ databasePath: path.join(base, 'test.sqlite'), seedDevice: false, markInterruptedTasks: false }); databases.push(db)
  db.db.prepare("INSERT INTO devices (id,name,manufacturer,os_version,api_level,architecture,execution_mode,eligible,serial,platform) VALUES ('iphone','iPhone','Apple','18',0,'arm64','xctest',0,'PRIVATE-TEST-UDID','ios')").run()
  const videoPath = path.join(artifactsDir, 'video.mp4'); await writeFile(videoPath, 'video')
  const video = db.insertArtifact({ kind: 'video', originalName: 'video.mp4', mimeType: 'video/mp4', storagePath: videoPath, sizeBytes: 5, sha256: sha('video') })
  const catalog = new IosXcodeCatalogService({ dataDir: base, artifactsDir, iosXcodeTemplatesDir: templatesRoot, maxVideoBytes: 1024, maxTaskVideos: 10, maxTaskInputVideoBytes: 4096 }, db, [template])
  const configuration = { templateId: template.id, templateVersion: template.version, videoArtifactIds: [video.id], deviceId: 'iphone' }
  const preparation = await new IosXcodePreparationService(catalog, db.iosXcodePreparations).create({ ...configuration, requestId: randomUUID(), expectedSpecificationSha256: (await catalog.preflight(configuration)).specificationSha256 })
  const policy: SigningMaterialsPolicy = { schemaVersion: 1, mode: 'development', template: { id: template.id, version: template.version, bundleId: template.bundleId, registrationSha256: registrationDigest(template) }, teamId: 'TESTTEAM01', applicationIdentifierPrefix: 'OLDPREFIX1', certificate: { path: 'developer.cer', sha256: sha(publicCertificate) }, profile: { path: 'development.mobileprovision', sha256: sha('pinned-profile-bytes'), uuid: '11111111-2222-3333-4444-555555555555' }, devices: [{ deviceId: 'iphone', udid: '00008030-001544522E60802E' }] }
  const metadata = { uuid: policy.profile.uuid, createdAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(), teams: [policy.teamId], prefixes: [policy.applicationIdentifierPrefix], platforms: ['iOS'], devices: [policy.devices[0]!.udid], allDevices: false, certificates: [publicCertificate.toString('base64')], hasDerProfile: true, entitlements: { 'application-identifier': 'OLDPREFIX1.com.example.demo', 'com.apple.developer.team-identifier': policy.teamId, 'get-task-allow': true } }
  await writeFile(path.join(materialsRoot, 'developer.cer'), publicCertificate, { mode: 0o600 })
  await writeFile(path.join(materialsRoot, 'development.mobileprovision'), 'pinned-profile-bytes', { mode: 0o600 })
  const keychainPath = path.join(keychainRoot, 'approved.keychain-db'); await writeFile(keychainPath, 'synthetic-keychain-placeholder', { mode: 0o600 })
  const approval: SignedBuildApproval = { schemaVersion: 1, purpose: 'approved_ios_development_build', preparationId: preparation.id, specificationSha256: preparation.specificationSha256, registrationSha256: registrationDigest(template), materialsPolicySha256: '', developerDirectory, keychainPath, expiresAt: new Date(now + 3600_000).toISOString() }
  const options: SignedBuildOptions = { templatesRoot, buildsRoot, developerDirectory, materialsRoot, scratchRoot, materialsPolicyRelativePath: 'policy.json', approvalRelativePath: 'approval.json' }
  const approve = async () => {
    const bytes = JSON.stringify(policy); await writeFile(path.join(materialsRoot, 'policy.json'), bytes, { mode: 0o600 })
    options.reviewedMaterialsPolicySha256 = approval.materialsPolicySha256 = sha(bytes)
    const grant = JSON.stringify(approval); await writeFile(path.join(materialsRoot, 'approval.json'), grant, { mode: 0o600 }); options.reviewedApprovalSha256 = sha(grant)
  }
  await approve()
  const identity = createHash('sha1').update(publicCertificate).digest('hex').toUpperCase()
  const entitlements: Record<string, unknown> = { ...metadata.entitlements, 'keychain-access-groups': ['OLDPREFIX1.com.example.demo'] }
  const runner = vi.fn<ProcessRunner['run']>(async (_command, args, execution) => {
    if (args.includes('/usr/bin/openssl')) {
      await writeFile(path.join(execution!.cwd!, 'signer.pem'), cert.toString()); await writeFile(path.join(execution!.cwd!, 'payload.plist'), 'mock-payload')
      return { code: 0, stdout: '', stderr: 'CMS Verification successful' }
    }
    if (args.some(arg => arg.endsWith('/python3'))) return { code: 0, stdout: JSON.stringify(metadata), stderr: '' }
    const index = args.indexOf('LANG=en_US.UTF-8') + 1, tool = args[index]!, toolArgs = args.slice(index + 1)
    const signed = toolArgs.includes('CODE_SIGNING_ALLOWED=YES')
    if (tool.endsWith('/xcodebuild') && toolArgs.includes('build')) {
      const derived = toolArgs[toolArgs.indexOf('-derivedDataPath') + 1]!
      const app = path.join(derived, 'Build/Products/Debug-iphoneos/Demo.app')
      await mkdir(path.join(app, 'Frameworks/SDK.framework'), { recursive: true })
      await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: template.bundleId, CFBundleExecutable: 'Demo', DTPlatformName: 'iphoneos', CFBundleSupportedPlatforms: ['iPhoneOS'] }))
      await writeFile(path.join(app, 'Demo'), signed ? 'signed-app' : 'app-binary')
      await writeFile(path.join(app, 'Frameworks/SDK.framework/SDK'), signed ? 'sdk-binary-SIGNATURE' : 'sdk-binary')
      await writeFile(path.join(app, 'Frameworks/SDK.framework/Info.plist'), frameworkInfo)
      await writeFile(path.join(app, 'weights.bin'), 'weights')
      if (signed) {
        await writeFile(path.join(app, 'embedded.mobileprovision'), 'pinned-profile-bytes')
        for (const nested of [app, path.join(app, 'Frameworks/SDK.framework')]) { await mkdir(path.join(nested, '_CodeSignature')); await writeFile(path.join(nested, '_CodeSignature/CodeResources'), 'seal') }
      }
    }
    if (tool.endsWith('/security')) return { code: 0, stdout: `  1) ${identity} "Synthetic Development Test"\n     1 valid identities found\n`, stderr: '' }
    if (tool.endsWith('/codesign')) {
      if (toolArgs.includes('--extract-certificates')) await writeFile(`${toolArgs[toolArgs.indexOf('--extract-certificates') + 1]}0`, publicCertificate)
      if (toolArgs.includes('--entitlements')) {
        const destination = toolArgs[toolArgs.indexOf('--entitlements') + 1]!
        if (toolArgs.at(-1)!.endsWith('.app')) await writeFile(destination, JSON.stringify(entitlements))
      }
      if (toolArgs.includes('--remove-signature')) { const filename = toolArgs.at(-1)!; await writeFile(filename, (await readFile(filename, 'utf8')).replace(/-SIGNATURE$/, '')) }
      if (toolArgs.includes('-d')) return { code: 1, stdout: '', stderr: 'code object is not signed at all' }
    }
    if (tool.endsWith('/plutil')) return { code: 0, stdout: await readFile(toolArgs.at(-1)!, 'utf8'), stderr: '' }
    if (toolArgs[0] === 'lipo') return { code: 0, stdout: 'arm64\n', stderr: '' }
    if (toolArgs[0] === 'vtool') return { code: 0, stdout: 'platform IOS\n', stderr: '' }
    return { code: 0, stdout: 'tool version\n', stderr: '' }
  })
  const service = (overrides: Partial<SignedBuildOptions> = {}, clock = () => now) => new IosSignedBuildService({ ...options, ...overrides }, { template, reviewedRegistrationSha256: registrationDigest(template), productName: 'Demo' }, db.iosXcodePreparations, catalog, { run: runner }, clock)
  const wrap = (effect: (args: string[], execution: Parameters<ProcessRunner['run']>[2]) => Promise<void>) => {
    const original = runner.getMockImplementation()!
    runner.mockImplementation(async (command, args, execution) => { const result = await original(command, args, execution); await effect(args, execution); return result })
  }
  return { base, options, template, preparation, policy, approval, metadata, runner, service, approve, db, identity, keychainPath, videoPath, entitlements, wrap }
}
afterEach(async () => { databases.splice(0).forEach(db => db.close()); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

const isSignedBuild = (args: string[]) => args.includes('build') && args.includes('CODE_SIGNING_ALLOWED=YES')
const signedApp = (args: string[]) => path.join(args[args.indexOf('-derivedDataPath') + 1]!, 'Build/Products/Debug-iphoneos/Demo.app')

describe('administrator approved signed build from a persisted preparation', () => {
  it('accepts a verified local product, but does not create tasks, mutate the preparation, authorize install or run devices', async () => {
    const f = await fixture(), before = f.db.iosXcodePreparations.get(f.preparation.id)
    const result = await f.service().build(f.preparation.id)
    expect(result, JSON.stringify(result.failure)).toMatchObject({ status: 'accepted', signingAttempted: true, signingPerformed: true, keychainAccessed: true, executionEnabled: false, installAuthorized: false, effectiveProfileAuthorization: 'device_verification_required', product: { bundleId: f.template.bundleId } })
    expect(f.db.iosXcodePreparations.get(f.preparation.id)).toEqual(before)
    for (const table of ['tasks', 'device_runs', 'task_outputs', 'task_logs', 'video_run_results']) expect(f.db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n).toBe(0)
    expect(f.db.listQueuedDeviceRunJobs()).toEqual([])
    expect(f.db.listVideoArtifacts()).toHaveLength(1)
    expect((await lstat(path.join(result.runDirectory!, 'signed-build-evidence.json'))).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(path.join(result.runDirectory!, 'signed-build-evidence.json'), 'utf8'))).toEqual(result)
    const identity = result.commands.find(command => command.tool === '/usr/bin/security')!
    expect(identity.args).toEqual(['find-identity', '-v', '-p', 'codesigning', f.keychainPath])
    const build = result.commands.find(command => command.args.includes('build'))!
    expect(build.args).toEqual(expect.arrayContaining(['CODE_SIGN_STYLE=Manual', `CODE_SIGN_IDENTITY=${f.identity}`, 'DEVELOPMENT_TEAM=TESTTEAM01', `OTHER_CODE_SIGN_FLAGS=--keychain ${f.keychainPath}`, '-disableAutomaticPackageResolution']))
    for (const [command, args, execution] of f.runner.mock.calls) {
      expect(command).toBe('/usr/bin/env'); expect(args[0]).toBe('-i'); expect(execution?.timeoutMs).toBeGreaterThan(0)
      expect(args).not.toContain('import')
      expect(args.join(' ')).not.toMatch(/allowProvisioningUpdates|unlock-keychain|list-keychains|devicectl|idevice|xcode-select/)
    }
    expect(result.commands.filter(command => command.args.includes('--verify'))).toHaveLength(2)
    expect(result.commands.some(command => command.args.includes('--deep'))).toBe(false)
    expect(await readdir(path.join(f.options.buildsRoot, 'signing-locks'))).toEqual([])
  })
  it('does not inspect any files, records or tools without independent signing approval', async () => {
    const runner = { run: vi.fn() }, get = vi.fn(), preflight = vi.fn()
    const result = await new IosSignedBuildService({ templatesRoot: '/unused', buildsRoot: '/unused', scratchRoot: '/unused', developerDirectory: '/unused' }, { template: {} as RegisteredXcodeTemplate, reviewedRegistrationSha256: '', productName: 'Demo' }, { get }, { preflight }, runner).build('unknown')
    expect(result).toMatchObject({ status: 'not_configured', keychainAccessed: false, signingAttempted: false, failure: { code: 'SIGNING_BUILD_APPROVAL_REQUIRED' } })
    expect(get).not.toHaveBeenCalled(); expect(preflight).not.toHaveBeenCalled(); expect(runner.run).not.toHaveBeenCalled()
  })
  it.each(['expired', 'record', 'specification', 'registration', 'toolchain', 'extra-field'] as const)('rejects %s approval before any tools or keychain access', async kind => {
    const f = await fixture()
    if (kind === 'expired') f.approval.expiresAt = new Date(now).toISOString()
    if (kind === 'record') f.approval.preparationId = `ios-preparation-${randomUUID()}`
    if (kind === 'specification') f.approval.specificationSha256 = '0'.repeat(64)
    if (kind === 'registration') f.approval.registrationSha256 = '0'.repeat(64)
    if (kind === 'toolchain') f.approval.developerDirectory = '/other'
    if (kind === 'extra-field') Object.assign(f.approval, { installAuthorized: true })
    await f.approve()
    const result = await f.service().build(f.preparation.id)
    expect(result).toMatchObject({ status: 'blocked', keychainAccessed: false, signingAttempted: false }); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['approval', 'policy', 'template', 'video', 'certificate', 'profile'] as const)('rejects changed pinned %s input without keychain access', async kind => {
    const f = await fixture()
    const filenames = { approval: path.join(f.options.materialsRoot!, 'approval.json'), policy: path.join(f.options.materialsRoot!, 'policy.json'), template: path.join(f.options.templatesRoot, f.template.rootRelativePath, 'SDK.framework/SDK'), video: f.videoPath, certificate: path.join(f.options.materialsRoot!, 'developer.cer'), profile: path.join(f.options.materialsRoot!, 'development.mobileprovision') }
    await writeFile(filenames[kind], 'tampered')
    expect(await f.service().build(f.preparation.id)).toMatchObject({ status: 'blocked', keychainAccessed: false, signingAttempted: false })
    expect(f.runner.mock.calls.some(call => call[1].includes('/usr/bin/security'))).toBe(false)
  })
  it.each(['cancelled', 'missing'] as const)('rejects a %s preparation without any tool invocation', async kind => {
    const f = await fixture()
    if (kind === 'cancelled') f.db.iosXcodePreparations.cancel(f.preparation.id)
    else {
      f.db.db.prepare('DELETE FROM ios_xcode_preparation_events WHERE preparation_id = ?').run(f.preparation.id)
      f.db.db.prepare('DELETE FROM ios_xcode_preparations WHERE id = ?').run(f.preparation.id)
    }
    expect(await f.service().build(f.preparation.id)).toMatchObject({ status: 'blocked', failure: { code: 'PREPARATION_NOT_ACTIVE' } }); expect(f.runner).not.toHaveBeenCalled()
  })
  it('rejects a device outside the separately approved profile policy', async () => {
    const f = await fixture(); f.policy.devices[0]!.deviceId = 'different'; await f.approve()
    expect(await f.service().build(f.preparation.id)).toMatchObject({ failure: { code: 'SIGNING_DEVICE_NOT_APPROVED' }, keychainAccessed: false }); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['symlink', 'public-permissions'] as const)('rejects an unsafe %s dedicated keychain before accessing it', async kind => {
    const f = await fixture()
    if (kind === 'symlink') { await rm(f.keychainPath); await symlink(path.join(f.options.materialsRoot!, 'developer.cer'), f.keychainPath) }
    else await chmod(f.keychainPath, 0o644)
    expect(await f.service().build(f.preparation.id)).toMatchObject({ status: 'blocked', keychainAccessed: false, signingAttempted: false })
  })
  it('does not silently replace an unavailable approved signing identity', async () => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, execution) => args.includes('/usr/bin/security') ? { code: 0, stdout: '0 valid identities found', stderr: '' } : original(command, args, execution))
    expect(await f.service().build(f.preparation.id)).toMatchObject({ failure: { code: 'APPROVED_IDENTITY_UNAVAILABLE' }, signingAttempted: false, keychainAccessed: true })
    expect(f.runner.mock.calls.some(call => isSignedBuild(call[1]))).toBe(false)
  })
  it.each(['nonzero', 'timeout', 'truncated'] as const)('rejects signed build %s observations even with success text', async kind => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, execution) => {
      if (isSignedBuild(args)) {
        const observation = { code: kind === 'nonzero' ? 65 : 0, stdout: '** BUILD SUCCEEDED **', stderr: '', stdoutTruncated: kind === 'truncated' }
        if (kind === 'timeout') throw new ProcessError('timeout', command, args, observation)
        return observation
      }
      return original(command, args, execution)
    })
    const result = await f.service().build(f.preparation.id)
    expect(result).toMatchObject({ status: 'blocked', signingAttempted: true, signingPerformed: false, stage: 'signed_build' }); expect(result.product).toBeUndefined()
  })
  it.each(['profile', 'bundle', 'sdk', 'resource', 'leaf', 'entitlements', 'nested', 'extra-file', 'platform', 'framework-entitlements'] as const)('rejects incorrect signed %s product evidence', async kind => {
    const f = await fixture()
    if (kind === 'entitlements') f.entitlements['unknown.permission'] = true
    const original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, execution) => {
      const result = await original(command, args, execution)
      if (isSignedBuild(args)) {
        const app = signedApp(args)
        if (kind === 'profile') await writeFile(path.join(app, 'embedded.mobileprovision'), 'different-profile')
        if (kind === 'bundle') await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'different' }))
        if (kind === 'sdk') await writeFile(path.join(app, 'Frameworks/SDK.framework/SDK'), 'substituted-sdk-SIGNATURE')
        if (kind === 'resource') await writeFile(path.join(app, 'weights.bin'), 'different')
        if (kind === 'nested') { await mkdir(path.join(app, 'PlugIns')); await writeFile(path.join(app, 'PlugIns/extra'), 'extra') }
        if (kind === 'extra-file') await writeFile(path.join(app, 'unexpected-helper'), 'extra')
      }
      if (kind === 'leaf' && args.includes('--extract-certificates')) await writeFile(`${args[args.indexOf('--extract-certificates') + 1]}0`, 'other-certificate')
      if (kind === 'platform' && args.includes('vtool') && args.some(arg => arg.includes('signed-derived-data'))) return { code: 0, stdout: 'platform IOSSIMULATOR', stderr: '' }
      if (kind === 'framework-entitlements' && args.includes('--entitlements') && args.at(-1)!.endsWith('.framework')) await writeFile(args[args.indexOf('--entitlements') + 1]!, '{"get-task-allow":true}')
      return result
    })
    const result = await f.service().build(f.preparation.id)
    expect(result, kind).toMatchObject({ status: 'blocked', stage: 'product_acceptance', signingPerformed: true, installAuthorized: false }); expect(result.product).toBeUndefined()
  })
  it.each(['signal', 'record', 'approval', 'policy', 'source'] as const)('rechecks %s after signed build, before accepting a product', async kind => {
    const f = await fixture(), controller = new AbortController()
    f.wrap(async (args, execution) => {
      if (!isSignedBuild(args)) return
      if (kind === 'signal') controller.abort()
      if (kind === 'record') f.db.iosXcodePreparations.cancel(f.preparation.id)
      if (kind === 'approval') await writeFile(path.join(f.options.materialsRoot!, 'approval.json'), 'tampered')
      if (kind === 'policy') await writeFile(path.join(f.options.materialsRoot!, 'policy.json'), 'tampered')
      if (kind === 'source') await writeFile(path.join(execution!.cwd!, 'SDK.framework/SDK'), 'tampered')
    })
    const result = await f.service().build(f.preparation.id, controller.signal)
    expect(result).toMatchObject({ status: 'blocked', installAuthorized: false }); expect(result.product).toBeUndefined()
  })
  it('rechecks expiry during the build, not just before it', async () => {
    const f = await fixture(); let time = now
    f.wrap(async args => { if (isSignedBuild(args)) time = now + 3600_001 })
    expect(await f.service({}, () => time).build(f.preparation.id)).toMatchObject({ status: 'blocked', failure: { code: 'SIGNING_BUILD_APPROVAL_EXPIRED' } })
  })
  it.each(['template', 'sdk', 'resources', 'protocol', 'build'] as const)('rejects a validly hashed but incompatible %s preparation snapshot', async kind => {
    const f = await fixture(), spec = structuredClone(f.preparation.specification)
    if (kind === 'template') spec.template.id = 'different'
    if (kind === 'sdk') spec.sdk.sha256 = '0'.repeat(64)
    if (kind === 'resources') spec.resources.count += 1
    if (kind === 'protocol') spec.protocolId = 'different'
    if (kind === 'build') spec.build.bundleId = 'com.example.different'
    const bytes = JSON.stringify(spec)
    // Insert an incompatible immutable snapshot through the persistence seam; never bypass
    // the database trigger that deliberately forbids changing an admitted preparation.
    const incompatible = f.db.iosXcodePreparations.create(randomUUID(), sha(bytes), {
      configurationValid: true, executionEnabled: false, checkedAt: new Date(now).toISOString(),
      specification: spec, specificationSha256: sha(bytes), blockers: [],
    })
    f.approval.preparationId = incompatible.id
    f.approval.specificationSha256 = sha(bytes); await f.approve()
    expect(await f.service().build(incompatible.id)).toMatchObject({ status: 'blocked', failure: { code: 'PREPARATION_TEMPLATE_MISMATCH' }, keychainAccessed: false })
    expect(f.runner).not.toHaveBeenCalled()
  })
  it('excludes a concurrent signed build for the same preparation until the active build exits', async () => {
    const f = await fixture()
    let entered!: () => void, release!: () => void
    const atSignedBuild = new Promise<void>(resolve => { entered = resolve })
    const mayFinish = new Promise<void>(resolve => { release = resolve })
    f.wrap(async args => { if (isSignedBuild(args)) { entered(); await mayFinish } })
    const active = f.service().build(f.preparation.id)
    await atSignedBuild
    try {
      expect(await f.service().build(f.preparation.id)).toMatchObject({ status: 'blocked', failure: { code: 'SIGNING_BUILD_LOCKED' }, keychainAccessed: false, signingAttempted: false })
    } finally { release() }
    expect(await active).toMatchObject({ status: 'accepted' })
    expect(f.runner.mock.calls.filter(call => isSignedBuild(call[1]))).toHaveLength(1)
  })
  it('refuses a stale build lock instead of taking it over automatically', async () => {
    const f = await fixture(), lock = path.join(f.options.buildsRoot, 'signing-locks', sha(JSON.stringify(f.preparation.id)))
    await mkdir(lock, { recursive: true, mode: 0o700 })
    expect(await f.service().build(f.preparation.id)).toMatchObject({ failure: { code: 'SIGNING_BUILD_LOCKED' }, keychainAccessed: false })
    expect((await lstat(lock)).isDirectory()).toBe(true)
  })
})
