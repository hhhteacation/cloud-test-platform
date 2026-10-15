import type { DatabaseSync } from 'node:sqlite'
import { createIosExecutionManifest, evaluateIosResult, type IosResultEvaluationInput, type IosResultRejectionCode, type FrozenIosManifest, type IosManifestSpec } from './ios-result-contract.js'

export type IosQueuedRun = Pick<IosManifestSpec, 'taskId' | 'deviceRunId' | 'deviceId' | 'deadlineAt' | 'environment' | 'videos'>
export interface IosRunSnapshot {
  spec: IosQueuedRun
  createdAt: string
  lifecycle: 'queued' | 'running' | 'waiting' | 'finished'
  conclusion: 'passed' | 'failed' | 'cancelled' | 'timed_out' | null
  currentAttemptId: string | null
  waiting: { reason: IosWaitingReason; since: string; deadlineAt: string; nextCheckAt: string } | null
}

export type IosWaitingReason = 'pairing' | 'developer_mode' | 'unlock' | 'trust' | 'reconnect'
/** A trusted adapter assertion about the scoped attempt, not an end-user acknowledgement. */
export interface IosIdleProof {
  attemptId: string
  leaseId: string
  fencingToken: number
  noActiveOperations: boolean
  observedAt: string
}
export interface IosWaitRequest {
  reason: IosWaitingReason
  budgetMs: number
  pollIntervalMs: number
  idle: IosIdleProof | null
}
export interface IosAttemptSnapshot {
  runnerNodeId: string | null
  attemptId: string
  deviceRunId: string
  status: 'running' | 'interrupted' | 'completed' | 'cancelled' | 'timed_out' | 'lease_expired'
  manifest: FrozenIosManifest
}
export interface IosLeaseSnapshot {
  deviceId: string
  attemptId: string
  leaseId: string
  fencingToken: number
  expiresAt: string
}
/** Trusted adapter readiness, never a UI "handled" flag or Demo claim. */
export interface IosClaimRequest {
  runnerNodeId?: string
  attemptId: string
  leaseId: string
  durationMs: number
  ready: { status: 'ready' | 'not_ready' | 'unknown'; deviceId: string; applicationSha256: string;
    protocol: { id: string; version: string }; observedAt: string }
}

export interface IosAcceptedResult {
  taskVideoId: string
  outcome: 'passed' | 'failed'
  errorCode: string | null
  manifestSha256: string
  resultSha256: string
  fencingToken: number
  acceptedAt: string
}
export type IosLedgerResultInput = Pick<IosResultEvaluationInput, 'resultBytes' | 'completionBytes' | 'outputObservation' | 'observationFailed'>
export type IosLedgerDecision = { decision: 'reject'; code: IosResultRejectionCode } | ({ decision: 'accepted' } & IosAcceptedResult)

/** Experimental schema only. Caller supplies an isolated DB; no production migrations/config imports. */
export function initializeIosExecutionLedger(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ios_ledger_tasks (task_id TEXT PRIMARY KEY, identity_json TEXT NOT NULL, cancelled_at TEXT);
    CREATE TABLE IF NOT EXISTS ios_ledger_runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, device_id TEXT NOT NULL,
      data TEXT NOT NULL, UNIQUE(task_id, device_id));
    CREATE TABLE IF NOT EXISTS ios_ledger_attempts (attempt_id TEXT PRIMARY KEY, lease_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ios_ledger_leases (device_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ios_ledger_fences (device_id TEXT PRIMARY KEY, token INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ios_ledger_results (attempt_id TEXT NOT NULL, video_id TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(attempt_id, video_id));`)
}
function time(value: string): number {
  const milliseconds = Date.parse(value)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    || !Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) throw new Error('INVALID_TIME')
  return milliseconds
}
function identity(spec: IosQueuedRun): string {
  // Connection mode belongs to the target, not the shared task input identity.
  const canonical = createIosExecutionManifest({ ...spec, taskId: 'identity', deviceRunId: 'identity', deviceId: 'identity',
    attemptId: 'identity', leaseId: 'identity', fencingToken: 1, createdAt: '2000-01-01T00:00:00.000Z',
    deadlineAt: '2000-01-01T00:00:01.000Z', environment: { ...spec.environment, actualConnection: 'wired' } })
  return canonical.json
}
function frozenSnapshot(attempt: IosAttemptSnapshot): IosAttemptSnapshot {
  const freeze = (value: unknown): void => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child)
      Object.freeze(value)
    }
  }
  attempt.runnerNodeId ??= null
  freeze(attempt.manifest)
  return attempt
}
export class IosExecutionLedger {
  constructor(private readonly db: DatabaseSync, private readonly options: { now: () => string; protocolSupported: boolean }) {}
  private transaction<T>(action: (now: string) => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = this.options.now()
      time(now)
      const result = action(now)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  readRun(runId: string): IosRunSnapshot | null {
    const row = this.db.prepare('SELECT data FROM ios_ledger_runs WHERE run_id=?').get(runId)
    return row ? JSON.parse(String(row.data)) as IosRunSnapshot : null
  }
  private saveRun(run: IosRunSnapshot): void {
    this.db.prepare('UPDATE ios_ledger_runs SET data=? WHERE run_id=?').run(JSON.stringify(run), run.spec.deviceRunId)
  }
  readAttempt(attemptId: string): IosAttemptSnapshot | null {
    const row = this.db.prepare('SELECT data FROM ios_ledger_attempts WHERE attempt_id=?').get(attemptId)
    return row ? frozenSnapshot(JSON.parse(String(row.data)) as IosAttemptSnapshot) : null
  }
  readLease(deviceId: string): IosLeaseSnapshot | null {
    const row = this.db.prepare('SELECT data FROM ios_ledger_leases WHERE device_id=?').get(deviceId)
    return row ? JSON.parse(String(row.data)) as IosLeaseSnapshot : null
  }
  readResults(attemptId: string): IosAcceptedResult[] {
    return this.db.prepare('SELECT data FROM ios_ledger_results WHERE attempt_id=? ORDER BY video_id').all(attemptId)
      .map(row => JSON.parse(String(row.data)) as IosAcceptedResult)
  }
  private saveAttempt(attempt: IosAttemptSnapshot): void {
    this.db.prepare('UPDATE ios_ledger_attempts SET data=? WHERE attempt_id=?').run(JSON.stringify(attempt), attempt.attemptId)
  }
  accept(runId: string, attemptId: string, input: IosLedgerResultInput, runnerNodeId?: string): IosLedgerDecision {
    // Never accept an external candidate/authority; sample current authority AFTER acquiring the SQLite write lock.
    return this.transaction(now => {
      const run = this.readRun(runId)
      const attempt = this.readAttempt(attemptId)
      const reject = (code: IosResultRejectionCode): IosLedgerDecision => ({ decision: 'reject', code })
      if (!run || !attempt || attempt.deviceRunId !== runId || run.currentAttemptId !== attemptId) return reject('FENCING_MISMATCH')
      if (attempt.runnerNodeId !== null && attempt.runnerNodeId !== runnerNodeId) return reject('FENCING_MISMATCH')
      if (run.conclusion === 'cancelled') return reject('ATTEMPT_CANCELLED')
      if (run.conclusion === 'timed_out' || time(now) >= time(run.spec.deadlineAt)) return reject('EXECUTION_TIMEOUT')
      if (attempt.status === 'lease_expired') return reject('LEASE_EXPIRED')
      if (run.lifecycle !== 'running' || attempt.status !== 'running') return reject('ATTEMPT_TERMINAL')
      const lease = this.readLease(run.spec.deviceId)
      const m = attempt.manifest.manifest
      if (!lease || lease.attemptId !== attemptId || lease.leaseId !== m.leaseId || lease.fencingToken !== m.fencingToken) return reject('FENCING_MISMATCH')
      const previous = this.readResults(attemptId)
      const decision = evaluateIosResult({ manifest: attempt.manifest,
        // Select only byte/evidence fields; runtime extras cannot override trusted authority.
        resultBytes: input.resultBytes, completionBytes: input.completionBytes,
        outputObservation: input.outputObservation, observationFailed: input.observationFailed,
        authority: { taskId: run.spec.taskId, deviceRunId: runId, attemptId, deviceId: run.spec.deviceId,
          leaseId: lease.leaseId, fencingToken: lease.fencingToken, leaseExpiresAt: lease.expiresAt,
          lifecycle: 'running', acceptedTaskVideoIds: previous.map(result => result.taskVideoId),
          protocolSupported: this.options.protocolSupported, now } })
      if (decision.decision === 'reject') return decision
      const { decision: _candidate, ...fields } = decision
      const result: IosAcceptedResult = { ...fields, acceptedAt: now }
      this.db.prepare('INSERT INTO ios_ledger_results(attempt_id,video_id,data) VALUES (?,?,?)')
        .run(attemptId, result.taskVideoId, JSON.stringify(result))
      if (previous.length + 1 === m.videos.length) {
        run.lifecycle = 'finished'
        run.conclusion = [...previous, result].some(entry => entry.outcome === 'failed') ? 'failed' : 'passed'
        attempt.status = 'completed'
        this.saveAttempt(attempt)
        this.saveRun(run)
        // Keep the physical reservation until trusted idle acknowledgement (not "SDK done").
      }
      return { decision: 'accepted', ...result }
    })
  }
  private requireRun(runId: string): IosRunSnapshot {
    const run = this.readRun(runId)
    if (!run) throw new Error('RUN_NOT_FOUND')
    return run
  }
  claim(runId: string, request: IosClaimRequest): IosAttemptSnapshot {
    return this.transaction(now => {
      const run = this.requireRun(runId)
      if (run.lifecycle !== 'queued' && run.lifecycle !== 'waiting') throw new Error('RUN_NOT_CLAIMABLE')
      if (run.waiting) {
        if (time(now) >= time(run.waiting.deadlineAt)) throw new Error('WAIT_TIMEOUT')
        if (time(now) < time(run.waiting.nextCheckAt)) throw new Error('WAIT_NOT_DUE')
      }
      if (time(now) >= time(run.spec.deadlineAt)) throw new Error('EXECUTION_TIMEOUT')
      if (!Number.isSafeInteger(request.durationMs) || request.durationMs <= 0) throw new Error('INVALID_LEASE_DURATION')
      const ready = request.ready
      const age = time(now) - time(ready.observedAt)
      if (!this.options.protocolSupported || ready.status !== 'ready' || ready.deviceId !== run.spec.deviceId
        || ready.applicationSha256 !== run.spec.environment.application.sha256
        || ready.protocol.id !== run.spec.environment.protocol.id || ready.protocol.version !== run.spec.environment.protocol.version
        || age < 0 || age > 5_000) throw new Error('READINESS_NOT_CONFIRMED')
      // Even an expired reservation stays quarantined until the adapter confirms idle.
      if (this.readLease(run.spec.deviceId)) throw new Error('DEVICE_BUSY')
      const fence = this.db.prepare('SELECT token FROM ios_ledger_fences WHERE device_id=?').get(run.spec.deviceId)
      const fencingToken = Number(fence?.token ?? 0) + 1
      const manifest = createIosExecutionManifest({ ...run.spec, attemptId: request.attemptId, leaseId: request.leaseId,
        fencingToken, createdAt: now })
      const runnerNodeId = request.runnerNodeId ?? null
      if (runnerNodeId !== null && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runnerNodeId)) throw new Error('INVALID_RUNNER_NODE')
      const attempt: IosAttemptSnapshot = { attemptId: request.attemptId, deviceRunId: runId, runnerNodeId, status: 'running', manifest }
      const lease: IosLeaseSnapshot = { deviceId: run.spec.deviceId, attemptId: request.attemptId, leaseId: request.leaseId,
        fencingToken, expiresAt: new Date(Math.min(time(run.spec.deadlineAt), time(now) + request.durationMs)).toISOString() }
      this.db.prepare('INSERT INTO ios_ledger_attempts(attempt_id,lease_id,data) VALUES (?,?,?)')
        .run(attempt.attemptId, request.leaseId, JSON.stringify(attempt))
      this.db.prepare('INSERT INTO ios_ledger_leases(device_id,attempt_id,data) VALUES (?,?,?)')
        .run(lease.deviceId, lease.attemptId, JSON.stringify(lease))
      this.db.prepare('INSERT INTO ios_ledger_fences(device_id,token) VALUES (?,?) ON CONFLICT(device_id) DO UPDATE SET token=excluded.token')
        .run(lease.deviceId, fencingToken)
      run.lifecycle = 'running'
      run.waiting = null
      run.currentAttemptId = attempt.attemptId
      this.saveRun(run)
      return frozenSnapshot(structuredClone(attempt))
    })
  }
  /** Scoped renewal never transfers ownership, resurrects expiry, or exceeds the run deadline. */
  renew(runId: string, attemptId: string, request: { runnerNodeId: string; leaseId: string; fencingToken: number; durationMs: number }): IosLeaseSnapshot {
    return this.transaction(now => {
      const run = this.requireRun(runId)
      const attempt = this.readAttempt(attemptId)
      if (!attempt || attempt.deviceRunId !== runId || run.currentAttemptId !== attemptId) throw new Error('FENCING_MISMATCH')
      if (!attempt.runnerNodeId || attempt.runnerNodeId !== request.runnerNodeId) throw new Error('RUNNER_OWNER_MISMATCH')
      if (run.lifecycle !== 'running' || attempt.status !== 'running') throw new Error('ATTEMPT_TERMINAL')
      if (time(now) >= time(run.spec.deadlineAt)) throw new Error('EXECUTION_TIMEOUT')
      const lease = this.readLease(run.spec.deviceId)
      if (!lease || lease.attemptId !== attemptId || lease.leaseId !== request.leaseId || lease.fencingToken !== request.fencingToken) throw new Error('FENCING_MISMATCH')
      if (time(now) >= time(lease.expiresAt)) throw new Error('LEASE_EXPIRED')
      if (!Number.isSafeInteger(request.durationMs) || request.durationMs <= 0) throw new Error('INVALID_LEASE_DURATION')
      lease.expiresAt = new Date(Math.min(time(run.spec.deadlineAt), Math.max(time(lease.expiresAt), time(now) + request.durationMs))).toISOString()
      this.db.prepare('UPDATE ios_ledger_leases SET data=? WHERE device_id=? AND attempt_id=?')
        .run(JSON.stringify(lease), lease.deviceId, attemptId)
      return structuredClone(lease)
    })
  }
  private releaseIdle(run: IosRunSnapshot, proof: IosIdleProof | null, now: string): void {
    const lease = this.readLease(run.spec.deviceId)
    if (!lease) return
    if (lease.attemptId !== run.currentAttemptId) throw new Error('FENCING_MISMATCH')
    if (!proof || proof.noActiveOperations !== true || proof.attemptId !== lease.attemptId
      || proof.leaseId !== lease.leaseId || proof.fencingToken !== lease.fencingToken) throw new Error('IDLE_NOT_CONFIRMED')
    const age = time(now) - time(proof.observedAt)
    if (age < 0 || age > 5_000 || time(proof.observedAt) < time(this.readAttempt(lease.attemptId)!.manifest.manifest.createdAt)) throw new Error('IDLE_NOT_CONFIRMED')
    this.db.prepare('DELETE FROM ios_ledger_leases WHERE device_id=? AND attempt_id=?').run(lease.deviceId, lease.attemptId)
  }
  wait(runId: string, expectedAttemptId: string | null, request: IosWaitRequest): IosRunSnapshot {
    return this.transaction(now => {
      const run = this.requireRun(runId)
      if (run.currentAttemptId !== expectedAttemptId) throw new Error('FENCING_MISMATCH')
      if (run.lifecycle === 'finished') throw new Error('RUN_TERMINAL')
      if (time(now) >= time(run.spec.deadlineAt) || (run.waiting && time(now) >= time(run.waiting.deadlineAt))) throw new Error('WAIT_TIMEOUT')
      if (!['pairing', 'developer_mode', 'unlock', 'trust', 'reconnect'].includes(request.reason)
        || !Number.isSafeInteger(request.budgetMs) || request.budgetMs <= 0
        || !Number.isSafeInteger(request.pollIntervalMs) || request.pollIntervalMs <= 0) throw new Error('INVALID_WAIT')
      // No database state changes before the scoped, fresh idle assertion is validated.
      this.releaseIdle(run, request.idle, now)
      if (run.currentAttemptId) {
        const attempt = this.readAttempt(run.currentAttemptId)!
        if (attempt.status === 'running') {
          attempt.status = 'interrupted'
          this.saveAttempt(attempt)
        }
      }
      const deadlineAt = run.waiting?.deadlineAt ?? new Date(Math.min(time(run.spec.deadlineAt), time(now) + request.budgetMs)).toISOString()
      run.waiting = { reason: request.reason, since: run.waiting?.since ?? now, deadlineAt,
        nextCheckAt: new Date(Math.min(time(deadlineAt), time(now) + request.pollIntervalMs)).toISOString() }
      run.lifecycle = 'waiting'
      this.saveRun(run)
      return structuredClone(run)
    })
  }
  acknowledgeIdle(runId: string, proof: IosIdleProof): void {
    this.transaction(now => {
      const run = this.requireRun(runId)
      if (run.lifecycle === 'running') throw new Error('RUN_STILL_ACTIVE')
      if (run.currentAttemptId !== proof.attemptId) throw new Error('FENCING_MISMATCH')
      this.releaseIdle(run, proof, now)
    })
  }
  readTaskRuns(taskId: string): IosRunSnapshot[] {
    return this.db.prepare('SELECT data FROM ios_ledger_runs WHERE task_id=? ORDER BY run_id').all(taskId)
      .map(row => JSON.parse(String(row.data)) as IosRunSnapshot)
  }
  cancelTask(taskId: string): void {
    this.transaction(now => {
      const task = this.db.prepare('SELECT task_id FROM ios_ledger_tasks WHERE task_id=?').get(taskId)
      if (!task) throw new Error('TASK_NOT_FOUND')
      this.db.prepare('UPDATE ios_ledger_tasks SET cancelled_at=COALESCE(cancelled_at,?) WHERE task_id=?').run(now, taskId)
      const rows = this.db.prepare('SELECT data FROM ios_ledger_runs WHERE task_id=?').all(taskId)
      for (const row of rows) {
        const run = JSON.parse(String(row.data)) as IosRunSnapshot
        if (run.lifecycle === 'finished') continue
        run.lifecycle = 'finished'
        run.conclusion = time(now) >= time(run.spec.deadlineAt)
          || (run.waiting !== null && time(now) >= time(run.waiting.deadlineAt)) ? 'timed_out' : 'cancelled'
        run.waiting = null
        if (run.currentAttemptId) {
          const attempt = this.readAttempt(run.currentAttemptId)!
          if (attempt.status === 'running') {
            attempt.status = run.conclusion
            this.saveAttempt(attempt)
          }
        }
        this.saveRun(run)
        // Durable cancellation intent cannot prove device cleanup. Keep reservation.
      }
    })
  }
  /** Explicit reconciliation, not a background worker. Live leases survive restart unchanged. */
  recover(): void {
    this.transaction(now => {
      for (const row of this.db.prepare('SELECT data FROM ios_ledger_runs').all()) {
        const run = JSON.parse(String(row.data)) as IosRunSnapshot
        if (run.lifecycle === 'finished') continue
        const expired = time(now) >= time(run.spec.deadlineAt)
          || (run.waiting !== null && time(now) >= time(run.waiting.deadlineAt))
        const attempt = run.currentAttemptId ? this.readAttempt(run.currentAttemptId) : null
        if (expired) {
          run.lifecycle = 'finished'
          run.conclusion = 'timed_out'
          run.waiting = null
          if (attempt?.status === 'running') {
            attempt.status = 'timed_out'
            this.saveAttempt(attempt)
          }
          this.saveRun(run)
        } else if (run.lifecycle === 'running') {
          const lease = this.readLease(run.spec.deviceId)
          if (!lease || lease.attemptId !== run.currentAttemptId || time(now) >= time(lease.expiresAt)) {
            if (attempt?.status === 'running') {
              attempt.status = 'lease_expired'
              this.saveAttempt(attempt)
            }
            run.lifecycle = 'queued'
            this.saveRun(run)
            // Expiry fences off results, but reservation remains until physical idle is confirmed.
          }
        }
      }
    })
  }
  queue(spec: IosQueuedRun): IosRunSnapshot {
    return this.transaction(now => {
      // Strict validation and immutable clone via the previous phase's canonical contract.
      const frozen = createIosExecutionManifest({ ...spec, createdAt: now, attemptId: 'validation', leaseId: 'validation', fencingToken: 1 })
      const { taskId, deviceRunId, deviceId, deadlineAt, environment, videos } = frozen.manifest
      const normalized: IosQueuedRun = { taskId, deviceRunId, deviceId, deadlineAt, environment,
        videos: videos.map(({ taskVideoId, artifactId, inputSha256, sizeBytes, sequence }) => ({ taskVideoId, artifactId, inputSha256, sizeBytes, sequence })) }
      const taskIdentity = identity(normalized)
      const task = this.db.prepare('SELECT identity_json,cancelled_at FROM ios_ledger_tasks WHERE task_id=?').get(taskId)
      if (task?.cancelled_at) throw new Error('TASK_CANCELLED')
      if (task && task.identity_json !== taskIdentity) throw new Error('TASK_INPUT_CONFLICT')
      const existing = this.readRun(deviceRunId)
      if (existing) {
        if (JSON.stringify(existing.spec) !== JSON.stringify(normalized)) throw new Error('RUN_INPUT_CONFLICT')
        return existing
      }
      this.db.prepare('INSERT OR IGNORE INTO ios_ledger_tasks(task_id,identity_json) VALUES (?,?)').run(taskId, taskIdentity)
      const run: IosRunSnapshot = { spec: normalized, createdAt: now, lifecycle: 'queued', conclusion: null, currentAttemptId: null, waiting: null }
      this.db.prepare('INSERT INTO ios_ledger_runs(run_id,task_id,device_id,data) VALUES (?,?,?,?)')
        .run(deviceRunId, taskId, deviceId, JSON.stringify(run))
      return structuredClone(run)
    })
  }
}
