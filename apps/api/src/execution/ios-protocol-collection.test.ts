import { afterEach, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { IosDemoProtocolAdapter, type IosDemoTransport } from './ios-demo-protocol-adapter.js'
import { IosExecutionLedger, initializeIosExecutionLedger, type IosQueuedRun, type IosAttemptSnapshot } from './ios-execution-ledger.js'
import { IosResultFiles } from './ios-result-files.js'
import { IosProtocolWorker } from './ios-protocol-worker.js'
import { IosAfcDemoTransport } from './ios-afc-demo-transport.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosDeviceClient } from './ios-device-client.js'
import type { ProcessRunner } from '../process.js'

// Protocol orchestration only: fake transport, fake media/plan checks, isolated ledger/files.
const roots: string[] = []
const dbs: DatabaseSync[] = []
afterEach(async () => {
  dbs.splice(0).forEach(db => db.close())
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const initial = '2026-10-11T10:00:00.000Z'
async function fixture(options: { videos?: number; leaseMs?: number; timeoutMs?: number; commandTransport?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ios-collection-')); roots.push(root)
  const db = new DatabaseSync(':memory:'); dbs.push(db); initializeIosExecutionLedger(db)
  let now = initial
  const ledger = new IosExecutionLedger(db, { now: () => now, protocolSupported: true })
  const spec: IosQueuedRun = {
    taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone-1', deadlineAt: '2026-10-11T10:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'controlled-demo', version: '1' },
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: Array.from({ length: options.videos ?? 1 }, (_, i) => ({ taskVideoId: `video-${i + 1}`, artifactId: `input-${i + 1}`, inputSha256: hash('input'), sizeBytes: 5, sequence: i + 1 })),
  }
  ledger.queue(spec)
  const files = await IosResultFiles.open(root, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const remote = new Map<string, Buffer>(); const calls: string[] = []
  let transport: IosDemoTransport = {
    probe: async () => ({ status: 'ready', deviceId: spec.deviceId, applicationSha256: spec.environment.application.sha256, protocol: spec.environment.protocol, observedAt: now }),
    prepareAttempt: async () => { calls.push('prepare') },
    write: async (_scope, path, bytes) => { calls.push('write'); remote.set(path, Buffer.from(bytes)) },
    launch: async () => { calls.push('launch') },
    read: async (_scope, path) => { calls.push('read'); return remote.get(path) ?? null },
    stop: async () => { calls.push('stop'); return { noActiveOperations: true } },
    cleanupAttempt: async () => { calls.push('cleanup') },
  }
  if (options.commandTransport) {
    const authority = transport
    // Real command construction + host staging, but never execute a CLI/phone call.
    const runner: ProcessRunner = { run: async (command, args, processOptions) => {
      if (!processOptions?.signal) throw new Error('MISSING_CLI_ABORT_SIGNAL')
      if (command === 'xcrun') { calls.push('cli-launch'); return { code: 0, stdout: 'Launched', stderr: '' } }
      const action = args[1]; calls.push('cli-' + action)
      if (action === 'push-exclusive') remote.set(args[5], await readFile(args[4]))
      if (action === 'pull-bounded') {
        const bytes = remote.get(args[4])
        if (!bytes) return { code: 3, stdout: '', stderr: '' }
        await writeFile(args[5], bytes, { flag: 'wx' })
      }
      return { code: 0, stdout: '', stderr: '' }
    } }
    transport = new IosAfcDemoTransport({ deviceId: spec.deviceId,
      afc: new IosAfcClient(runner, { afcPythonPath: 'fixture-python', afcToolPath: '/trusted/helper.py' }, 'fixture-udid', spec.environment.application.bundleId),
      device: new IosDeviceClient('fixture-udid', runner),
      gate: { probe: authority.probe, runExclusive: async (_scope, _signal, operation) => operation(), stop: authority.stop },
    })
  }
  const adapter = new IosDemoProtocolAdapter({ ledger, files, transport, artifacts: { read: async () => Buffer.from('input') }, runnerNodeId: 'node-1', now: () => now })
  const worker = new IosProtocolWorker({ ledger, files, adapter, runnerNodeId: 'node-1', leaseDurationMs: options.leaseMs ?? 60_000, operationTimeoutMs: options.timeoutMs ?? 5_000 })
  return { ledger, files, transport, adapter, worker, remote, calls, setNow: (value: string) => { now = value } }
}
function publish(s: Awaited<ReturnType<typeof fixture>>, attempt: IosAttemptSnapshot, index = 0, failed = false) {
  const m = attempt.manifest.manifest, v = m.videos[index], output = Buffer.from('fake-media')
  const result = Buffer.from(JSON.stringify({ schemaVersion: 'ios-video-result@1', taskId: m.taskId, deviceRunId: m.deviceRunId, attemptId: m.attemptId,
    deviceId: m.deviceId, leaseId: m.leaseId, fencingToken: m.fencingToken, environment: m.environment, manifestSha256: attempt.manifest.sha256,
    taskVideoId: v.taskVideoId, inputSha256: v.inputSha256, startedAt: initial, completedAt: initial,
    sdkResult: { status: failed ? 'failed' : 'passed', errorCode: failed ? 'SDK_FAILURE' : null }, output: failed ? null : { path: v.outputPath, sizeBytes: output.length, sha256: hash(output) } }))
  const marker = Buffer.from(JSON.stringify({ schemaVersion: 'ios-result-complete@1', attemptId: m.attemptId, taskVideoId: v.taskVideoId,
    manifestSha256: attempt.manifest.sha256, resultPath: v.resultPath, resultSha256: hash(result) }))
  s.remote.set('Documents/compat-platform/' + v.resultPath, result)
  s.remote.set('Documents/compat-platform/' + v.resultPath + '.complete', marker)
  if (!failed) s.remote.set('Documents/compat-platform/' + v.outputPath, output)
}
const signal = () => new AbortController().signal

it('connects remote import to worker acceptance without a manual adapter call', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1')
  expect(await s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).toEqual({ status: 'pending' })
  publish(s, a)
  expect(await s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cleanup('run-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('retains reservation and blocks stop/retry while an uncooperative remote read is unsettled', async () => {
  const s = await fixture({ timeoutMs: 20 }); const a = await s.worker.start('run-1')
  let entered!: () => void, release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  s.transport.read = async () => { entered(); await gate; return null }
  const collecting = s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal()).catch(error => error)
  await enteredPromise
  const cancelled = await s.worker.cancelTask('task-1')
  expect(cancelled).toEqual([{ runId: 'run-1', status: 'reserved', code: 'ADAPTER_TIMEOUT' }])
  expect(s.ledger.readRun('run-1')?.conclusion).toBe('cancelled')
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  expect(s.calls).not.toContain('stop')
  await expect(s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).rejects.toThrow('COLLECTION_BUSY')
  expect((await collecting).message).toBe('ADAPTER_TIMEOUT')
  release(); await gate; await new Promise(resolve => setImmediate(resolve))
  await s.worker.cleanup('run-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
  expect(s.calls.filter(call => call === 'stop')).toHaveLength(1)
})

it('uses the same remote import path for explicit SDK failure without requiring output media', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1'); publish(s, a, 0, true)
  expect(await s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).toMatchObject({ decision: 'accepted', outcome: 'failed', errorCode: 'SDK_FAILURE' })
  expect(s.ledger.readRun('run-1')?.conclusion).toBe('failed')
})

it('polls ordered videos, skips persisted accepted results and leaves release to trusted cleanup', async () => {
  const s = await fixture({ videos: 2 }); const a = await s.worker.start('run-1'); publish(s, a)
  await s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())
  const firstPath = 'Documents/compat-platform/' + a.manifest.manifest.videos[0].resultPath + '.complete'
  const read = s.transport.read; let reads = 0
  s.transport.read = async (scope, path, max, sig) => {
    expect(path).not.toBe(firstPath)
    if (++reads === 2) publish(s, a, 1)
    return read(scope, path, max, sig)
  }
  expect(await s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 5_000 })).toMatchObject({ status: 'finished', conclusion: 'passed' })
  expect(s.ledger.readResults(a.attemptId)).toHaveLength(2)
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cleanup('run-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('stops polling on budget exhaustion without converting pending output into success or idle', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1')
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 10, budgetMs: 25 })).rejects.toThrow('COLLECTION_BUDGET_EXHAUSTED')
  expect(s.ledger.readResults(a.attemptId)).toEqual([])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  expect(s.calls).not.toContain('stop')
  expect(s.ledger.readRun('run-1')?.lifecycle).toBe('running')
})

it('renews leases during a slow remote read instead of only between polls', async () => {
  const s = await fixture({ leaseMs: 60, timeoutMs: 5_000 }); const a = await s.worker.start('run-1')
  publish(s, a)
  const original = s.transport.read
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  let first = true
  s.transport.read = async (...args) => {
    if (first) { first = false; s.setNow('2026-10-11T10:00:00.030Z'); entered(); await gate }
    return original(...args)
  }
  const polling = s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 5_000 })
  await started
  await new Promise(resolve => setTimeout(resolve, 45))
  expect(s.ledger.readLease('iphone-1')?.expiresAt).toBe('2026-10-11T10:00:00.090Z')
  release(); expect(await polling).toMatchObject({ conclusion: 'passed' })
})

it('caller abort stops polling but does not cancel the task or release the device', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1'); const controller = new AbortController()
  const read = s.transport.read
  s.transport.read = async (...args) => { const bytes = await read(...args); controller.abort(); return bytes }
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: controller.signal, intervalMs: 1, budgetMs: 500 })).rejects.toThrow('COLLECTION_ABORTED')
  expect(s.ledger.readRun('run-1')?.conclusion).toBeNull()
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cancelTask('task-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('does not recover expired leases by renewal or accept results after the run deadline', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1'); publish(s, a)
  const callsAfterStart = [...s.calls] // Includes the required input/manifest readback.
  s.setNow('2026-10-11T10:10:00.000Z')
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 500 })).rejects.toThrow('EXECUTION_TIMEOUT')
  expect(s.calls).toEqual(callsAfterStart); expect(s.ledger.readResults(a.attemptId)).toEqual([])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
})

it('rejects overlapping pollers and malformed policy before remote I/O', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1'); const controller = new AbortController()
  let enter!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { enter = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  s.transport.read = async () => { enter(); await gate; return null }
  const first = s.worker.pollAttempt('run-1', a.attemptId, { signal: controller.signal, intervalMs: 1, budgetMs: 500 }).catch(error => error)
  await started
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 500 })).rejects.toThrow('POLL_BUSY')
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 0, budgetMs: 500 })).rejects.toThrow('INVALID_COLLECTION_POLICY')
  controller.abort(); release(); expect((await first).message).toBe('COLLECTION_ABORTED')
})

it('cancellation also waits for the imported media verification operation to settle', async () => {
  const s = await fixture({ timeoutMs: 1_000 }); const a = await s.worker.start('run-1'); publish(s, a)
  let enter!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { enter = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  // Public files.read is the outcome-verification seam, not an internal private method.
  const read = s.files.read.bind(s.files)
  s.files.read = async (...args) => { enter(); await gate; return read(...args) }
  const collecting = s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal()).catch(error => error)
  await started
  expect(await s.worker.cancelTask('task-1')).toMatchObject([{ status: 'reserved' }])
  expect(s.calls).not.toContain('stop'); expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  release(); await collecting; await new Promise(resolve => setImmediate(resolve))
  expect(s.ledger.readResults(a.attemptId)).toEqual([])
  await s.worker.cleanup('run-1'); expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('rejects damaged result identities during polling and retains the device reservation', async () => {
  const s = await fixture(); const a = await s.worker.start('run-1'); publish(s, a)
  const path = 'Documents/compat-platform/' + a.manifest.manifest.videos[0].resultPath
  s.remote.set(path, Buffer.from('{}'))
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 500 })).rejects.toThrow()
  expect(s.ledger.readResults(a.attemptId)).toEqual([])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  expect(s.calls).not.toContain('stop')
})

it('never renews an already expired lease even while the run deadline is still open', async () => {
  const s = await fixture({ leaseMs: 60 }); const a = await s.worker.start('run-1')
  const callsAfterStart = [...s.calls]
  s.setNow('2026-10-11T10:00:00.060Z')
  await expect(s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 500 })).rejects.toThrow('LEASE_EXPIRED')
  expect(s.ledger.readLease('iphone-1')?.expiresAt).toBe('2026-10-11T10:00:00.060Z')
  expect(s.calls).toEqual(callsAfterStart)
})

it('returns at polling budget even when remote import ignores abort, while retaining its busy guard', async () => {
  const s = await fixture({ timeoutMs: 500 }); const a = await s.worker.start('run-1')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  s.transport.read = async () => { await gate; return null }
  const polling = s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 20 }).catch(error => error)
  // The caller budget must bound return independently of the uncooperative import timeout.
  expect(await Promise.race([polling.then(error => error.message), new Promise(resolve => setTimeout(() => resolve('STILL_WAITING'), 150))])).toBe('COLLECTION_BUDGET_EXHAUSTED')
  await expect(s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).rejects.toThrow('COLLECTION_BUSY')
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  release(); await polling; await new Promise(resolve => setImmediate(resolve))
  await s.worker.cancelTask('task-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})


it('caller abort bounds return even when the remote import ignores cancellation', async () => {
  const s = await fixture({ timeoutMs: 500 }); const a = await s.worker.start('run-1')
  const controller = new AbortController()
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  s.transport.read = async () => { enter(); await gate; return null }
  const polling = s.worker.pollAttempt('run-1', a.attemptId, { signal: controller.signal, intervalMs: 1, budgetMs: 1_000 }).catch(error => error)
  await entered; controller.abort()
  expect(await Promise.race([polling.then(error => error.message), new Promise(resolve => setTimeout(() => resolve('STILL_WAITING'), 150))])).toBe('COLLECTION_ABORTED')
  await expect(s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).rejects.toThrow('COLLECTION_BUSY')
  expect(s.ledger.readRun('run-1')?.lifecycle).toBe('running')
  release(); await new Promise(resolve => setImmediate(resolve))
  await s.worker.cancelTask('task-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('renewal failure bounds return while an uncooperative import remains reserved', async () => {
  const s = await fixture({ timeoutMs: 500, leaseMs: 60 }); const a = await s.worker.start('run-1')
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  s.transport.read = async () => { enter(); await gate; return null }
  const polling = s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 1_000 }).catch(error => error)
  await entered; s.setNow('2026-10-11T10:10:00.000Z')
  expect(await Promise.race([polling.then(error => error.message), new Promise(resolve => setTimeout(() => resolve('STILL_WAITING'), 150))])).toBe('EXECUTION_TIMEOUT')
  expect(s.ledger.readResults(a.attemptId)).toEqual([])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await expect(s.worker.collectFromDevice('run-1', a.attemptId, 'video-1', signal())).rejects.toThrow('COLLECTION_BUSY')
  release(); await new Promise(resolve => setImmediate(resolve))
  await s.worker.cancelTask('task-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})


it('runs worker start/import/accept/cleanup through the real AFC and devicectl command mapping (fake CLI only)', async () => {
  const s = await fixture({ commandTransport: true }); const a = await s.worker.start('run-1')
  expect(s.calls.filter(call => call === 'cli-push-exclusive')).toHaveLength(2)
  expect(s.calls).toContain('cli-prepare-attempt'); expect(s.calls).toContain('cli-launch')
  const m = a.manifest.manifest, video = m.videos[0]
  expect(s.remote.get('Documents/compat-platform/' + video.inputPath)?.toString()).toBe('input')
  expect(s.remote.get('Documents/compat-platform/attempts/' + a.attemptId + '/test-manifest.json')?.toString()).toBe(a.manifest.json)
  publish(s, a)
  expect(await s.worker.pollAttempt('run-1', a.attemptId, { signal: signal(), intervalMs: 1, budgetMs: 5_000 })).toMatchObject({ status: 'finished', conclusion: 'passed' })
  expect(s.ledger.readResults(a.attemptId)).toHaveLength(1)
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cleanup('run-1')
  expect(s.calls).toContain('stop'); expect(s.calls).toContain('cli-cleanup-attempt')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})
