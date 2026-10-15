import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFile, writeFile, symlink, access } from 'node:fs/promises'
import type { ProcessRunner } from '../process.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosDeviceClient } from './ios-device-client.js'
import { IosAfcDemoTransport, type IosDemoDeviceGate } from './ios-afc-demo-transport.js'
import type { IosDemoScope } from './ios-demo-protocol-adapter.js'

// Actual command mapping + host filesystem; fake CLI/device authority only.
// Neither xcrun nor a device Python library is invoked by these tests.
const scope: IosDemoScope = { deviceId: 'iphone-1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', attemptId: 'attempt-1', leaseId: 'lease-1', fencingToken: 1 }
const root = 'Documents/compat-platform/attempts/attempt-1'
const MAX_BYTES = 256 * 1024 * 1024
const signal = () => new AbortController().signal
const paths: string[] = []
afterEach(async () => { for (const path of paths.splice(0)) await expect(access(path)).rejects.toThrow() })
function fixture() {
  const remote = new Map<string, Buffer>()
  const calls: { command: string; args: string[]; signal?: AbortSignal }[] = []
  const runner: ProcessRunner = { run: vi.fn(async (command, args, options) => {
    calls.push({ command, args, signal: options?.signal })
    if (command === 'xcrun') return { code: 0, stdout: 'Launched', stderr: '' }
    const action = args[1]
    if (action === 'push-exclusive') {
      paths.push(args[4]); remote.set(args[5], await readFile(args[4]))
    }
    if (action === 'pull-bounded') {
      paths.push(args[5]); const data = remote.get(args[4])
      if (!data) return { code: 3, stdout: '', stderr: '' }
      await writeFile(args[5], data, { flag: 'wx' })
    }
    return { code: 0, stdout: '', stderr: '' }
  }) }
  const gate: IosDemoDeviceGate = {
    probe: vi.fn<IosDemoDeviceGate['probe']>(async request => ({ status: 'ready', deviceId: request.deviceId, applicationSha256: 'a'.repeat(64), protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, observedAt: '2026-10-11T10:00:00.000Z' })),
    runExclusive: vi.fn(async (_scope, _signal, operation) => operation()),
    stop: vi.fn(async () => ({ noActiveOperations: true })),
  }
  const afc = new IosAfcClient(runner, { afcPythonPath: 'fixture-python', afcToolPath: '/trusted/helper.py' }, 'fixture-udid', scope.bundleId)
  const device = new IosDeviceClient('fixture-udid', runner)
  const transport = new IosAfcDemoTransport({ deviceId: scope.deviceId, afc, device, gate })
  return { remote, calls, runner, gate, afc, device, transport }
}

describe('IosAfcDemoTransport (no-device integration)', () => {
  it('maps preparation, video/manifest uploads and payload launch to bound clients', async () => {
    const s = fixture(); const sig = signal()
    await s.transport.prepareAttempt(scope, root, sig)
    await s.transport.write(scope, root + '/inputs/video-1.mp4', Buffer.from('input'), sig)
    await s.transport.write(scope, root + '/test-manifest.json', Buffer.from('{}\n'), sig)
    await s.transport.launch(scope, { manifestPath: root + '/test-manifest.json', manifestSha256: 'b'.repeat(64) }, sig)
    expect(s.remote.get(root + '/inputs/video-1.mp4')?.toString()).toBe('input')
    const launch = s.calls.at(-1)!
    expect(launch.command).toBe('xcrun')
    const url = new URL(launch.args[launch.args.indexOf('--payload-url') + 1])
    expect(url.protocol).toBe('morpho-stabilizer:'); expect(url.hostname).toBe('run')
    expect(url.searchParams.get('manifest')).toBe('compat-platform/attempts/attempt-1/test-manifest.json')
    expect(url.searchParams.get('sha256')).toBe('b'.repeat(64))
    expect(launch.args).not.toContain('--terminate-existing')
    expect(launch.args.at(-1)).toBe(scope.bundleId)
    expect(s.calls.every(call => call.signal === sig)).toBe(true)
    expect(s.gate.runExclusive).toHaveBeenCalledTimes(4)
  })
  it('imports original bounded bytes, accepts only confirmed absence and cleans host staging', async () => {
    const s = fixture(); const file = root + '/results/video-1.json'
    s.remote.set(file, Buffer.from('original bytes'))
    expect(await s.transport.read(scope, file, 4096, signal())).toEqual(Buffer.from('original bytes'))
    expect(await s.transport.read(scope, file + '.complete', 4096, signal())).toBeNull()
    expect(s.calls[0].args.slice(-1)).toEqual(['4096'])
  })
  it('preserves observation failures rather than converting them to pending', async () => {
    const s = fixture(); s.runner.run = async () => ({ code: 4, stdout: '', stderr: 'permission denied' })
    await expect(s.transport.read(scope, root + '/results/video-1.json', 4096, signal())).rejects.toMatchObject({ code: 'IOS_AFC_PULL_FAILED' })
  })
  it('does not infer app identity from AFC or the bundle id', async () => {
    const s = fixture(); await s.transport.probe({ deviceId: scope.deviceId, bundleId: scope.bundleId }, signal())
    expect(s.gate.probe).toHaveBeenCalledTimes(1); expect(s.calls).toEqual([])
  })
  it.each([
    { ...scope, deviceId: 'another-device' }, { ...scope, bundleId: 'com.other.app' },
    { ...scope, attemptId: '../escape' }, { ...scope, leaseId: '' }, { ...scope, fencingToken: 0 },
  ])('rejects an invalid scope before remote I/O: %j', async bad => {
    const s = fixture()
    await expect(s.transport.prepareAttempt(bad, root, signal())).rejects.toThrow('DEMO_TRANSPORT_SCOPE_MISMATCH')
    expect(s.calls).toEqual([]); expect(s.gate.runExclusive).not.toHaveBeenCalled()
  })
  it.each([
    'Documents/compat-platform/attempts/attempt-2/inputs/video-1.mp4', root + '/../escape', root + '/inputs/../video-1.mp4',
    root + '/inputs/video-1.mp4\0', root + '/outputs/video-1.mp4', root + '/inputs//video-1.mp4',
  ])('rejects an out-of-scope write path %s', async path => {
    const s = fixture(); await expect(s.transport.write(scope, path, Buffer.from('x'), signal())).rejects.toThrow('DEMO_TRANSPORT_PATH_INVALID')
    expect(s.calls).toEqual([])
  })
  it.each(['Documents/old.mp4', root.replace('attempt-1', 'attempt-2') + '/inputs/video-1.mp4', root + '/inputs/video-1.mov', root + '/test-manifest.json.complete', root + '/results/../../outside.json'])('rejects unexpected read path %s', async path => {
    const s = fixture(); await expect(s.transport.read(scope, path, 4096, signal())).rejects.toThrow('DEMO_TRANSPORT_PATH_INVALID')
    expect(s.calls).toEqual([])
  })
  it.each([0, -1, 1.5, MAX_BYTES + 1])('rejects unsafe byte limit %s', async limit => {
    const s = fixture(); await expect(s.transport.read(scope, root + '/results/video-1.json', limit, signal())).rejects.toThrow('DEMO_TRANSPORT_BYTE_LIMIT')
    expect(s.calls).toEqual([])
  })
  it('rejects forged manifests and uppercase hash before launching', async () => {
    const s = fixture()
    for (const request of [{ manifestPath: root + '/inputs/video-1.mp4', manifestSha256: 'b'.repeat(64) }, { manifestPath: root + '/test-manifest.json', manifestSha256: 'B'.repeat(64) }]) {
      await expect(s.transport.launch(scope, request, signal())).rejects.toThrow('DEMO_TRANSPORT_LAUNCH_INVALID')
    }
    expect(s.calls).toEqual([])
  })
  it('requires trusted idle proof for the exact lease before cleaning its attempt', async () => {
    const s = fixture()
    await expect(s.transport.cleanupAttempt(scope, root, signal())).rejects.toThrow('DEMO_TRANSPORT_IDLE_UNPROVEN')
    expect(s.calls).toEqual([])
    await s.transport.stop(scope, signal())
    await expect(s.transport.cleanupAttempt({ ...scope, fencingToken: 2 }, root, signal())).rejects.toThrow('DEMO_TRANSPORT_IDLE_UNPROVEN')
    await s.transport.cleanupAttempt(scope, root, signal())
    expect(s.calls).toHaveLength(1); expect(s.calls[0].args[1]).toBe('cleanup-attempt')
    expect(s.gate.runExclusive).toHaveBeenLastCalledWith(scope, expect.any(AbortSignal), expect.any(Function), 'cleanup')
  })
  it('false stop and new launch invalidate previous idle evidence', async () => {
    const s = fixture()
    await s.transport.stop(scope, signal())
    await s.transport.launch(scope, { manifestPath: root + '/test-manifest.json', manifestSha256: 'a'.repeat(64) }, signal())
    await expect(s.transport.cleanupAttempt(scope, root, signal())).rejects.toThrow('DEMO_TRANSPORT_IDLE_UNPROVEN')
    s.gate.stop = async () => ({ noActiveOperations: false })
    expect(await s.transport.stop(scope, signal())).toEqual({ noActiveOperations: false })
    await expect(s.transport.cleanupAttempt(scope, root, signal())).rejects.toThrow('DEMO_TRANSPORT_IDLE_UNPROVEN')
  })
  it('retains local busy guard until ignored-abort reads truly settle', async () => {
    const s = fixture(); const controller = new AbortController()
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve }), gate = new Promise<void>(resolve => { release = resolve })
    const original = s.afc.pullBounded.bind(s.afc)
    s.afc.pullBounded = async (...args) => { enter(); await gate; return original(...args) }
    const reading = s.transport.read(scope, root + '/results/video-1.json', 4096, controller.signal).catch(error => error)
    await entered; controller.abort()
    await expect(s.transport.stop(scope, signal())).rejects.toThrow('DEMO_TRANSPORT_BUSY')
    expect(s.gate.stop).not.toHaveBeenCalled()
    release(); expect((await reading).message).toBe('DEMO_TRANSPORT_ABORTED')
    await expect(s.transport.stop(scope, signal())).resolves.toEqual({ noActiveOperations: true })
  })
  it('rejects oversize and symlink local snapshots from an untrusted test helper', async () => {
    for (const mode of ['large', 'link']) {
      const s = fixture()
      s.afc.pullBounded = async (_remote, local) => {
        paths.push(local)
        if (mode === 'large') await writeFile(local, Buffer.alloc(4097))
        else await symlink('/etc/hosts', local)
        return true
      }
      await expect(s.transport.read(scope, root + '/results/video-1.json', 4096, signal())).rejects.toThrow()
    }
  })
  it('freezes input bytes before awaiting the trusted gate', async () => {
    const s = fixture(); const input = Buffer.from('input')
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve }), wait = new Promise<void>(resolve => { release = resolve })
    s.gate.runExclusive = async (_scope, _signal, operation) => { enter(); await wait; return operation() }
    const writing = s.transport.write(scope, root + '/inputs/video-1.mp4', input, signal())
    await entered; input.fill(0); release(); await writing
    expect(s.remote.get(root + '/inputs/video-1.mp4')?.toString()).toBe('input')
  })
  it('trusted fencing rejection prevents all remote commands', async () => {
    const s = fixture(); s.gate.runExclusive = async () => { throw new Error('FENCING_MISMATCH') }
    await expect(s.transport.prepareAttempt(scope, root, signal())).rejects.toThrow('FENCING_MISMATCH')
    expect(s.calls).toEqual([])
  })
})

it.each(['inputs/video-1.mp4', 'test-manifest.json'])('reads back only current-attempt %s through bounded AFC', async suffix => {
  const s = fixture(); const path = root + '/' + suffix; const bytes = Buffer.from('verified transfer')
  await s.transport.write(scope, path, bytes, signal())
  expect(await s.transport.read(scope, path, bytes.length, signal())).toEqual(bytes)
  expect(s.calls.at(-1)!.args.slice(1)).toEqual(['pull-bounded', 'fixture-udid', scope.bundleId, path, expect.any(String), String(bytes.length)])
})
