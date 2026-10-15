import type { IosDemoRunClaim, IosDemoRunEvidence, IosDemoRunRecord } from '../database/stores/ios-demo-sdk-run-store.js'
import { IosDemoSdkRunStore } from '../database/stores/ios-demo-sdk-run-store.js'
import type { IosDemoProcessObservation } from './ios-demo-process-control.js'
import { IosDeviceFence } from './ios-device-fence.js'

/** Trusted local Host port. No HTTP-supplied observations, PIDs, or evidence.
 * Launch must consume strict devicectl JSON, never human stdout/terminate-existing.
 * All methods must settle their children/transports before resolving/rejecting.
 * Not wired to a production Host yet; no formal manifest or SDK success claims.
 */
export interface IosRawDemoHost {
  observe(claim: IosDemoRunClaim, signal: AbortSignal): Promise<IosDemoProcessObservation>
  /** Full Documents root listing: ONLY the imported MP4, independently hash
   * verified, and no existing expected output. Return expected failure otherwise. */
  verifyBaseline(claim: IosDemoRunClaim, signal: AbortSignal): Promise<void>
  /** Capture must be ready before launch, then bind evidence to returned PID. */
  startCapture(claim: IosDemoRunClaim, signal: AbortSignal): Promise<void>
  launchOnce(claim: IosDemoRunClaim, signal: AbortSignal): Promise<number>
  /** Bounded read-only output collection. Does NOT imply SDK completion. */
  collect(claim: IosDemoRunClaim, processId: number, signal: AbortSignal): Promise<IosDemoRunEvidence>
  /** Stops ONLY host capture/tools; never stops/kills the phone App. */
  closeCapture(claim: IosDemoRunClaim): Promise<void>
}
function guard(signal: AbortSignal) { if (signal.aborted) throw new Error('IOS_DEMO_RUN_ABORTED') }
function failureCode(error: unknown) {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.message) ? error.message : 'IOS_DEMO_RUN_HOST_FAILED'
}
/** SQL admission before physical fence. A replay performs zero Host operations.
 * Failure keeps occupancy; no automatic recovery, retries, orphan adoption, or
 * forced application termination. App remaining open keeps waiting_for_exit.
 */
export class IosDemoSdkRunCoordinator {
  private readonly sessions = new Map<string, { claim: IosDemoRunClaim; settled: boolean; busy: boolean; installationUrl?: string }>()
  constructor(private readonly store: IosDemoSdkRunStore, private readonly fence: IosDeviceFence,
    private readonly host: IosRawDemoHost, private readonly ownerId: string,
    private readonly now: () => string = () => new Date().toISOString()) {}
  async run(request: { requestId: string; importId: string }, signal: AbortSignal): Promise<IosDemoRunRecord> {
    guard(signal)
    const reserved = this.store.reserve(request, this.ownerId)
    if (!reserved.claim) return reserved.record
    const claim = reserved.claim, session = { claim, settled: false, busy: true, installationUrl: undefined as string | undefined }
    this.sessions.set(claim.leaseId, session)
    try {
      await this.fence.runExclusive(claim, signal, async () => {
        const before = await this.observe(claim, signal)
        if (!before.demoProcessAbsent) throw new Error('IOS_DEMO_RUN_PROCESS_RUNNING')
        session.installationUrl = before.installationUrl
        await this.host.verifyBaseline(claim, signal)
        guard(signal)
        // Capture begins under occupancy; clean it up even when startup fails.
        try {
          await this.host.startCapture(claim, signal)
          const fresh = await this.observe(claim, signal)
          if (!fresh.demoProcessAbsent || fresh.installationUrl !== session.installationUrl) throw new Error('IOS_DEMO_RUN_PRELAUNCH_CHANGED')
          guard(signal)
          this.store.beginLaunch(claim) // Durable at-most-once intent before side effect.
          const pid = await this.host.launchOnce(claim, signal)
          guard(signal)
          this.store.recordLaunched(claim, pid)
          const evidence = await this.host.collect(claim, pid, signal)
          guard(signal)
          this.store.recordEvidence(claim, evidence)
        } finally { await this.host.closeCapture(claim) }
        guard(signal)
      })
      session.settled = true; session.busy = false
      // Completion is separate: a visible Demo is not idle and must not be killed.
      return await this.finishIfIdle(claim.leaseId, signal)
    } catch (error) {
      session.settled = true; session.busy = false
      try { this.store.requireRecovery(claim, failureCode(error)) }
      catch (storageError) { throw new AggregateError([error, storageError], 'IOS_DEMO_RUN_RECOVERY_PERSIST_FAILED') }
      throw error
    }
  }
  /** Same-instance explicit check; never resurrect a persisted owner after restart. */
  async finishIfIdle(runId: string, signal: AbortSignal): Promise<IosDemoRunRecord> {
    guard(signal)
    const session = this.sessions.get(runId)
    if (!session?.settled || session.busy) throw new Error('IOS_DEMO_RUN_SETTLEMENT_UNPROVEN')
    const { claim } = session
    if (this.store.get(runId).phase !== 'waiting_for_exit') throw new Error('IOS_DEMO_RUN_RELEASE_NOT_ALLOWED')
    session.busy = true
    try {
      const observation = await this.fence.runExclusive(claim, signal, async () => {
        const fresh = await this.observe(claim, signal)
        if (fresh.installationUrl !== session.installationUrl) throw new Error('IOS_DEMO_RUN_APPLICATION_CHANGED')
        return fresh
      })
      guard(signal)
      if (!observation.demoProcessAbsent) return this.store.get(runId)
      this.store.beginRelease(claim, { ...claim, observedAt: observation.observedAt,
        applicationStopped: true, noActiveOperations: true })
      await this.fence.releaseAfterIdle(claim)
      // No cancellation gap between physical unlock and durable completion.
      const record = this.store.completeAfterFenceRelease(claim)
      this.sessions.delete(runId)
      return record
    } catch (error) {
      try { this.store.requireRecovery(claim, failureCode(error)) }
      catch (storageError) { throw new AggregateError([error, storageError], 'IOS_DEMO_RUN_RECOVERY_PERSIST_FAILED') }
      throw error
    } finally { session.busy = false }
  }
  private async observe(claim: IosDemoRunClaim, signal: AbortSignal) {
    guard(signal); this.fence.assertHeld(claim)
    const result = await this.host.observe(claim, signal)
    guard(signal)
    const at = Date.parse(this.now()), ms = Date.parse(result.observedAt), age = at - ms
    if (!Number.isFinite(at) || !Number.isFinite(ms) || age < 0 || age > 5000
      || new Date(ms).toISOString() !== result.observedAt
      || Object.keys(this.store.application).some(k => result.target[k as keyof typeof result.target] !== claim.application[k as keyof typeof claim.application])
      || !result.installationUrl || !Array.isArray(result.processIds)
      || result.processIds.some(pid => !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff)
      || new Set(result.processIds).size !== result.processIds.length
      || result.demoProcessAbsent !== (result.processIds.length === 0)) throw new Error('IOS_DEMO_RUN_OBSERVATION_INVALID')
    return result
  }
}
