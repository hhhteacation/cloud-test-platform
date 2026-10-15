import { afterEach, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { initializeIosExecutionLedger, IosExecutionLedger, type IosQueuedRun, type IosAttemptSnapshot } from './ios-execution-ledger.js'
import { IosResultFiles, type IosResultFilesOptions } from './ios-result-files.js'
import { IosProtocolWorker, type IosProtocolDeviceAdapter } from './ios-protocol-worker.js'
import type { IosVideoResult } from './ios-result-contract.js'

const start = '2026-10-10T10:00:00.000Z'
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const databases: DatabaseSync[] = []
const directories: string[] = []
afterEach(async () => {
  for (const db of databases.splice(0)) { if (db.isOpen) db.close() }
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
function spec(): IosQueuedRun {
  return { taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone-1', deadlineAt: '2026-10-10T10:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.example.demo', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'template-1', version: '1' },
      protocol: { id: 'ios-demo', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 123, sequence: 1 }],
  }
}
async function setup(checks?: Partial<IosResultFilesOptions>, adapterChanges?: Partial<IosProtocolDeviceAdapter>, disk = false, queued = spec()) {
  const root = await mkdtemp(join(tmpdir(), 'ios-worker-')); directories.push(root)
  let now = start
  const db = new DatabaseSync(disk ? join(root, 'ledger.sqlite') : ':memory:'); databases.push(db)
  initializeIosExecutionLedger(db)
  const ledger = new IosExecutionLedger(db, { now: () => now, protocolSupported: true })
  ledger.queue(queued)
  const files = await IosResultFiles.open(root, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed', ...checks })
  const started: string[] = []
  const stopped: string[] = []
  const adapter: IosProtocolDeviceAdapter = {
    ready: async run => ({ status: 'ready', deviceId: run.spec.deviceId, applicationSha256: run.spec.environment.application.sha256,
      protocol: run.spec.environment.protocol, observedAt: now }),
    start: async frozen => { started.push(frozen.manifest.attemptId) },
    stop: async frozen => { const m = frozen.manifest; stopped.push(m.attemptId)
      return { attemptId: m.attemptId, leaseId: m.leaseId, fencingToken: m.fencingToken, noActiveOperations: true, observedAt: now } },
    ...adapterChanges,
  }
  const worker = new IosProtocolWorker({ ledger, files, adapter, runnerNodeId: 'node-1', leaseDurationMs: 60_000, operationTimeoutMs: 1_000 })
  return { root, db, ledger, files, worker, adapter, started, stopped, setNow: (value: string) => { now = value } }
}
function result(attempt: IosAttemptSnapshot, index = 0, failed = false) {
  const m = attempt.manifest.manifest; const video = m.videos[index]
  const outputBytes = Buffer.from('trusted-test-output')
  const data: IosVideoResult = { schemaVersion: 'ios-video-result@1', taskId: m.taskId, deviceRunId: m.deviceRunId,
    attemptId: m.attemptId, deviceId: m.deviceId, leaseId: m.leaseId, fencingToken: m.fencingToken,
    manifestSha256: attempt.manifest.sha256, taskVideoId: video.taskVideoId, inputSha256: video.inputSha256, environment: m.environment,
    startedAt: start, completedAt: start, sdkResult: { status: failed ? 'failed' : 'passed', errorCode: failed ? 'SDK_FAIL' : null },
    output: failed ? null : { path: video.outputPath, sha256: hash(outputBytes), sizeBytes: outputBytes.byteLength } }
  return { resultBytes: Buffer.from(JSON.stringify(data)), ...(failed ? {} : { outputBytes }) }
}

it('runs the new protocol chain with real files and ledger while keeping the device reserved until idle', async () => {
  const s = await setup()
  const attempt = await s.worker.start('run-1')
  expect(attempt.runnerNodeId).toBe('node-1')
  expect(s.started).toEqual([attempt.attemptId])
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toEqual({ status: 'pending' })
  await s.files.publish(attempt.manifest, 'video-1', result(attempt))
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'passed' })
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cleanup('run-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
  expect(s.stopped).toEqual([attempt.attemptId])
})

it('commits cancellation before a slow media check returns and releases only after trusted stop', async () => {
  let entered!: () => void; let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const s = await setup({ mediaIntegrity: async () => { entered(); await gate; return 'passed' } })
  const attempt = await s.worker.start('run-1')
  await s.files.publish(attempt.manifest, 'video-1', result(attempt))
  const collecting = s.worker.collect('run-1', attempt.attemptId, 'video-1')
  await enteredPromise
  const cancelled = await s.worker.cancelTask('task-1')
  expect(cancelled).toEqual([{ runId: 'run-1', status: 'idle' }])
  expect(s.ledger.readRun('run-1')).toMatchObject({ conclusion: 'cancelled' })
  release()
  expect(await collecting).toEqual({ decision: 'reject', code: 'ATTEMPT_CANCELLED' })
  expect(s.ledger.readResults(attempt.attemptId)).toEqual([])
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('aborts an in-flight start and waits for settlement before accepting physical idle', async () => {
  let entered!: () => void
  const starting = new Promise<void>(resolve => { entered = resolve })
  let aborted = false
  let settled = false
  const s = await setup(undefined, {
    start: async (_manifest, signal) => {
      entered()
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }) })
      settled = true
    },
    stop: async frozen => {
      expect(aborted).toBe(true); expect(settled).toBe(true)
      const m = frozen.manifest
      return { attemptId: m.attemptId, leaseId: m.leaseId, fencingToken: m.fencingToken, noActiveOperations: true, observedAt: start }
    },
  })
  const startPromise = s.worker.start('run-1').catch(error => error)
  await starting
  expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'idle' }])
  expect(await startPromise).toBeInstanceOf(Error)
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('renews through the worker using persisted ownership and fences results at exact lease expiry', async () => {
  const s = await setup()
  const attempt = await s.worker.start('run-1')
  s.setNow('2026-10-10T10:00:30.000Z')
  expect(s.worker.renew('run-1', attempt.attemptId)).toMatchObject({ expiresAt: '2026-10-10T10:01:30.000Z' })
  await s.files.publish(attempt.manifest, 'video-1', result(attempt))
  s.setNow('2026-10-10T10:01:30.000Z')
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toEqual({ decision: 'reject', code: 'LEASE_EXPIRED' })
  s.ledger.recover()
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'queued' })
  await s.worker.cleanup('run-1')
  const retry = await s.worker.start('run-1')
  expect(retry.attemptId).not.toBe(attempt.attemptId)
  expect(retry.manifest.manifest.fencingToken).toBe(2)
  await expect(s.worker.collect('run-1', attempt.attemptId, 'video-1')).rejects.toThrow('FENCING_MISMATCH')
})

it('uses explicit trusted readiness reasons for bounded waiting and does not extend the original wait budget', async () => {
  let ready = false
  const s = await setup(undefined, { ready: async run => ({ status: ready ? 'ready' : 'not_ready', waitingReason: 'trust',
    deviceId: run.spec.deviceId, applicationSha256: run.spec.environment.application.sha256, protocol: run.spec.environment.protocol,
    observedAt: ready ? '2026-10-10T10:00:02.000Z' : start }) })
  await expect(s.worker.start('run-1')).rejects.toThrow('READINESS_WAITING')
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'waiting', waiting: { reason: 'trust',
    since: start, deadlineAt: '2026-10-10T10:03:00.000Z', nextCheckAt: '2026-10-10T10:00:02.000Z' } })
  expect(s.started).toEqual([])
  expect(s.ledger.readLease('iphone-1')).toBeNull()
  await expect(s.worker.start('run-1')).rejects.toThrow('WAIT_NOT_DUE')
  s.setNow('2026-10-10T10:00:02.000Z'); ready = true
  const attempt = await s.worker.start('run-1')
  expect(attempt.status).toBe('running')
  expect(s.ledger.readRun('run-1')?.waiting).toBeNull()
})

it('quarantines an uncooperative stop and reuses the same operation until it really settles', async () => {
  let finish!: (proof: Awaited<ReturnType<IosProtocolDeviceAdapter['stop']>>) => void
  let stopCalls = 0
  let stopSignal!: AbortSignal
  const s = await setup(undefined, { stop: async (_manifest, signal) => {
    stopCalls++; stopSignal = signal
    return new Promise(resolve => { finish = resolve })
  } })
  const worker = new IosProtocolWorker({ ledger: s.ledger, files: s.files, adapter: s.adapter,
    runnerNodeId: 'node-1', leaseDurationMs: 60_000, operationTimeoutMs: 20 })
  const attempt = await worker.start('run-1')
  expect(await worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'reserved', code: 'ADAPTER_TIMEOUT' }])
  expect(stopSignal.aborted).toBe(true)
  await expect(worker.cleanup('run-1')).rejects.toThrow('ADAPTER_TIMEOUT')
  expect(stopCalls).toBe(1)
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  const m = attempt.manifest.manifest
  finish({ attemptId: m.attemptId, leaseId: m.leaseId, fencingToken: m.fencingToken, noActiveOperations: true, observedAt: start })
  await worker.cleanup('run-1')
  expect(stopCalls).toBe(1)
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('aborts all owned starts before waiting for any one device cleanup', async () => {
  const signals: AbortSignal[] = []
  const finishers: (() => void)[] = []
  let entered!: () => void
  const bothEntered = new Promise<void>(resolve => { entered = resolve })
  const s = await setup(undefined, { start: async (_manifest, signal) => {
    signals.push(signal)
    await new Promise<void>(resolve => { finishers.push(resolve); if (finishers.length === 2) entered() })
  } })
  s.ledger.queue({ ...spec(), deviceRunId: 'run-2', deviceId: 'iphone-2' })
  const launches = [s.worker.start('run-1').catch(error => error), s.worker.start('run-2').catch(error => error)]
  await bothEntered
  const cancelling = s.worker.cancelTask('task-1')
  try { expect(signals.map(signal => signal.aborted)).toEqual([true, true]) }
  finally { finishers.forEach(finish => finish()); await Promise.all(launches); await cancelling }
  expect(s.ledger.readLease('iphone-1')).toBeNull()
  expect(s.ledger.readLease('iphone-2')).toBeNull()
})


it('resumes a persisted two-video run on the owner node, rejects other nodes and keeps SDK failure distinct', async () => {
  const queued = spec()
  queued.videos.push({ ...queued.videos[0], taskVideoId: 'video-2', sequence: 2 })
  const s = await setup(undefined, undefined, true, queued)
  const attempt = await s.worker.start('run-1')
  await s.files.publish(attempt.manifest, 'video-1', result(attempt))
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toEqual({ decision: 'reject', code: 'RESULT_DUPLICATE' })
  s.db.close()
  const db = new DatabaseSync(join(s.root, 'ledger.sqlite')); databases.push(db)
  const ledger = new IosExecutionLedger(db, { now: () => start, protocolSupported: true })
  const other = new IosProtocolWorker({ ledger, files: s.files, adapter: s.adapter,
    runnerNodeId: 'node-2', leaseDurationMs: 60_000, operationTimeoutMs: 1_000 })
  await expect(other.collect('run-1', attempt.attemptId, 'video-2')).rejects.toThrow('RUNNER_OWNER_MISMATCH')
  await expect(other.cleanup('run-1')).rejects.toThrow('RUNNER_OWNER_MISMATCH')
  expect(s.stopped).toEqual([])
  const resumed = new IosProtocolWorker({ ledger, files: s.files, adapter: s.adapter,
    runnerNodeId: 'node-1', leaseDurationMs: 60_000, operationTimeoutMs: 1_000 })
  await s.files.publish(attempt.manifest, 'video-2', result(attempt, 1, true))
  expect(await resumed.collect('run-1', attempt.attemptId, 'video-2')).toMatchObject({ decision: 'accepted', outcome: 'failed' })
  expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'failed' })
  expect(ledger.readResults(attempt.attemptId)).toHaveLength(2)
  expect(ledger.readLease('iphone-1')).not.toBeNull()
  await resumed.cleanup('run-1')
  expect(ledger.readLease('iphone-1')).toBeNull()
})

it('refuses SDK-passed output when the host media check fails', async () => {
  const s = await setup({ mediaIntegrity: async () => 'failed' })
  const attempt = await s.worker.start('run-1')
  await s.files.publish(attempt.manifest, 'video-1', result(attempt))
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toMatchObject({ decision: 'reject' })
  expect(s.ledger.readResults(attempt.attemptId)).toEqual([])
  expect(s.ledger.readRun('run-1')?.lifecycle).toBe('running')
  await s.worker.cancelTask('task-1')
})
