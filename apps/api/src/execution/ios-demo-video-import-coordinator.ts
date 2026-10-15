import type { IosDemoImportClaim, IosDemoImportRecord, IosDemoVideoImportStore } from '../database/stores/ios-demo-video-import-store.js'
import type { ProcessRunner } from '../process.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosDeviceOperationError } from './ios-device-client.js'
import { IosDeviceFence } from './ios-device-fence.js'
import { IosDemoProcessControl, type IosDemoProcessTarget } from './ios-demo-process-control.js'
import { IosDemoVideoImportSnapshot } from './ios-demo-video-import-snapshot.js'

export interface IosDemoVideoImportCoordinatorOptions {
  readonly store: IosDemoVideoImportStore
  readonly fence: IosDeviceFence
  readonly runner: ProcessRunner
  /** Administrator-owned installed-app identity; never browser-provided.
   * The process adapter independently queries this exact installation. This is
   * not a signature/protocol attestation or a full execution admission. */
  readonly binding: { readonly deviceId: string; readonly application: IosDemoProcessTarget }
  readonly afc: { readonly afcPythonPath: string; readonly afcToolPath: string }
  readonly artifactsRoot: string
  readonly scratchRoot: string
  readonly ownerId: string
  readonly now?: () => string
}
interface ImportSession {
  settled: boolean
  recovering: boolean
  installationUrl?: string
}
function guard(signal: AbortSignal) {
  if (signal.aborted) throw new Error('IOS_DEMO_IMPORT_ABORTED')
}
function failureCode(error: unknown) {
  const message = error instanceof IosDeviceOperationError ? error.code : error instanceof Error ? error.message : String(error)
  return /^[A-Z][A-Z0-9_]{0,95}$/.test(message) ? message : 'IOS_DEMO_IMPORT_FAILED'
}

/** One trusted Host entry for file-only imports into an already installed Demo.
 * Composes the real CLI adapters with SQL admission + the shared physical fence.
 * No launch, terminate, signing, pairing, trust bypass or SDK result mutation.
 * Failed operations retain durable ownership; there is no automatic retry or
 * unsafe release. HTTP admission is mediated by the file-only Host service. */
export class IosDemoVideoImportCoordinator {
  private readonly sessions = new Map<string, ImportSession>()
  private readonly process: IosDemoProcessControl
  private readonly afc: IosAfcClient
  private readonly snapshots: IosDemoVideoImportSnapshot
  private readonly deviceId: string
  private readonly ownerId: string
  private readonly now: () => string
  private readonly store: IosDemoVideoImportStore
  private readonly fence: IosDeviceFence

  constructor(options: IosDemoVideoImportCoordinatorOptions) {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(options.ownerId) || !options.binding.deviceId) throw new Error('IOS_DEMO_IMPORT_BINDING_INVALID')
    this.deviceId = options.binding.deviceId
    this.ownerId = options.ownerId
    this.now = options.now ?? (() => new Date().toISOString())
    this.store = options.store
    this.fence = options.fence
    this.process = new IosDemoProcessControl(options.binding.application, options.runner, this.now)
    this.afc = new IosAfcClient(options.runner, { ...options.afc }, this.process.target.udid, this.process.target.bundleId)
    this.snapshots = new IosDemoVideoImportSnapshot(options.artifactsRoot, options.scratchRoot)
  }
  /** Synchronous durable admission allows HTTP 202 to name the existing record.
   * Completion is Host-owned and MUST be awaited/tracked through shutdown. */
  start(input: { requestId: string; deviceId: string; videoArtifactId: string }, signal: AbortSignal): {
    record: IosDemoImportRecord; completion: Promise<IosDemoImportRecord>
  } {
    guard(signal)
    if (input.deviceId !== this.deviceId) throw new Error('IOS_DEMO_IMPORT_BINDING_MISMATCH')
    const reserved = this.store.reserve(input, this.ownerId)
    if (!reserved.claim) return { record: reserved.record, completion: Promise.resolve(reserved.record) }
    const session: ImportSession = { settled: false, recovering: false }
    this.sessions.set(reserved.claim.leaseId, session)
    const completion = this.execute(reserved.claim, signal, session).then(record => {
      this.sessions.delete(record.id)
      return record
    }).finally(() => { session.settled = true })
    return { record: reserved.record, completion }
  }
  async run(input: { requestId: string; deviceId: string; videoArtifactId: string }, signal: AbortSignal): Promise<IosDemoImportRecord> {
    return this.start(input, signal).completion
  }
  private async execute(claim: IosDemoImportClaim, signal: AbortSignal, session: ImportSession): Promise<IosDemoImportRecord> {
    try {
      if (claim.target.udid !== this.process.target.udid || claim.target.bundleId !== this.process.target.bundleId) throw new Error('IOS_DEMO_IMPORT_BINDING_MISMATCH')
      await this.fence.runExclusive(claim, signal, async () => {
        // Fully verify source before any phone command. AFC gets a private
        // bounded snapshot, never the mutable artifact storage path.
        const localPath = await this.snapshots.create(claim, signal)
        const before = await this.observe(claim, signal)
        session.installationUrl = before.installationUrl
        if (!before.demoProcessAbsent) throw new Error('IOS_DEMO_IMPORT_PROCESS_RUNNING')
        this.store.beginTransfer(claim)
        const receipt = await this.afc.uploadDemoVideoVerified({ localPath, uploadId: claim.leaseId,
          sha256: claim.source.sha256, byteLength: claim.source.byteLength }, signal)
        guard(signal)
        this.store.recordVerified(claim, receipt)
        await this.snapshots.removeAfterTransfer(claim, signal)
        // Await the bounded runner, never race cancellation against the upload.
        // Only its successful settlement permits a new observation; failure
        // retains ownership even if process termination/idle is uncertain.
        const after = await this.observe(claim, signal)
        if (after.installationUrl !== before.installationUrl) throw new Error('IOS_DEMO_IMPORT_APPLICATION_CHANGED')
        if (!after.demoProcessAbsent) throw new Error('IOS_DEMO_IMPORT_PROCESS_RESTARTED')
        this.store.beginRelease(claim, { leaseId: claim.leaseId, ownerId: claim.ownerId, fencingToken: claim.fencingToken,
          target: { ...claim.target }, observedAt: after.observedAt, noActiveOperations: true, applicationStopped: true })
      })
      guard(signal)
      // Outside runExclusive: release waits for the fenced callback to settle.
      // SQL stays occupied through removal of the physical fence.
      await this.fence.releaseAfterIdle(claim)
      return this.store.completeAfterFenceRelease(claim)
    } catch (error) {
      try { this.store.requireRecovery(claim, failureCode(error)) }
      catch (storageError) { throw new AggregateError([error, storageError], 'IOS_DEMO_IMPORT_RECOVERY_PERSIST_FAILED') }
      throw error
    }
  }
  /** Explicit trusted Host action, not an HTTP/browser unlock. Only this
   * coordinator can prove settlement of its original operation. A new instance
   * (including after restart with the same owner string) MUST refuse takeover.
   * No upload, delete, launch, terminate or receipt promotion occurs here. */
  async recover(importId: string, signal: AbortSignal): Promise<IosDemoImportRecord> {
    guard(signal)
    const session = this.sessions.get(importId)
    if (!session?.settled) throw new Error('IOS_DEMO_IMPORT_SETTLEMENT_UNPROVEN')
    if (session.recovering) throw new Error('IOS_DEMO_IMPORT_RECOVERY_BUSY')
    const claim = this.store.recoveryClaim(importId, this.ownerId)
    if (claim.target.udid !== this.process.target.udid || claim.target.bundleId !== this.process.target.bundleId
      || this.store.get(importId).deviceId !== this.deviceId) throw new Error('IOS_DEMO_IMPORT_BINDING_MISMATCH')
    session.recovering = true
    try {
      // If acquisition originally failed, or physical release succeeded but SQL
      // completion failed, atomically acquire a NEW fence. Never adopt a disk
      // lock, even if its owner.json looks identical to this claim.
      try { this.fence.assertHeld(claim) }
      catch { await this.fence.runExclusive(claim, signal, async () => undefined) }
      await this.fence.recoverAfterIdle(claim, signal, async () => {
        const observation = await this.observe(claim, signal)
        if (!observation.demoProcessAbsent) throw new Error('IOS_DEMO_IMPORT_PROCESS_RUNNING')
        if (session.installationUrl && observation.installationUrl !== session.installationUrl) throw new Error('IOS_DEMO_IMPORT_APPLICATION_CHANGED')
        this.store.beginRecoveryRelease(claim, { leaseId: claim.leaseId, ownerId: claim.ownerId, fencingToken: claim.fencingToken,
          target: { ...claim.target }, observedAt: observation.observedAt, noActiveOperations: true, applicationStopped: true })
      })
      // Once the physical fence is gone, persist terminal recovery even when a
      // cancellation arrives. SQL admission stays held if this write fails.
      const result = this.store.completeRecoveryAfterFenceRelease(claim)
      this.sessions.delete(importId)
      return result
    } catch (error) {
      try { this.store.requireRecovery(claim, failureCode(error)) }
      catch (storageError) { throw new AggregateError([error, storageError], 'IOS_DEMO_IMPORT_RECOVERY_PERSIST_FAILED') }
      throw error
    } finally { session.recovering = false }
  }
  private async observe(claim: IosDemoImportClaim, signal: AbortSignal) {
    guard(signal)
    this.fence.assertHeld(claim)
    const observation = await this.process.observe(signal)
    guard(signal)
    const age = Date.parse(this.now()) - Date.parse(observation.observedAt)
    if (!Number.isFinite(age) || age < 0 || age > 5_000 || observation.target.udid !== claim.target.udid
      || observation.target.bundleId !== claim.target.bundleId) throw new Error('IOS_DEMO_IMPORT_PROCESS_OBSERVATION_INVALID')
    return observation
  }
}
