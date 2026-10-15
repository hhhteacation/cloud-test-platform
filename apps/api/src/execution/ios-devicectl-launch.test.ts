import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IosDemoRunClaim } from '../database/stores/ios-demo-sdk-run-store.js'
import type { ProcessRunner } from '../process.js'
import type { IosDemoProcessObservation } from './ios-demo-process-control.js'
import { IosDevicectlLauncher, parseIosDevicectlLaunchResult } from './ios-devicectl-launch.js'

// SYNTHETIC launch dialect, not a captured PID/launch receipt from the iPhone.
// Production enablement still requires real successful JSON and identity review.
const target = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A',
  bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const appUrl = 'file:///private/var/containers/Bundle/Application/CE5D0F09-7867-4AC6-9549-14BBECB80CFD/VideoStabilizerDemo.app/'
const now = '2026-10-15T06:00:00.000Z'
const claim: IosDemoRunClaim = { application: target, targetKey: createHash('sha256').update(target.udid.toUpperCase()).digest('hex'),
  leaseId: 'c7c0d107-453b-4c91-a923-d96447964f84', importId: 'bf5985fa-931a-42f8-912e-1483802de88f',
  deviceId: 'iphone17pro', ownerId: 'test-host', fencingToken: 1,
  input: { remotePath: 'Documents/compat-upload-bf5985fa-931a-42f8-912e-1483802de88f.mp4', byteLength: 128, sha256: 'a'.repeat(64) } }
const before: IosDemoProcessObservation = { target, observedAt: now, installationUrl: appUrl, processIds: [], demoProcessAbsent: true }
function document(args: readonly string[] = ['test-only']) {
  return { info: { jsonVersion: 3, outcome: 'success', commandType: 'devicectl.device.process.launch', arguments: args },
    result: { deviceIdentifier: target.deviceIdentifier, process: { executable: appUrl + target.executableName, processIdentifier: 900 } } }
}
const parse = (value: unknown) => parseIosDevicectlLaunchResult(value, { target, installationUrl: appUrl, arguments: ['test-only'] })
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))) })
async function fixture(writer?: (path: string, args: string[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'ios-launch-test-'))
  // tmpdir may be a symlink on macOS. The production root must be canonical.
  const { realpath } = await import('node:fs/promises')
  const stagingRoot = await realpath(root)
  roots.push(stagingRoot)
  const assertAuthorized = vi.fn()
  const runner: ProcessRunner = { run: vi.fn(async (_command, args) => {
    const file = args[args.indexOf('--json-output') + 1]
    if (writer) await writer(file, args)
    else await writeFile(file, JSON.stringify(document(args)))
    return { code: 0, stdout: 'Application launched (pid: 7777). This is ignored.', stderr: '' }
  }) }
  const launcher = new IosDevicectlLauncher({ target, stagingRoot, runner, assertAuthorized, now: () => now })
  return { root: stagingRoot, assertAuthorized, runner, launcher }
}
const signal = () => new AbortController().signal

describe('strict devicectl launch JSON parser (synthetic fixtures)', () => {
  it('accepts only the expected device and exact observed executable', () => expect(parse(document())).toBe(900))
  it.each([null, [], 900, {}, { info: {}, result: {} }])('rejects malformed envelope %j', value => expect(() => parse(value)).toThrow('LAUNCH_RESULT_INVALID'))
  it.each([
    ['version', (d: ReturnType<typeof document>) => { d.info.jsonVersion = 2 }],
    ['failed', (d: ReturnType<typeof document>) => { d.info.outcome = 'failed' }],
    ['other command', (d: ReturnType<typeof document>) => { d.info.commandType = 'devicectl.device.info.processes' }],
    ['other args', (d: ReturnType<typeof document>) => { d.info.arguments = ['launch-another-app'] }],
    ['other device', (d: ReturnType<typeof document>) => { d.result.deviceIdentifier = 'another-device' }],
    ['other install', (d: ReturnType<typeof document>) => { d.result.process.executable = 'file:///other/VideoStabilizerDemo.app/VideoStabilizerDemo' }],
    ['other executable', (d: ReturnType<typeof document>) => { d.result.process.executable = appUrl + 'AnotherDemo' }],
  ])('rejects %s', (_name, change) => { const d = document(); change(d); expect(() => parse(d)).toThrow('LAUNCH_RESULT_INVALID') })
  it.each([0, -1, 1.5, 0x80000000, Number.MAX_SAFE_INTEGER, NaN, Infinity, '900', null, true, undefined])('rejects PID %j', pid => {
    const d = document()
    expect(() => parse({ ...d, result: { ...d.result, process: { ...d.result.process, processIdentifier: pid } } })).toThrow('LAUNCH_RESULT_INVALID')
  })
  it('never searches nested/stdout PID-like values or accepts an error envelope', () => {
    expect(() => parse({ ...document(), result: { deviceIdentifier: target.deviceIdentifier, pid: 900 } })).toThrow('LAUNCH_RESULT_INVALID')
    expect(() => parse({ ...document(), error: {} })).toThrow('LAUNCH_RESULT_INVALID')
  })
})

describe('single-attempt devicectl launcher, no real devices', () => {
  it('uses JSON only, private retained receipt, explicit empty environment, and no console/kill/retry', async () => {
    const f = await fixture(), receipt = await f.launcher.launchOnce(claim, before, signal())
    expect(receipt.processId).toBe(900)
    const bytes = await readFile(receipt.resultPath)
    expect(receipt.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect((await stat(receipt.resultPath)).mode & 0o777).toBe(0o600)
    expect((await stat(join(receipt.resultPath, '..'))).mode & 0o777).toBe(0o700)
    const [command, args, options] = vi.mocked(f.runner.run).mock.calls[0]
    expect(command).toBe('xcrun')
    expect(args.slice(0, 6)).toEqual(['devicectl', 'device', 'process', 'launch', '--device', target.udid])
    expect(args.slice(-3)).toEqual(['--environment-variables', '{}', target.bundleId])
    expect(args).not.toContain('--terminate-existing'); expect(args).not.toContain('--console')
    expect(options).toMatchObject({ timeoutMs: 25_000, maxOutputBytes: 128 * 1024 })
    expect(f.assertAuthorized).toHaveBeenCalledTimes(2)
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LAUNCH_ALREADY_ATTEMPTED')
    expect(f.runner.run).toHaveBeenCalledTimes(1)
  })
  it('rejects missing JSON even if stdout claims a successful PID, and cannot retry', async () => {
    const f = await fixture(async () => {})
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LAUNCH_RESULT_INVALID')
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LAUNCH_ALREADY_ATTEMPTED')
    expect(f.runner.run).toHaveBeenCalledTimes(1)
  })
  it.each(['timeout', 'nonzero', 'truncated', 'aborted'])('keeps %s outcome unknown and consumes launch', async kind => {
    const f = await fixture(), controller = new AbortController()
    vi.mocked(f.runner.run).mockImplementationOnce(async () => {
      if (kind === 'timeout') throw new Error('timeout')
      if (kind === 'aborted') controller.abort()
      return { code: kind === 'nonzero' ? 1 : 0, stdout: 'pid: 900', stderr: '', stdoutTruncated: kind === 'truncated' }
    })
    await expect(f.launcher.launchOnce(claim, before, controller.signal)).rejects.toThrow('LAUNCH_OUTCOME_UNKNOWN')
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LAUNCH_ALREADY_ATTEMPTED')
    expect(f.runner.run).toHaveBeenCalledTimes(1)
  })
  it.each(['symlink', 'hardlink', 'directory', 'oversize', 'invalid-json', 'invalid-utf8'])('rejects %s JSON receipt', async kind => {
    const f = await fixture(async (file, args) => {
      if (kind === 'directory') return mkdir(file)
      if (kind === 'oversize') return writeFile(file, Buffer.alloc(1024 * 1024 + 1))
      if (kind === 'invalid-json') return writeFile(file, 'not json')
      if (kind === 'invalid-utf8') return writeFile(file, Buffer.from([0xff, 0xfe]))
      const other = join(file, '..', 'other.json')
      await writeFile(other, JSON.stringify(document(args)))
      if (kind === 'symlink') await symlink(other, file)
      else await link(other, file)
    })
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LAUNCH_RESULT_INVALID')
  })
  it.each([
    { ...before, processIds: [900], demoProcessAbsent: false },
    { ...before, observedAt: '2026-10-15T05:59:54.999Z' },
    { ...before, observedAt: '2026-10-15T06:00:00.001Z' },
    { ...before, observedAt: 'not-a-date' },
    { ...before, processIds: [900] },
  ])('blocks launch on running/stale/inconsistent preflight %j', async observation => {
    const f = await fixture()
    await expect(f.launcher.launchOnce(claim, observation, signal())).rejects.toThrow('PRELAUNCH_CHANGED')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('blocks changed identity, unheld authority, and pre-aborted requests without invoking tools', async () => {
    const f = await fixture()
    await expect(f.launcher.launchOnce({ ...claim, application: { ...target, bundleVersion: '2' } }, before, signal())).rejects.toThrow('BINDING_MISMATCH')
    f.assertAuthorized.mockImplementation(() => { throw new Error('FENCE_NOT_HELD') })
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('FENCE_NOT_HELD')
    await expect(f.launcher.launchOnce(claim, before, AbortSignal.abort())).rejects.toThrow('RUN_ABORTED')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('rechecks durable authority immediately before command after async staging', async () => {
    const f = await fixture()
    f.assertAuthorized.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('LEASE_CHANGED') })
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('LEASE_CHANGED')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('rejects group-readable staging and a symlink root', async () => {
    const f = await fixture(); await chmod(f.root, 0o750)
    await expect(f.launcher.launchOnce(claim, before, signal())).rejects.toThrow('STAGING_UNSAFE')
    const rootLink = f.root + '-link'; roots.push(rootLink); await symlink(f.root, rootLink)
    const launcher = new IosDevicectlLauncher({ target, stagingRoot: rootLink, runner: f.runner, assertAuthorized: vi.fn(), now: () => now })
    await expect(launcher.launchOnce(claim, before, signal())).rejects.toThrow('STAGING_UNSAFE')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('concurrent same-run calls cannot spawn twice', async () => {
    const f = await fixture(), results = await Promise.allSettled([
      f.launcher.launchOnce(claim, before, signal()), f.launcher.launchOnce(claim, before, signal()),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(f.runner.run).toHaveBeenCalledTimes(1)
  })
})
