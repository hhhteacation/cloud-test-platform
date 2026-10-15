import { createHash } from 'node:crypto'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { initializeIosExecutionLedger, IosExecutionLedger, type IosQueuedRun, type IosAttemptSnapshot } from './ios-execution-ledger.js'

import type { IosOutputObservation, IosVideoResult } from './ios-result-contract.js'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const start = '2026-10-10T10:00:00.000Z'
const directories: string[] = []
const databases: DatabaseSync[] = []
afterEach(() => {
  for (const db of databases.splice(0)) { try { db.close() } catch { /* Already closed in restart test. */ } }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function input(overrides: Partial<IosQueuedRun> = {}): IosQueuedRun {
  return {
    taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone-1', deadlineAt: '2026-10-10T10:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.example.demo', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [],
      template: { id: 'template-1', version: '1' }, protocol: { id: 'ios-demo', version: '1' },
      testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    },
    videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 123, sequence: 1 }],
    ...overrides,
  }
}
function open(path = ':memory:', now = () => start) {
  const db = new DatabaseSync(path)
  databases.push(db)
  initializeIosExecutionLedger(db)
  return { db, ledger: new IosExecutionLedger(db, { now, protocolSupported: true }) }
}
function disk() {
  const directory = mkdtempSync(join(tmpdir(), 'ios-ledger-test-'))
  directories.push(directory)
  return join(directory, 'ledger.sqlite')
}

describe('isolated iOS execution ledger public boundary', () => {
  it('persists an immutable queued intent across a database restart', () => {
    const path = disk()
    const first = open(path)
    const source = input()
    first.ledger.queue(source)
    source.videos[0].sizeBytes = 999
    first.db.close()
    const second = open(path)
    expect(second.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'queued', spec: { videos: [{ sizeBytes: 123 }] } })
  })
})

function claim(ledger: IosExecutionLedger, runId = 'run-1', attemptId = 'attempt-1', observedAt = start) {
  const run = ledger.readRun(runId)!
  return ledger.claim(runId, { attemptId, leaseId: `lease-${attemptId}`, durationMs: 60_000,
    ready: { status: 'ready', deviceId: run.spec.deviceId, applicationSha256: run.spec.environment.application.sha256,
      protocol: run.spec.environment.protocol, observedAt } })
}
it('claims exclusively with a frozen manifest and keeps the live lease after restart', () => {
  const path = disk()
  const first = open(path)
  first.ledger.queue(input())
  const attempt = claim(first.ledger)
  expect(attempt.manifest.manifest.fencingToken).toBe(1)
  expect(first.ledger.readLease('iphone-1')).toMatchObject({ attemptId: 'attempt-1', expiresAt: '2026-10-10T10:01:00.000Z' })
  first.db.close()
  const second = open(path)
  second.ledger.queue(input({ taskId: 'task-2', deviceRunId: 'run-2' }))
  expect(() => claim(second.ledger, 'run-2', 'attempt-2')).toThrow('DEVICE_BUSY')
  expect(second.ledger.readAttempt('attempt-1')).toMatchObject({ status: 'running', manifest: { sha256: attempt.manifest.sha256 } })
})

function resultFor(attempt: IosAttemptSnapshot, index = 0, failed = false): {
  resultBytes: Buffer; completionBytes: Buffer; outputObservation: IosOutputObservation
} {
  const m = attempt.manifest.manifest
  const video = m.videos[index]
  const result: IosVideoResult = {
    schemaVersion: 'ios-video-result@1', taskId: m.taskId, deviceRunId: m.deviceRunId,
    attemptId: m.attemptId, deviceId: m.deviceId, leaseId: m.leaseId, fencingToken: m.fencingToken,
    manifestSha256: attempt.manifest.sha256, taskVideoId: video.taskVideoId, inputSha256: video.inputSha256,
    environment: m.environment, startedAt: m.createdAt, completedAt: m.createdAt,
    sdkResult: { status: failed ? 'failed' : 'passed', errorCode: failed ? 'SDK_ERROR' : null },
    output: failed ? null : { path: video.outputPath, sizeBytes: 42, sha256: hash('output') },
  }
  const resultBytes = Buffer.from(JSON.stringify(result))
  const outputObservation: IosOutputObservation = { status: 'observed', relativePath: video.outputPath,
    sizeBytes: 42, sha256: hash('output'), confinement: 'verified', fileType: 'regular', mediaIntegrity: 'passed', planChecks: 'passed' }
  return { resultBytes, outputObservation,
    completionBytes: Buffer.from(JSON.stringify({ schemaVersion: 'ios-result-complete@1', attemptId: m.attemptId,
      taskVideoId: video.taskVideoId, manifestSha256: attempt.manifest.sha256, resultPath: video.resultPath,
      resultSha256: hash(resultBytes) })) }
}
function twoVideos(): IosQueuedRun {
  return input({ videos: [...input().videos, { taskVideoId: 'video-2', artifactId: 'input-2', inputSha256: hash('input2'), sizeBytes: 321, sequence: 2 }] })
}
it('transactionally deduplicates results across reopen and aggregates explicit SDK failures', () => {
  const path = disk()
  const first = open(path)
  first.ledger.queue(twoVideos())
  const attempt = claim(first.ledger)
  const passed = resultFor(attempt)
  expect(first.ledger.accept('run-1', 'attempt-1', passed)).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  first.db.close()
  const second = open(path)
  expect(second.ledger.accept('run-1', 'attempt-1', passed)).toEqual({ decision: 'reject', code: 'RESULT_DUPLICATE' })
  expect(second.ledger.accept('run-1', 'attempt-1', resultFor(attempt, 1, true))).toMatchObject({ decision: 'accepted', outcome: 'failed' })
  expect(second.ledger.readResults('attempt-1')).toHaveLength(2)
  expect(second.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'failed' })
  expect(second.ledger.readAttempt('attempt-1')).toMatchObject({ status: 'completed' })
  // Database completion is NOT evidence that all physical operations have stopped.
  expect(second.ledger.readLease('iphone-1')).not.toBeNull()
  expect(second.ledger.accept('run-1', 'attempt-1', passed)).toEqual({ decision: 'reject', code: 'ATTEMPT_TERMINAL' })
})
function idle(ledger: IosExecutionLedger, deviceId = 'iphone-1', observedAt = start) {
  const lease = ledger.readLease(deviceId)!
  return { attemptId: lease.attemptId, leaseId: lease.leaseId, fencingToken: lease.fencingToken,
    noActiveOperations: true as const, observedAt }
}
it('waits only after scoped idle proof, preserves the budget and resumes with a new attempt/fence', () => {
  let now = start
  const { ledger } = open(':memory:', () => now)
  ledger.queue(input())
  const old = claim(ledger)
  const request = { reason: 'trust' as const, budgetMs: 30_000, pollIntervalMs: 5_000, idle: idle(ledger) }
  expect(() => ledger.wait('run-1', 'attempt-1', { ...request, idle: { ...request.idle, noActiveOperations: false } })).toThrow('IDLE_NOT_CONFIRMED')
  expect(ledger.readLease('iphone-1')).not.toBeNull()
  ledger.wait('run-1', 'attempt-1', request)
  expect(ledger.readLease('iphone-1')).toBeNull()
  expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'waiting', waiting: { reason: 'trust',
    since: start, deadlineAt: '2026-10-10T10:00:30.000Z', nextCheckAt: '2026-10-10T10:00:05.000Z' } })
  expect(() => claim(ledger, 'run-1', 'attempt-2')).toThrow('WAIT_NOT_DUE')
  now = '2026-10-10T10:00:05.000Z'
  ledger.wait('run-1', 'attempt-1', { ...request, budgetMs: 300_000, idle: null })
  expect(ledger.readRun('run-1')?.waiting?.deadlineAt).toBe('2026-10-10T10:00:30.000Z')
  now = '2026-10-10T10:00:10.000Z'
  const next = claim(ledger, 'run-1', 'attempt-2', now)
  expect(next.manifest.manifest.fencingToken).toBe(2)
  expect(ledger.readAttempt('attempt-1')?.status).toBe('interrupted')
  expect(ledger.accept('run-1', 'attempt-1', resultFor(old))).toEqual({ decision: 'reject', code: 'FENCING_MISMATCH' })
})
it('atomically cancels active and waiting targets, preserves completed results and another task lease', () => {
  const { ledger } = open()
  ledger.queue(input())
  const active = claim(ledger)
  const activeIdle = idle(ledger)
  ledger.queue(input({ deviceRunId: 'run-2', deviceId: 'iphone-2' }))
  claim(ledger, 'run-2', 'attempt-2')
  const obsoleteIdle = idle(ledger, 'iphone-2')
  ledger.wait('run-2', 'attempt-2', { reason: 'unlock', budgetMs: 30_000, pollIntervalMs: 1_000, idle: obsoleteIdle })
  ledger.queue(input({ deviceRunId: 'run-3', deviceId: 'iphone-3' }))
  const complete = claim(ledger, 'run-3', 'attempt-3')
  ledger.accept('run-3', 'attempt-3', resultFor(complete))
  ledger.acknowledgeIdle('run-3', idle(ledger, 'iphone-3'))
  ledger.queue(input({ taskId: 'task-other', deviceRunId: 'run-other', deviceId: 'iphone-2' }))
  claim(ledger, 'run-other', 'attempt-other')
  ledger.cancelTask('task-1')
  expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'cancelled' })
  expect(ledger.readRun('run-2')).toMatchObject({ lifecycle: 'finished', conclusion: 'cancelled' })
  expect(ledger.readRun('run-3')).toMatchObject({ conclusion: 'passed' })
  expect(ledger.readResults('attempt-3')).toHaveLength(1)
  expect(ledger.readLease('iphone-1')?.attemptId).toBe('attempt-1')
  expect(ledger.readLease('iphone-2')?.attemptId).toBe('attempt-other')
  expect(() => ledger.acknowledgeIdle('run-2', obsoleteIdle)).toThrow('FENCING_MISMATCH')
  expect(ledger.accept('run-1', 'attempt-1', resultFor(active))).toEqual({ decision: 'reject', code: 'ATTEMPT_CANCELLED' })
  ledger.cancelTask('task-1')
  ledger.acknowledgeIdle('run-1', activeIdle)
  expect(ledger.readLease('iphone-1')).toBeNull()
  expect(ledger.readLease('iphone-2')?.attemptId).toBe('attempt-other')
  expect(() => ledger.queue(input({ deviceRunId: 'run-4', deviceId: 'iphone-4' }))).toThrow('TASK_CANCELLED')
})
it('recovers an expired lease without stealing a live/uncleared device; retry never reuses identities', () => {
  let now = start
  const path = disk()
  const first = open(path, () => now)
  first.ledger.queue(input())
  const old = claim(first.ledger)
  first.db.close()
  const { ledger } = open(path, () => now)
  now = '2026-10-10T10:00:59.999Z'
  ledger.recover()
  expect(ledger.readRun('run-1')?.lifecycle).toBe('running')
  now = '2026-10-10T10:01:00.000Z'
  expect(ledger.accept('run-1', 'attempt-1', resultFor(old))).toEqual({ decision: 'reject', code: 'LEASE_EXPIRED' })
  ledger.recover()
  expect(ledger.readAttempt('attempt-1')?.status).toBe('lease_expired')
  expect(ledger.readRun('run-1')?.lifecycle).toBe('queued')
  expect(() => claim(ledger, 'run-1', 'attempt-2', now)).toThrow('DEVICE_BUSY')
  ledger.acknowledgeIdle('run-1', idle(ledger, 'iphone-1', now))
  expect(() => claim(ledger, 'run-1', 'attempt-1', now)).toThrow()
  expect(ledger.readLease('iphone-1')).toBeNull()
  const fresh = claim(ledger, 'run-1', 'attempt-2', now)
  expect(fresh.manifest.manifest.fencingToken).toBe(2)
  expect(ledger.accept('run-1', 'attempt-1', resultFor(old))).toEqual({ decision: 'reject', code: 'FENCING_MISMATCH' })
})
it('expires a persisted wait at equality and never extends it by observation', () => {
  let now = start
  const path = disk()
  const first = open(path, () => now)
  first.ledger.queue(input())
  first.ledger.wait('run-1', null, { reason: 'pairing', budgetMs: 10_000, pollIntervalMs: 2_000, idle: null })
  first.db.close()
  const { ledger } = open(path, () => now)
  now = '2026-10-10T10:00:09.999Z'
  ledger.recover()
  expect(ledger.readRun('run-1')?.lifecycle).toBe('waiting')
  now = '2026-10-10T10:00:10.000Z'
  expect(() => claim(ledger, 'run-1', 'attempt-1', now)).toThrow('WAIT_TIMEOUT')
  ledger.recover()
  expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'timed_out' })
})
it('expires the global budget for every nonterminal lifecycle and quarantines active reservations', () => {
  let now = start
  const { ledger } = open(':memory:', () => now)
  ledger.queue(input())
  const old = claim(ledger)
  ledger.queue(input({ deviceRunId: 'run-2', deviceId: 'iphone-2' }))
  ledger.wait('run-2', null, { reason: 'developer_mode', budgetMs: 900_000, pollIntervalMs: 1_000, idle: null })
  ledger.queue(input({ deviceRunId: 'run-3', deviceId: 'iphone-3' }))
  now = '2026-10-10T10:10:00.000Z'
  expect(ledger.accept('run-1', 'attempt-1', resultFor(old))).toEqual({ decision: 'reject', code: 'EXECUTION_TIMEOUT' })
  ledger.recover()
  for (const id of ['run-1', 'run-2', 'run-3']) expect(ledger.readRun(id)).toMatchObject({ lifecycle: 'finished', conclusion: 'timed_out' })
  expect(ledger.readAttempt('attempt-1')?.status).toBe('timed_out')
  expect(ledger.readLease('iphone-1')).not.toBeNull()
  ledger.acknowledgeIdle('run-1', idle(ledger, 'iphone-1', now))
  expect(ledger.readLease('iphone-1')).toBeNull()
})
it('retains deep-frozen public manifest snapshots after both claim and disk restart', () => {
  const path = disk()
  const first = open(path)
  first.ledger.queue(input())
  const attempt = claim(first.ledger)
  expect(Object.isFrozen(attempt.manifest.manifest.environment.application)).toBe(true)
  first.db.close()
  const second = open(path)
  expect(Object.isFrozen(second.ledger.readAttempt('attempt-1')?.manifest.manifest.videos[0])).toBe(true)
})
it('rejects an idle proof observed before the scoped attempt began', () => {
  let now = '2026-10-10T10:00:01.000Z'
  const { ledger } = open(':memory:', () => now)
  ledger.queue(input())
  claim(ledger, 'run-1', 'attempt-1', now)
  expect(() => ledger.wait('run-1', 'attempt-1', { reason: 'trust', budgetMs: 10_000, pollIntervalMs: 1_000,
    idle: idle(ledger, 'iphone-1', start) })).toThrow('IDLE_NOT_CONFIRMED')
  expect(ledger.readRun('run-1')?.lifecycle).toBe('running')
})
it('gives an already-expired deadline precedence over a later cancellation intent', () => {
  let now = start
  const { ledger } = open(':memory:', () => now)
  ledger.queue(input())
  const attempt = claim(ledger)
  now = '2026-10-10T10:10:00.000Z'
  ledger.cancelTask('task-1')
  expect(ledger.readRun('run-1')?.conclusion).toBe('timed_out')
  expect(ledger.readAttempt('attempt-1')?.status).toBe('timed_out')
  expect(ledger.accept('run-1', 'attempt-1', resultFor(attempt))).toEqual({ decision: 'reject', code: 'EXECUTION_TIMEOUT' })
})

it('serializes simultaneous submissions in two real processes: exactly one accepted result', async () => {
  const path = disk()
  const { ledger } = open(path)
  ledger.queue(twoVideos())
  const attempt = claim(ledger)
  const bundle = resultFor(attempt)
  const childScript = join(path, '..', 'submit.mjs')
  writeFileSync(childScript, `
    import { DatabaseSync } from 'node:sqlite';
    import { IosExecutionLedger } from ${JSON.stringify(new URL('./ios-execution-ledger.ts', import.meta.url).href)};
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout=5000');
    const ledger = new IosExecutionLedger(db, { now: () => ${JSON.stringify(start)}, protocolSupported: true });
    process.on('message', message => {
      try {
        const decision = ledger.accept('run-1', 'attempt-1', {
          resultBytes: Buffer.from(message.result, 'base64'), completionBytes: Buffer.from(message.marker, 'base64'),
          outputObservation: message.observation
        });
        process.send({ kind: 'result', decision }, () => { db.close(); process.disconnect(); });
      } catch (error) {
        process.send({ kind: 'error', message: String(error) }, () => { db.close(); process.disconnect(); });
      }
    });
    process.send({ kind: 'ready' });
  `)
  const children: ChildProcess[] = []
  function peer() {
    const child = fork(childScript, [path], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    children.push(child)
    let readyResolve!: () => void
    const ready = new Promise<void>(resolve => { readyResolve = resolve })
    let stderr = ''
    child.stderr?.on('data', data => { stderr += String(data) })
    const completed = new Promise<{ decision: string; code?: string }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Child timeout: ${stderr}`)), 15_000)
      child.on('message', (raw: unknown) => {
        const message = raw as { kind: string; decision: { decision: string; code?: string }; message: string }
        if (message.kind === 'ready') readyResolve()
        if (message.kind === 'result') { clearTimeout(timeout); resolve(message.decision) }
        if (message.kind === 'error') { clearTimeout(timeout); reject(new Error(message.message)) }
      })
      child.on('error', error => { clearTimeout(timeout); reject(error) })
      child.on('exit', code => { if (code !== 0) { clearTimeout(timeout); reject(new Error(`Child exited ${code}: ${stderr}`)) } })
    })
    // Observe failures during startup as well, without awaiting one peer before dispatching the other.
    return { child, ready: Promise.race([ready, completed.then(() => { throw new Error('Result before barrier') })]), completed }
  }
  try {
    const peers = [peer(), peer()]
    await Promise.all(peers.map(p => p.ready))
    for (const p of peers) p.child.send({ result: bundle.resultBytes.toString('base64'),
      marker: bundle.completionBytes.toString('base64'), observation: bundle.outputObservation })
    const outcomes = await Promise.all(peers.map(p => p.completed))
    expect(outcomes.filter(result => result.decision === 'accepted')).toHaveLength(1)
    expect(outcomes.filter(result => result.code === 'RESULT_DUPLICATE')).toHaveLength(1)
    expect(ledger.readResults('attempt-1')).toHaveLength(1)
    expect(ledger.readRun('run-1')?.lifecycle).toBe('running')
  } finally {
    await Promise.all(children.map(child => new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.once('exit', () => resolve())
      child.kill()
    })))
  }
}, 25_000)

it('uses current control-plane state, ignoring externally injected authority and candidate fields', () => {
  const { ledger } = open()
  ledger.queue(twoVideos())
  const attempt = claim(ledger)
  ledger.cancelTask('task-1')
  const contaminated = { ...resultFor(attempt), authority: { lifecycle: 'running', now: start }, decision: 'candidate' }
  expect(ledger.accept('run-1', 'attempt-1', contaminated)).toEqual({ decision: 'reject', code: 'ATTEMPT_CANCELLED' })
  expect(ledger.readResults('attempt-1')).toHaveLength(0)
})

it.each([
  ['unknown', start, 'iphone-1', hash('app'), '1'],
  ['not_ready', start, 'iphone-1', hash('app'), '1'],
  ['ready', '2026-10-10T09:59:54.999Z', 'iphone-1', hash('app'), '1'],
  ['ready', '2026-10-10T10:00:00.001Z', 'iphone-1', hash('app'), '1'],
  ['ready', start, 'wrong-device', hash('app'), '1'],
  ['ready', start, 'iphone-1', hash('wrong-app'), '1'],
  ['ready', start, 'iphone-1', hash('app'), '2'],
] as const)('rejects untrusted or stale readiness (%s/%s/%s/%s/%s) without creating a lease', (status, observedAt, deviceId, applicationSha256, version) => {
  const { ledger } = open()
  ledger.queue(input())
  expect(() => ledger.claim('run-1', { attemptId: 'attempt-1', leaseId: 'lease-1', durationMs: 1_000,
    ready: { status, observedAt, deviceId, applicationSha256, protocol: { id: 'ios-demo', version } } })).toThrow('READINESS_NOT_CONFIRMED')
  expect(ledger.readLease('iphone-1')).toBeNull()
  expect(ledger.readAttempt('attempt-1')).toBeNull()
  expect(ledger.readRun('run-1')?.lifecycle).toBe('queued')
})

it('rejects an unsupported protocol at the trusted control-plane boundary', () => {
  const { db, ledger } = open()
  ledger.queue(input())
  const unsupported = new IosExecutionLedger(db, { now: () => start, protocolSupported: false })
  expect(() => claim(unsupported)).toThrow('READINESS_NOT_CONFIRMED')
  const attempt = claim(ledger)
  expect(unsupported.accept('run-1', 'attempt-1', resultFor(attempt))).toEqual({ decision: 'reject', code: 'PROTOCOL_UNSUPPORTED' })
  expect(ledger.readResults('attempt-1')).toHaveLength(0)
})

it('keeps same task immutable across target devices and does not expose writable stored input', () => {
  const { ledger } = open()
  ledger.queue(input())
  const same = ledger.queue(input())
  same.spec.videos[0].sizeBytes = 456
  expect(ledger.readRun('run-1')?.spec.videos[0].sizeBytes).toBe(123)
  const altered = input({ deviceRunId: 'run-2', deviceId: 'iphone-2' })
  altered.environment.sdk.version = '2'
  expect(() => ledger.queue(altered)).toThrow('TASK_INPUT_CONFLICT')
  expect(ledger.readRun('run-2')).toBeNull()
  ledger.queue(input({ deviceRunId: 'run-2', deviceId: 'iphone-2', environment: { ...input().environment, actualConnection: 'network' } }))
  expect(ledger.readRun('run-2')?.lifecycle).toBe('queued')
})

it.each(['manifest', 'marker', 'output'] as const)('rejects invalid %s evidence without accepting a result', fault => {
  const { ledger } = open()
  ledger.queue(input())
  const attempt = claim(ledger)
  const bundle = resultFor(attempt)
  if (fault === 'marker') bundle.completionBytes = Buffer.from('{}')
  if (fault === 'output') bundle.outputObservation = { status: 'failed' }
  if (fault === 'manifest') {
    const result = JSON.parse(bundle.resultBytes.toString())
    result.manifestSha256 = hash('wrong-manifest')
    bundle.resultBytes = Buffer.from(JSON.stringify(result))
  }
  expect(ledger.accept('run-1', 'attempt-1', bundle).decision).toBe('reject')
  expect(ledger.readResults('attempt-1')).toHaveLength(0)
  expect(ledger.readRun('run-1')?.lifecycle).toBe('running')
})

it('persists runner ownership and renews only the matching live scoped lease after restart', () => {
  const path = disk()
  let now = start
  const first = open(path, () => now)
  first.ledger.queue(input())
  const attempt = first.ledger.claim('run-1', { attemptId: 'owned-1', leaseId: 'owned-lease-1', durationMs: 10_000, runnerNodeId: 'node-1',
    ready: { status: 'ready', deviceId: 'iphone-1', applicationSha256: hash('app'), protocol: { id: 'ios-demo', version: '1' }, observedAt: start } })
  first.db.close()
  const ledger = open(path, () => now).ledger
  expect(ledger.readAttempt('owned-1')).toMatchObject({ runnerNodeId: 'node-1' })
  now = '2026-10-10T10:00:05.000Z'
  const scope = { runnerNodeId: 'node-1', leaseId: 'owned-lease-1', fencingToken: attempt.manifest.manifest.fencingToken, durationMs: 20_000 }
  expect(() => ledger.renew('run-1', 'owned-1', { ...scope, runnerNodeId: 'node-2' })).toThrow('RUNNER_OWNER_MISMATCH')
  expect(ledger.renew('run-1', 'owned-1', scope)).toMatchObject({ expiresAt: '2026-10-10T10:00:25.000Z' })
  now = '2026-10-10T10:00:25.000Z'
  expect(() => ledger.renew('run-1', 'owned-1', scope)).toThrow('LEASE_EXPIRED')
  expect(ledger.readLease('iphone-1')).not.toBeNull()
})

it('rechecks runner ownership inside result acceptance rather than trusting a preflight snapshot', () => {
  const { ledger } = open()
  ledger.queue(input())
  const attempt = ledger.claim('run-1', { attemptId: 'owned-2', leaseId: 'owned-lease-2', durationMs: 60_000, runnerNodeId: 'node-1',
    ready: { status: 'ready', deviceId: 'iphone-1', applicationSha256: hash('app'), protocol: { id: 'ios-demo', version: '1' }, observedAt: start } })
  expect(ledger.accept('run-1', 'owned-2', resultFor(attempt))).toEqual({ decision: 'reject', code: 'FENCING_MISMATCH' })
  expect(ledger.accept('run-1', 'owned-2', resultFor(attempt), 'node-2')).toEqual({ decision: 'reject', code: 'FENCING_MISMATCH' })
  expect(ledger.accept('run-1', 'owned-2', resultFor(attempt), 'node-1')).toMatchObject({ decision: 'accepted', outcome: 'passed' })
})

it.each(['cancel', 'replace'] as const)('serializes %s against result acceptance in two real processes and fences late results', async action => {
  const path = disk()
  const { ledger } = open(path)
  ledger.queue(twoVideos())
  const attempt = claim(ledger)
  const bundle = resultFor(attempt)
  const script = join(path, '..', 'cancel-race.mjs')
  writeFileSync(script, `
    import { DatabaseSync } from 'node:sqlite';
    import { IosExecutionLedger } from ${JSON.stringify(new URL('./ios-execution-ledger.ts', import.meta.url).href)};
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout=5000');
    let now = ${JSON.stringify(start)};
    const ledger = new IosExecutionLedger(db, { now: () => now, protocolSupported: true });
    process.once('message', message => {
      try {
        let result;
        if (message.action === 'cancel') { ledger.cancelTask('task-1'); result = 'cancelled'; }
        else if (message.action === 'replace') {
          now = '2026-10-10T10:01:00.000Z';
          ledger.recover();
          ledger.acknowledgeIdle('run-1', { attemptId: 'attempt-1', leaseId: 'lease-attempt-1',
            fencingToken: 1, noActiveOperations: true, observedAt: now });
          const run = ledger.readRun('run-1');
          ledger.claim('run-1', { attemptId: 'attempt-2', leaseId: 'lease-attempt-2', durationMs: 60000,
            ready: { status: 'ready', deviceId: run.spec.deviceId, applicationSha256: run.spec.environment.application.sha256,
              protocol: run.spec.environment.protocol, observedAt: now } });
          result = 'replaced';
        } else result = ledger.accept('run-1', 'attempt-1', { resultBytes: Buffer.from(message.result, 'base64'),
            completionBytes: Buffer.from(message.marker, 'base64'), outputObservation: message.observation });
        process.send({ kind: 'result', result }, () => { db.close(); process.disconnect(); });
      } catch (error) {
        process.send({ kind: 'error', message: String(error) }, () => { db.close(); process.disconnect(); });
      }
    });
    process.send({ kind: 'ready' });
  `)
  const children: ChildProcess[] = []
  function peer() {
    const child = fork(script, [path], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    children.push(child)
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const completed = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Child timeout')), 15_000)
      child.on('message', (raw: unknown) => {
        const message = raw as { kind: string; result?: unknown; message?: string }
        if (message.kind === 'ready') entered()
        if (message.kind === 'result') { clearTimeout(timer); resolve(message.result) }
        if (message.kind === 'error') { clearTimeout(timer); reject(new Error(message.message)) }
      })
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('exit', () => { clearTimeout(timer); reject(new Error('Child exited before result')) })
    })
    return { child, ready: Promise.race([ready, completed.then(() => { throw new Error('Result before barrier') })]), completed }
  }
  try {
    const peers = [peer(), peer()]
    await Promise.all(peers.map(p => p.ready))
    peers[0].child.send({ action })
    peers[1].child.send({ action: 'accept', result: bundle.resultBytes.toString('base64'),
      marker: bundle.completionBytes.toString('base64'), observation: bundle.outputObservation })
    const [cancelled, decision] = await Promise.all(peers.map(p => p.completed))
    expect(cancelled).toBe(action === 'cancel' ? 'cancelled' : 'replaced')
    const outcome = decision as { decision: string; code?: string }
    // Both legal serialization orders are valid; neither permits acceptance after durable cancellation.
    const rejectionCodes = action === 'cancel' ? ['ATTEMPT_CANCELLED'] : ['FENCING_MISMATCH', 'LEASE_EXPIRED']
    expect(outcome.decision === 'accepted' || rejectionCodes.includes(outcome.code ?? '')).toBe(true)
    expect(ledger.readResults('attempt-1')).toHaveLength(outcome.decision === 'accepted' ? 1 : 0)
    if (action === 'cancel') {
      expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'cancelled' })
      expect(ledger.accept('run-1', 'attempt-1', bundle)).toEqual({ decision: 'reject', code: 'ATTEMPT_CANCELLED' })
      expect(ledger.readLease('iphone-1')).not.toBeNull()
    } else {
      expect(ledger.readRun('run-1')).toMatchObject({ lifecycle: 'running', currentAttemptId: 'attempt-2' })
      expect(ledger.accept('run-1', 'attempt-1', bundle)).toEqual({ decision: 'reject', code: 'FENCING_MISMATCH' })
      expect(ledger.readLease('iphone-1')).toMatchObject({ attemptId: 'attempt-2', fencingToken: 2 })
      expect(ledger.readResults('attempt-2')).toEqual([])
    }
  } finally {
    await Promise.all(children.map(child => new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.once('exit', () => resolve()); child.kill()
    })))
  }
}, 25_000)
