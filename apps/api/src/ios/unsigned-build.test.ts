import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProcessError, type ProcessRunner } from '../process.js'
import type { RegisteredXcodeTemplate } from './xcode-catalog.js'
import { IosUnsignedBuildService, registrationDigest } from './unsigned-build.js'
import { videoStabilizerUnsignedBuildPolicy } from './templates/video-stabilizer-build-policy.js'

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const dirs: string[] = []
const fixture = async (buildEffect?: (app: string, args: string[]) => Promise<void>) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-unsigned-build-'))); dirs.push(base)
  const templatesRoot = path.join(base, 'templates'), buildsRoot = path.join(base, 'builds')
  await mkdir(templatesRoot, { mode: 0o700 }); await mkdir(buildsRoot, { mode: 0o700 })
  const files = new Map<string, Buffer>([
    ['Demo.xcodeproj/project.pbxproj', Buffer.from('project reviewed')],
    ['Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme', Buffer.from('<Scheme />')],
    ['Demo.xcodeproj/project.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist', Buffer.from('<plist />')],
    ['SDK.framework/SDK', Buffer.from('sdk-binary')],
    ['Demo/Assets/weights.bin', Buffer.from('weights')],
  ])
  const template: RegisteredXcodeTemplate = {
    id: 'demo', name: 'Demo', version: 'v1', rootRelativePath: 'demo/v1', projectRelativePath: 'Demo.xcodeproj',
    scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo', protocolId: 'demo-v1', sdkName: 'SDK.framework', sdkVersion: '1',
    resourcePaths: ['Demo/Assets/weights.bin'], files: [],
  }
  for (const [relative, bytes] of files) {
    const absolute = path.join(templatesRoot, template.rootRelativePath, relative)
    await mkdir(path.dirname(absolute), { recursive: true }); await writeFile(absolute, bytes)
    template.files.push({ path: relative, sizeBytes: bytes.length, sha256: sha(bytes) })
  }
  const developerDirectory = path.join(base, 'Developer'); await mkdir(path.join(developerDirectory, 'usr/bin'), { recursive: true })
  const fakeTool = path.join(developerDirectory, 'usr/bin/xcodebuild'); await writeFile(fakeTool, 'fake'); await chmod(fakeTool, 0o700)
  const runner = vi.fn<ProcessRunner['run']>(async (_command, args) => {
    const toolIndex = args.indexOf('LANG=en_US.UTF-8') + 1
    const tool = args[toolIndex]!
    const toolArgs = args.slice(toolIndex + 1)
    if (tool.endsWith('/xcodebuild') && toolArgs.includes('build')) {
      const derived = toolArgs[toolArgs.indexOf('-derivedDataPath') + 1]
      const app = path.join(derived, 'Build/Products/Debug-iphoneos/Demo.app')
      await mkdir(path.join(app, 'Frameworks/SDK.framework'), { recursive: true })
      await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'com.example.demo', CFBundleExecutable: 'Demo', DTPlatformName: 'iphoneos', CFBundleSupportedPlatforms: ['iPhoneOS'] }))
      await writeFile(path.join(app, 'Demo'), 'app-binary')
      await writeFile(path.join(app, 'Frameworks/SDK.framework/SDK'), files.get('SDK.framework/SDK')!)
      await writeFile(path.join(app, 'weights.bin'), files.get('Demo/Assets/weights.bin')!)
      await buildEffect?.(app, toolArgs)
    }
    if (toolArgs[0] === 'lipo') return { code: 0, stdout: 'arm64\n', stderr: '' }
    if (toolArgs[0] === 'vtool') return { code: 0, stdout: 'platform IOS\n', stderr: '' }
    if (tool.endsWith('/codesign')) return { code: 1, stdout: '', stderr: 'code object is not signed at all' }
    if (tool.endsWith('/plutil')) {
      const plist = toolArgs.at(-1)!
      return { code: 0, stdout: await readFile(plist, 'utf8'), stderr: '' }
    }
    return { code: 0, stdout: 'tool version\n', stderr: '' }
  })
  const service = () => new IosUnsignedBuildService({ templatesRoot, buildsRoot, developerDirectory }, { template, reviewedRegistrationSha256: registrationDigest(template), productName: 'Demo' }, { run: runner })
  return { base, templatesRoot, buildsRoot, template, runner, service }
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

describe('iOS reviewed unsigned build gate', () => {
  it('keeps the production template registration pinned to its reviewed unsigned-build policy', () => {
    expect(registrationDigest(videoStabilizerUnsignedBuildPolicy.template)).toBe(videoStabilizerUnsignedBuildPolicy.reviewedRegistrationSha256)
  })
  it.each(['symbolic', 'hard'])('rejects %s links inside the product', async kind => {
    const f = await fixture(async app => {
      const source = path.join(app, 'Demo'), destination = path.join(app, 'unexpected-link')
      if (kind === 'symbolic') await symlink(source, destination)
      else await link(source, destination)
    })
    expect(await f.service().build()).toMatchObject({ status: 'failed', stage: 'inspect_product', installAuthorized: false })
  })
  it('rejects a registered scheme execution action before running tools', async () => {
    const f = await fixture()
    const relative = 'Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme'
    const bytes = Buffer.from('<Scheme><PreActions><ExecutionAction /></PreActions></Scheme>')
    await writeFile(path.join(f.templatesRoot, f.template.rootRelativePath, relative), bytes)
    const index = f.template.files.findIndex(file => file.path === relative)
    f.template.files[index] = { path: relative, sizeBytes: bytes.length, sha256: sha(bytes) }
    expect(await f.service().build()).toMatchObject({ status: 'failed', stage: 'capture_inputs', installAuthorized: false })
    expect(f.runner).not.toHaveBeenCalled()
  })
  it('builds only a staged manifest snapshot and records an unsigned iPhoneOS product without authorizing install', async () => {
    const f = await fixture()
    const evidence = await f.service().build()
    expect(evidence).toMatchObject({ status: 'succeeded', signing: 'disabled', installAuthorized: false, product: { bundleId: 'com.example.demo', platform: 'iPhoneOS' } })
    expect(evidence.commands.map(command => command.tool)).toContainEqual(expect.stringMatching(/xcodebuild$/))
    expect(evidence.product?.files.map(file => file.path)).toContain('weights.bin')
    expect(evidence.product?.files.map(file => file.path)).not.toContain('embedded.mobileprovision')
    const buildCommand = f.runner.mock.calls.map(call => call[1]).find(args => args.includes('build'))!
    expect(buildCommand).toContain('CODE_SIGNING_ALLOWED=NO')
    expect(buildCommand).toContain('COMPILER_INDEX_STORE_ENABLE=NO')
    expect(buildCommand).toContain('-disableAutomaticPackageResolution')
    expect(buildCommand).toContain('DEVELOPMENT_TEAM=')
    expect(JSON.stringify(buildCommand)).not.toContain('-allowProvisioningUpdates')
  })
  it('fails closed before running tools when the approved registration digest changes', async () => {
    const f = await fixture()
    const service = new IosUnsignedBuildService({ templatesRoot: f.templatesRoot, buildsRoot: f.buildsRoot, developerDirectory: path.join(f.base, 'Developer') }, { template: f.template, reviewedRegistrationSha256: '0'.repeat(64), productName: 'Demo' }, { run: f.runner })
    await expect(service.build()).rejects.toThrow(/重新审查/)
    expect(f.runner).not.toHaveBeenCalled()
  })
  it('rejects build scripts and package references in the exact registered project bytes', async () => {
    const f = await fixture()
    const project = path.join(f.templatesRoot, f.template.rootRelativePath, 'Demo.xcodeproj/project.pbxproj')
    const malicious = Buffer.from('PBXShellScriptBuildPhase = shellScript;')
    await writeFile(project, malicious)
    f.template.files[0] = { ...f.template.files[0]!, sizeBytes: malicious.length, sha256: sha(malicious) }
    const evidence = await f.service().build()
    expect(evidence).toMatchObject({ status: 'failed', stage: 'capture_inputs', installAuthorized: false })
    expect(evidence.failure).toContain('不允许构建脚本')
    expect(f.runner).not.toHaveBeenCalled()
  })
  it('clears inherited environment and fixes generic device destination without any provisioning/device command', async () => {
    const f = await fixture(); const evidence = await f.service().build()
    expect(evidence.status).toBe('succeeded')
    for (const [command, args, options] of f.runner.mock.calls) {
      expect(command).toBe('/usr/bin/env'); expect(args[0]).toBe('-i')
      expect(args).toContain('PATH=/usr/bin:/bin:/usr/sbin:/sbin')
      expect(options?.cwd).toBe(path.join(evidence.runDirectory, 'source'))
      expect(options?.timeoutMs).toBeGreaterThan(0)
      expect(JSON.stringify(args)).not.toMatch(/devicectl|idevice|security|allowProvisioning/)
    }
    expect(evidence.commands.find(command => command.args.includes('build'))?.args).toContain('generic/platform=iOS')
  })
  it('rejects template tampering before any tool command', async () => {
    const f = await fixture()
    await writeFile(path.join(f.templatesRoot, f.template.rootRelativePath, 'SDK.framework/SDK'), 'modified')
    const result = await f.service().build()
    expect(result.status).toBe('failed'); expect(f.runner).not.toHaveBeenCalled()
  })
  it('retains actual failed build exit evidence instead of interpreting stdout markers as success', async () => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, options) => args.includes('build')
      ? { code: 65, stdout: '** BUILD SUCCEEDED **', stderr: 'real failure' }
      : original(command, args, options))
    const result = await f.service().build()
    expect(result).toMatchObject({ status: 'failed', stage: 'build', installAuthorized: false })
    expect(result.commands.at(-1)?.code).toBe(65); expect(result.product).toBeUndefined()
    expect(await readFile(path.join(result.runDirectory, '1.stderr.log'), 'utf8')).toBe('real failure')
  })
  it('accepts the real runner ordinary unsigned codesign exit but rejects a timeout with the same exit code', async () => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, options) => {
      if (args.includes('/usr/bin/codesign')) throw new ProcessError('/usr/bin/env 执行失败', command, args, { code: 1, stdout: '', stderr: 'code object is not signed at all' })
      return original(command, args, options)
    })
    expect((await f.service().build()).status).toBe('succeeded')
    f.runner.mockImplementation(async (command, args, options) => {
      if (args.includes('/usr/bin/codesign')) throw new ProcessError('命令执行超时', command, args, { code: 1, stdout: '', stderr: 'code object is not signed at all' })
      return original(command, args, options)
    })
    expect((await f.service().build()).status).toBe('failed')
  })
  it('supports only the exact empty Xcode bookkeeping directories in staged inputs', async () => {
    const f = await fixture(async (_app, args) => {
      const project = args[args.indexOf('-project') + 1]!
      await mkdir(path.join(project, 'project.xcworkspace/xcshareddata/swiftpm/configuration'), { recursive: true })
    })
    const result = await f.service().build()
    expect(result.status).toBe('succeeded')
  })
  it('rejects any generated package metadata file in staged inputs after build', async () => {
    const f = await fixture(async (_app, args) => {
      const project = args[args.indexOf('-project') + 1]!
      const metadata = path.join(project, 'project.xcworkspace/xcshareddata/swiftpm/configuration')
      await mkdir(metadata, { recursive: true }); await writeFile(path.join(metadata, 'Package.resolved'), '{}')
    })
    expect(await f.service().build()).toMatchObject({ status: 'failed', stage: 'verify_inputs_after_build' })
  })
  it.each([
    ['wrong bundle id', async (app: string) => writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: 'com.wrong', CFBundleExecutable: 'Demo', DTPlatformName: 'iphoneos', CFBundleSupportedPlatforms: ['iPhoneOS'] }))],
    ['SDK substituted', async (app: string) => writeFile(path.join(app, 'Frameworks/SDK.framework/SDK'), 'substituted')],
    ['resource substituted', async (app: string) => writeFile(path.join(app, 'weights.bin'), 'substituted')],
    ['profile unexpectedly present', async (app: string) => writeFile(path.join(app, 'embedded.mobileprovision'), 'profile')],
  ])('rejects product mismatch: %s', async (_name, effect) => {
    const f = await fixture(effect)
    const result = await f.service().build()
    expect(result).toMatchObject({ status: 'failed', stage: 'inspect_product', installAuthorized: false })
    expect(result.product).toBeUndefined()
  })
  it('rejects simulation platform and signed observation instead of enabling installation', async () => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, options) => args.includes('vtool')
      ? { code: 0, stdout: 'platform IOSSIMULATOR', stderr: '' } : original(command, args, options))
    expect((await f.service().build()).status).toBe('failed')
    f.runner.mockImplementation(async (command, args, options) => args.includes('/usr/bin/codesign')
      ? { code: 0, stdout: '', stderr: 'Signature=adhoc' } : original(command, args, options))
    expect((await f.service().build()).status).toBe('failed')
  })
  it('does not run tools for an already cancelled request', async () => {
    const f = await fixture(), abort = new AbortController(); abort.abort()
    expect(await f.service().build(abort.signal)).toMatchObject({ status: 'failed', stage: 'capture_inputs' })
    expect(f.runner).not.toHaveBeenCalled()
  })

})
