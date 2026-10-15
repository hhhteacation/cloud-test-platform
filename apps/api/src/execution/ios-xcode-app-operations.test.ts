import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { createIosExecutionManifest, type FrozenIosManifest, type IosManifestSpec } from './ios-result-contract.js'
import { IosDeviceClient } from './ios-device-client.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosAfcDemoTransport } from './ios-afc-demo-transport.js'
import type { ProcessRunner } from '../process.js'
import type { VerifiedIosInstallProduct } from '../ios/signed-product-verifier.js'
import { IosXcodeAppOperations, type IosXcodeAppOperationsOptions } from './ios-xcode-app-operations.js'

const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const now = '2026-10-13T00:00:00.000Z'
const udid = '00008150-000404A80E62401C'
const bundleId = 'com.morphoinc.VideoStabilizerDemoAPO'
const claim: IosExecutionLeaseClaim = {
  leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'phone-1', bundleId,
  targetKey: hash(udid), ownerId: 'runner-1', fencingToken: 1, specificationSha256: hash('spec'),
  productSha256: hash('app'), leaseDeadlineAt: '2026-10-13T00:02:00.000Z',
}
const execution: DeviceRunExecution = {
  taskId: claim.taskId, runId: claim.runId, deviceId: claim.deviceId, deviceSerial: udid, deviceName: 'test phone', platform: 'ios',
  apkPath: '/accepted/Demo.app', apkPackageName: bundleId, taskStatus: 'queued', runStatus: 'queued', timeoutSeconds: 600,
  videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', videoRunResultId: 'result-1', sequence: 0, displayName: 'input', videoPath: '/input.mp4', videoOriginalName: 'input.mp4', runStatus: 'queued' }],
  videoPath: '/input.mp4', videoOriginalName: 'input.mp4',
}
function specification(): IosManifestSpec {
  return {
    taskId: claim.taskId, deviceRunId: claim.runId, deviceId: claim.deviceId, attemptId: 'attempt-1', leaseId: claim.leaseId, fencingToken: 1,
    createdAt: now, deadlineAt: '2026-10-13T00:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: claim.productSha256, version: '1', bundleId, preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'controlled-demo', version: '1' },
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 5, sequence: 1 }],
  }
}
function fixture(overrides: Partial<IosXcodeAppOperationsOptions> = {}) {
  const calls: string[] = [], remote = new Map<string, Buffer>()
  remote.set('Documents/existing.mp4', Buffer.from('do not touch'))
  const product: VerifiedIosInstallProduct = { appPath: '/private/install/Demo.app', acceptedAppPath: execution.apkPath, bundleId, productSha256: claim.productSha256, applicationArtifactId: 'app-1', version: '1', bundleVersion: '1' }
  const authority = {
    assertActive: vi.fn(),
    runExclusive: vi.fn(async <T>(_claim: IosExecutionLeaseClaim, _signal: AbortSignal, action: () => Promise<T>) => action()),
    withVerifiedProduct: vi.fn(async <T>(_claim: IosExecutionLeaseClaim, _execution: DeviceRunExecution, _signal: AbortSignal, install: (verified: Readonly<VerifiedIosInstallProduct>) => Promise<T>) => install(product)),
  }
  const device = { installApp: vi.fn(async () => { calls.push('install'); return { rawOutput: 'installed' } }) }
  const transport: IosXcodeAppOperationsOptions['transport'] = {
    prepareAttempt: vi.fn(async (_scope, path) => { calls.push('prepare:' + path) }),
    write: vi.fn(async (_scope, path, bytes) => { calls.push('write:' + path); remote.set(path, Buffer.from(bytes)) }),
    read: vi.fn(async (_scope, path) => { calls.push('read:' + path); return remote.get(path) ?? null }),
    launch: vi.fn(async (_scope, request) => { calls.push('launch:' + request.manifestPath) }),
  }
  const artifacts = { read: vi.fn(async () => Buffer.from('input')) }
  const options: IosXcodeAppOperationsOptions = { claim: structuredClone(claim), execution: structuredClone(execution), manifest: createIosExecutionManifest(specification()), device, transport, authority, artifacts, now: () => now, ...overrides }
  const operations = new IosXcodeAppOperations(options)
  return { operations, options, authority, product, device, transport, artifacts, calls, remote }
}
const signal = () => new AbortController().signal

describe('formal Xcode app operations', () => {
  it('installs the reviewed .app, transfers and reads back all bytes, then launches the exact manifest', async () => {
    const f = fixture(), s = signal()
    await f.operations.install(s)
    await f.operations.transferVideos(s)
    expect(f.transport.launch).not.toHaveBeenCalled()
    await f.operations.launch(s)
    expect(f.device.installApp).toHaveBeenCalledWith(f.product.appPath, { signal: s })
    expect(f.authority.runExclusive).toHaveBeenCalledWith(claim, s, expect.any(Function))
    const root = 'Documents/compat-platform/attempts/attempt-1'
    expect(f.calls).toEqual(['install', 'prepare:' + root, 'write:' + root + '/inputs/video-1.mp4', 'write:' + root + '/test-manifest.json',
      'read:' + root + '/inputs/video-1.mp4', 'read:' + root + '/test-manifest.json', 'launch:' + root + '/test-manifest.json'])
    expect(f.remote.get(root + '/inputs/video-1.mp4')).toEqual(Buffer.from('input'))
    expect(f.remote.get('Documents/existing.mp4')).toEqual(Buffer.from('do not touch'))
    expect(f.transport.launch).toHaveBeenCalledWith(expect.objectContaining({ leaseId: claim.leaseId, fencingToken: claim.fencingToken }),
      { manifestPath: root + '/test-manifest.json', manifestSha256: f.options.manifest.sha256 }, s)
  })

  it('maps formal stages to the actual devicectl and AFC helper clients without launching a real phone', async () => {
    const commands: { command: string; args: string[]; signal?: AbortSignal }[] = []
    const remote = new Map<string, Buffer>()
    const runner: ProcessRunner = { run: async (command, args, options) => {
      commands.push({ command, args, signal: options?.signal })
      if (command === 'xcrun') return { code: 0, stdout: 'operation complete (pid: 1234)', stderr: '' }
      expect(command).toBe('/trusted/python')
      expect(args.slice(0, 4)).toEqual(['/trusted/ios-afc.py', expect.any(String), udid, bundleId])
      if (args[1] === 'push-exclusive') remote.set(args[5], await readFile(args[4]))
      if (args[1] === 'pull-bounded') {
        const bytes = remote.get(args[4])
        if (!bytes) return { code: 3, stdout: '', stderr: 'confirmed missing' }
        await writeFile(args[5], bytes)
      }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const device = new IosDeviceClient(udid, runner)
    const transport = new IosAfcDemoTransport({ deviceId: claim.deviceId, device,
      afc: new IosAfcClient(runner, { afcPythonPath: '/trusted/python', afcToolPath: '/trusted/ios-afc.py' }, udid, bundleId),
      gate: {
        probe: async () => { throw new Error('not used in stage test') },
        runExclusive: async (scope, _signal, action) => {
          expect(scope).toMatchObject({ deviceId: claim.deviceId, bundleId, leaseId: claim.leaseId, fencingToken: claim.fencingToken })
          return action()
        },
        stop: async () => { throw new Error('not used in stage test') },
      },
    })
    const f = fixture({ device, transport }), s = signal()
    await f.operations.install(s)
    await f.operations.transferVideos(s)
    await f.operations.launch(s)
    expect(commands[0].args).toEqual(['devicectl', 'device', 'install', 'app', '--device', udid, f.product.appPath])
    expect(commands.filter(call => call.command === '/trusted/python').map(call => call.args[1]))
      .toEqual(['prepare-attempt', 'push-exclusive', 'push-exclusive', 'pull-bounded', 'pull-bounded'])
    const launched = commands.at(-1)!
    expect(launched.command).toBe('xcrun')
    expect(launched.args.at(-1)).toBe(bundleId)
    const url = new URL(launched.args[launched.args.indexOf('--payload-url') + 1])
    expect(url.protocol).toBe('morpho-stabilizer:')
    expect(url.searchParams.get('manifest')).toBe('compat-platform/attempts/attempt-1/test-manifest.json')
    expect(url.searchParams.get('sha256')).toBe(f.options.manifest.sha256)
    expect(commands.every(call => call.signal === s)).toBe(true)
  })

  it('rejects a changed signed product before invoking devicectl', async () => {
    const f = fixture()
    f.product.productSha256 = hash('changed')
    await expect(f.operations.install(signal())).rejects.toThrow('IOS_XCODE_SIGNED_PRODUCT_MISMATCH')
    expect(f.device.installApp).not.toHaveBeenCalled()
  })

  it('verifies every local input before making any AFC mutation', async () => {
    const spec = specification()
    spec.videos.push({ ...spec.videos[0], taskVideoId: 'video-2', artifactId: 'input-2', sequence: 2 })
    const e = structuredClone(execution)
    e.videos.push({ ...e.videos[0], taskVideoId: 'video-2', artifactId: 'input-2', sequence: 1 })
    const f = fixture({ execution: e, manifest: createIosExecutionManifest(spec) })
    await f.operations.install(signal())
    f.artifacts.read.mockResolvedValueOnce(Buffer.from('input')).mockResolvedValueOnce(Buffer.from('wrong'))
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('IOS_XCODE_INPUT_IDENTITY_MISMATCH')
    expect(f.transport.prepareAttempt).not.toHaveBeenCalled()
    expect(f.transport.write).not.toHaveBeenCalled()
    await expect(f.operations.launch(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
  })

  it.each(['input', 'manifest', 'missing'])('does not launch after %s readback verification fails', async kind => {
    const f = fixture()
    await f.operations.install(signal())
    f.transport.read = async (_scope, path) => kind === 'missing' ? null
      : (kind === 'input' ? path.endsWith('.mp4') : path.endsWith('.json')) ? Buffer.from('corrupt') : f.remote.get(path) ?? null
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('IOS_XCODE_TRANSFER_IDENTITY_MISMATCH')
    await expect(f.operations.launch(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
    expect(f.transport.launch).not.toHaveBeenCalled()
  })

  it('stops the chain when the durable fence is lost during transfer', async () => {
    const f = fixture()
    await f.operations.install(signal())
    f.transport.write = async () => { f.authority.assertActive.mockImplementation(() => { throw new Error('lost fence') }) }
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('lost fence')
    expect(f.transport.read).not.toHaveBeenCalled()
    expect(f.transport.launch).not.toHaveBeenCalled()
  })

  it('passes abort to installation and does not advance after an unsettled operation returns late', async () => {
    const f = fixture(), controller = new AbortController()
    f.device.installApp.mockImplementation(async () => { controller.abort(); return { rawOutput: 'late success' } })
    await expect(f.operations.install(controller.signal)).rejects.toThrow('IOS_XCODE_EXECUTION_ABORTED')
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
    expect(f.transport.prepareAttempt).not.toHaveBeenCalled()
  })

  it('does not use the stale original claim deadline after a valid durable renewal', async () => {
    const f = fixture({ now: () => '2026-10-13T00:03:00.000Z' })
    await f.operations.install(signal())
    expect(f.authority.assertActive).toHaveBeenCalled()
  })

  it('rejects the execution deadline even if the lease authority still allows access', async () => {
    const f = fixture({ now: () => '2026-10-13T00:10:00.000Z' })
    await expect(f.operations.install(signal())).rejects.toThrow('IOS_XCODE_EXECUTION_DEADLINE_EXCEEDED')
    expect(f.device.installApp).not.toHaveBeenCalled()
  })

  it('enforces total input size before AFC creation', async () => {
    const f = fixture({ maxInputBytes: 4 })
    await f.operations.install(signal())
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('IOS_XCODE_INPUT_TOO_LARGE')
    expect(f.artifacts.read).not.toHaveBeenCalled()
    expect(f.transport.prepareAttempt).not.toHaveBeenCalled()
  })

  it('prevents stage replay or concurrent admission in a single instance', async () => {
    const f = fixture()
    const installing = f.operations.install(signal())
    await expect(f.operations.install(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
    await installing
    await expect(f.operations.launch(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
    await f.operations.transferVideos(signal())
    await expect(f.operations.transferVideos(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
    await f.operations.launch(signal())
    await expect(f.operations.launch(signal())).rejects.toThrow('IOS_XCODE_APP_STAGE_INVALID')
  })

  it.each(['device', 'fence', 'product', 'video', 'path', 'protocol', 'manifest'])('rejects %s snapshot mismatches before any phone operation', kind => {
    const spec = specification(), e = structuredClone(execution), c = { ...claim }
    let frozen: FrozenIosManifest
    if (kind === 'device') e.deviceSerial = '00008150-000404A80E62401D'
    if (kind === 'fence') c.fencingToken = 2
    if (kind === 'product') c.productSha256 = hash('other product')
    if (kind === 'video') e.videos[0].artifactId = 'other-input'
    if (kind === 'path') e.apkPath = '/accepted/app.ipa'
    if (kind === 'protocol') spec.environment.protocol.version = '2'
    frozen = createIosExecutionManifest(spec)
    if (kind === 'manifest') frozen = { ...frozen, sha256: hash('forged') }
    expect(() => fixture({ claim: c, execution: e, manifest: frozen })).toThrow(/IOS_XCODE_/)
  })
})
