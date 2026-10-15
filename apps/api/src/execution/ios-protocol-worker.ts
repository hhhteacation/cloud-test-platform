import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FrozenIosManifest } from './ios-result-contract.js'
import type { IosResultFiles } from './ios-result-files.js'
import type { IosExecutionLedger, IosRunSnapshot, IosClaimRequest, IosIdleProof, IosAttemptSnapshot, IosWaitingReason } from './ios-execution-ledger.js'

/** Operator-registered protocol transport. Demo output/UI flags cannot supply readiness or idle proof. */
export interface IosProtocolDeviceAdapter {
  ready(run: IosRunSnapshot, signal: AbortSignal): Promise<IosClaimRequest['ready'] & { waitingReason?: IosWaitingReason }>
  start(manifest: FrozenIosManifest, signal: AbortSignal): Promise<void>
  stop(manifest: FrozenIosManifest, signal: AbortSignal): Promise<IosIdleProof>
  /** Optional remote snapshot import. Existing local-only adapters retain their collect behavior. */
  collectOutputs?(manifest: FrozenIosManifest, taskVideoId: string, signal: AbortSignal): Promise<{ status: 'pending' | 'imported' }>
}
export interface IosProtocolWorkerOptions {
  ledger: IosExecutionLedger
  files: IosResultFiles
  adapter: IosProtocolDeviceAdapter
  runnerNodeId: string
  leaseDurationMs: number
  operationTimeoutMs: number
}

/** Experimental integration only: no dispatcher, production DB/config, signing or device CLI imports. */
export class IosProtocolWorker {
  private readonly active = new Map<string, { controller: AbortController; settled: Promise<void> }>()
  private readonly polls = new Set<string>()
  private readonly collections = new Map<string, { controller: AbortController; settled: Promise<void> }>()
  private readonly stops = new Map<string, { controller: AbortController; operation: Promise<IosIdleProof>; settled: boolean }>()
  private readonly cleanups = new Map<string, Promise<void>>()
  private async bounded<T>(promise: Promise<T>, controller?: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller?.abort(); reject(new Error('ADAPTER_TIMEOUT')) }, this.options.operationTimeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }
  constructor(private readonly options: IosProtocolWorkerOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(options.runnerNodeId)
      || !Number.isSafeInteger(options.leaseDurationMs) || options.leaseDurationMs <= 0
      || !Number.isSafeInteger(options.operationTimeoutMs) || options.operationTimeoutMs <= 0 || options.operationTimeoutMs > 60_000) throw new Error('INVALID_WORKER_POLICY')
  }
  private owned(runId: string, attemptId?: string): IosAttemptSnapshot {
    const run = this.options.ledger.readRun(runId)
    const attempt = this.options.ledger.readAttempt(attemptId ?? run?.currentAttemptId ?? '')
    if (!run || !attempt || attempt.deviceRunId !== runId || run.currentAttemptId !== attempt.attemptId) throw new Error('FENCING_MISMATCH')
    if (attempt.runnerNodeId !== this.options.runnerNodeId) throw new Error('RUNNER_OWNER_MISMATCH')
    return attempt
  }
  async start(runId: string): Promise<IosAttemptSnapshot> {
    const run = this.options.ledger.readRun(runId)
    if (!run) throw new Error('RUN_NOT_FOUND')
    const readiness = new AbortController()
    const ready = await this.bounded(this.options.adapter.ready(run, readiness.signal), readiness)
    if (ready.status !== 'ready' && ready.waitingReason && ready.deviceId === run.spec.deviceId
      && ready.applicationSha256 === run.spec.environment.application.sha256
      && ready.protocol.id === run.spec.environment.protocol.id && ready.protocol.version === run.spec.environment.protocol.version) {
      if (run.waiting) {
        // The ledger's clock is authoritative; use claim to reject an early/expired poll before any new wait.
        // Not-ready claim cannot acquire a lease.
        try { this.options.ledger.claim(runId, { attemptId: randomUUID(), leaseId: randomUUID(),
          durationMs: this.options.leaseDurationMs, runnerNodeId: this.options.runnerNodeId, ready }) }
        catch (error) { if (!(error instanceof Error) || error.message !== 'READINESS_NOT_CONFIRMED') throw error }
      }
      this.options.ledger.wait(runId, run.currentAttemptId, { reason: ready.waitingReason,
        budgetMs: 180_000, pollIntervalMs: 2_000, idle: null })
      throw new Error('READINESS_WAITING')
    }
    const attempt = this.options.ledger.claim(runId, { attemptId: randomUUID(), leaseId: randomUUID(),
      runnerNodeId: this.options.runnerNodeId, durationMs: this.options.leaseDurationMs, ready })
    const controller = new AbortController()
    // Register before invoking the adapter so cancellation can abort/await the actual start I/O.
    const operation = Promise.resolve().then(() => this.options.adapter.start(attempt.manifest, controller.signal))
    const settled = operation.then(() => undefined, () => undefined)
    const entry = { controller, settled }
    this.active.set(attempt.attemptId, entry)
    void settled.then(() => { if (this.active.get(attempt.attemptId) === entry) this.active.delete(attempt.attemptId) })
    await this.bounded(operation, controller)
    const current = this.options.ledger.readRun(runId)
    if (controller.signal.aborted || current?.lifecycle !== 'running' || current.currentAttemptId !== attempt.attemptId) throw new Error('START_INTERRUPTED')
    return attempt
  }
  renew(runId: string, attemptId: string) {
    const attempt = this.owned(runId, attemptId)
    const m = attempt.manifest.manifest
    return this.options.ledger.renew(runId, attemptId, { runnerNodeId: this.options.runnerNodeId,
      leaseId: m.leaseId, fencingToken: m.fencingToken, durationMs: this.options.leaseDurationMs })
  }
  async collect(runId: string, attemptId: string, taskVideoId: string) {
    const attempt = this.owned(runId, attemptId)
    const read = await this.options.files.read(attempt.manifest, taskVideoId)
    if (read.status === 'pending') return read
    return this.options.ledger.accept(runId, attemptId,
      read.status === 'complete' ? read.input : { observationFailed: true }, this.options.runnerNodeId)
  }
  /** Register one remote import as a tracked operation; abort is not settlement/idle proof. */
  private registerCollection(runId: string, attemptId: string, taskVideoId: string, signal: AbortSignal) {
    const attempt = this.owned(runId, attemptId)
    if (signal.aborted) throw new Error('COLLECTION_ABORTED')
    if (!attempt.manifest.manifest.videos.some(video => video.taskVideoId === taskVideoId)) throw new Error('VIDEO_NOT_FOUND')
    if (this.collections.has(attemptId)) throw new Error('COLLECTION_BUSY')
    if (!this.options.adapter.collectOutputs) throw new Error('REMOTE_COLLECTION_UNSUPPORTED')
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    const operation = Promise.resolve().then(async () => {
      if (controller.signal.aborted) throw new Error('COLLECTION_ABORTED')
      await this.options.adapter.collectOutputs!(attempt.manifest, taskVideoId, controller.signal)
      if (controller.signal.aborted) throw new Error('COLLECTION_ABORTED')
      const read = await this.options.files.read(attempt.manifest, taskVideoId)
      if (controller.signal.aborted) throw new Error('COLLECTION_ABORTED')
      if (read.status === 'pending') return read
      return this.options.ledger.accept(runId, attemptId,
        read.status === 'complete' ? read.input : { observationFailed: true }, this.options.runnerNodeId)
    })
    const settled = operation.then(() => undefined, () => undefined)
    const entry = { controller, settled }
    this.collections.set(attemptId, entry)
    void settled.then(() => {
      signal.removeEventListener('abort', abort)
      if (this.collections.get(attemptId) === entry) this.collections.delete(attemptId)
    })
    return { operation, controller }
  }
  /** Import and evaluate under the same tracked operation; abort is not settlement/idle proof. */
  async collectFromDevice(runId: string, attemptId: string, taskVideoId: string, signal: AbortSignal) {
    const { operation, controller } = this.registerCollection(runId, attemptId, taskVideoId, signal)
    return this.bounded(operation, controller)
  }
  /** Bounded caller-owned polling, not a daemon. Never releases a physical reservation implicitly. */
  async pollAttempt(runId: string, attemptId: string, options: { signal: AbortSignal; intervalMs: number; budgetMs: number }) {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || options.intervalMs > 60_000
      || !Number.isSafeInteger(options.budgetMs) || options.budgetMs < 1 || options.budgetMs > 86_400_000) throw new Error('INVALID_COLLECTION_POLICY')
    const attempt = this.owned(runId, attemptId)
    if (this.polls.has(attemptId)) throw new Error('POLL_BUSY')
    if (options.signal.aborted) throw new Error('COLLECTION_ABORTED')
    if (!this.options.adapter.collectOutputs) throw new Error('REMOTE_COLLECTION_UNSUPPORTED')
    this.polls.add(attemptId)
    const controller = new AbortController()
    let failure: Error | undefined
    let rejectStop!: (error: Error) => void
    const stop = new Promise<never>((_resolve, reject) => { rejectStop = reject })
    // Initial renewal can fail before the first race attaches a rejection handler.
    void stop.catch(() => undefined)
    const abort = () => {
      failure ??= new Error('COLLECTION_ABORTED')
      controller.abort()
      rejectStop(failure)
    }
    options.signal.addEventListener('abort', abort, { once: true })
    const budget = setTimeout(() => {
      failure ??= new Error('COLLECTION_BUDGET_EXHAUSTED')
      controller.abort()
      rejectStop(failure)
    }, options.budgetMs)
    const heartbeat = () => {
      if (controller.signal.aborted) return
      try {
        const run = this.options.ledger.readRun(runId)
        if (run?.lifecycle === 'finished') return
        this.renew(runId, attemptId)
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error('LEASE_RENEWAL_FAILED')
        controller.abort()
        rejectStop(failure)
      }
    }
    const renewal = setInterval(heartbeat, Math.max(1, Math.floor(this.options.leaseDurationMs / 3)))
    try {
      const poll = async () => {
        heartbeat()
        while (true) {
          if (controller.signal.aborted) throw failure ?? new Error('COLLECTION_ABORTED')
          const run = this.options.ledger.readRun(runId)!
          if (run.lifecycle === 'finished') return { status: 'finished' as const, conclusion: run.conclusion }
          const accepted = new Set(this.options.ledger.readResults(attemptId).map(result => result.taskVideoId))
          const video = attempt.manifest.manifest.videos.find(entry => !accepted.has(entry.taskVideoId))
          if (!video) throw new Error('COLLECTION_STATE_INVALID')
          const collection = this.registerCollection(runId, attemptId, video.taskVideoId, controller.signal)
          const collected = await this.bounded(collection.operation, collection.controller)
          if (controller.signal.aborted) throw failure ?? new Error('COLLECTION_ABORTED')
          if ('decision' in collected && collected.decision === 'reject') throw new Error(collected.code)
          if ('status' in collected && collected.status === 'pending') {
            await sleep(options.intervalMs, undefined, { signal: controller.signal })
          }
        }
      }
      // Race the whole poll only once: registering stop handlers per iteration would
      // accumulate them for the duration of a long poll. The tracked import remains
      // busy until real settlement, even after this caller's budget/abort returns.
      return await Promise.race([poll(), stop])
    } catch (error) {
      throw failure ?? error
    } finally {
      clearInterval(renewal); clearTimeout(budget)
      options.signal.removeEventListener('abort', abort)
      controller.abort()
      // A timed-out underlying import may still be running: collections retains its busy guard.
      this.polls.delete(attemptId)
    }
  }
  async cancelTask(taskId: string): Promise<{ runId: string; status: 'idle' | 'reserved' | 'no_attempt'; code?: string }[]> {
    // Cancellation intent is durable before any stop/cleanup I/O.
    this.options.ledger.cancelTask(taskId)
    const runs = this.options.ledger.readTaskRuns(taskId)
    // Fan out abort intent before awaiting one device; another device must not keep starting meanwhile.
    for (const run of runs) {
      const attempt = run.currentAttemptId ? this.options.ledger.readAttempt(run.currentAttemptId) : null
      if (attempt?.runnerNodeId === this.options.runnerNodeId) {
        this.active.get(attempt.attemptId)?.controller.abort()
        this.collections.get(attempt.attemptId)?.controller.abort()
      }
    }
    const results: { runId: string; status: 'idle' | 'reserved' | 'no_attempt'; code?: string }[] = []
    for (const run of runs) {
      if (!run.currentAttemptId) { results.push({ runId: run.spec.deviceRunId, status: 'no_attempt' }); continue }
      try {
        await this.cleanup(run.spec.deviceRunId)
        results.push({ runId: run.spec.deviceRunId, status: 'idle' })
      } catch (error) {
        results.push({ runId: run.spec.deviceRunId, status: 'reserved', code: error instanceof Error ? error.message : 'CLEANUP_FAILED' })
      }
    }
    return results
  }
  async cleanup(runId: string): Promise<void> {
    const attempt = this.owned(runId)
    const existing = this.cleanups.get(attempt.attemptId)
    if (existing) return existing
    const operation = this.cleanupAttempt(runId, attempt)
    this.cleanups.set(attempt.attemptId, operation)
    try { await operation } finally { this.cleanups.delete(attempt.attemptId) }
  }
  private async cleanupAttempt(runId: string, attempt: IosAttemptSnapshot): Promise<void> {
    const run = this.options.ledger.readRun(runId)!
    if (run.lifecycle === 'running') throw new Error('RUN_STILL_ACTIVE')
    const lease = this.options.ledger.readLease(run.spec.deviceId)
    if (!lease) return
    if (lease.attemptId !== attempt.attemptId || lease.leaseId !== attempt.manifest.manifest.leaseId
      || lease.fencingToken !== attempt.manifest.manifest.fencingToken) throw new Error('FENCING_MISMATCH')
    const active = this.active.get(attempt.attemptId)
    if (active) {
      active.controller.abort()
      // Aborting is not idle proof. An uncooperative in-flight operation leaves reservation quarantined.
      await this.bounded(active.settled)
    }
    const collecting = this.collections.get(attempt.attemptId)
    if (collecting) {
      collecting.controller.abort()
      await this.bounded(collecting.settled)
    }
    let stop = this.stops.get(attempt.attemptId)
    if (!stop) {
      const controller = new AbortController()
      const operation = Promise.resolve().then(() => this.options.adapter.stop(attempt.manifest, controller.signal))
      stop = { controller, operation, settled: false }
      const entry = stop
      void operation.then(() => { entry.settled = true }, () => { entry.settled = true })
      this.stops.set(attempt.attemptId, stop)
    }
    try {
      const proof = await this.bounded(stop.operation, stop.controller)
      this.options.ledger.acknowledgeIdle(runId, proof)
      this.stops.delete(attempt.attemptId)
    } catch (error) {
      // Timeout is not settlement. Retain a pending stop and never overlap it with a retry.
      if (stop.settled) this.stops.delete(attempt.attemptId)
      throw error
    }
  }
}
