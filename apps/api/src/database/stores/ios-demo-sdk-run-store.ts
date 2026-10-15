import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { IosDeviceFenceIdentity } from '../../execution/ios-device-fence.js'
import type { IosDemoProcessTarget } from '../../execution/ios-demo-process-control.js'
import { asNumber, asString, type Row } from './shared.js'

export type IosDemoRunPhase = 'reserved' | 'launch_requested' | 'running' | 'waiting_for_exit' | 'releasing' | 'completed' | 'recovery_required'
export interface IosDemoRunClaim extends IosDeviceFenceIdentity {
  readonly importId: string
  readonly deviceId: string
  readonly application: Readonly<IosDemoProcessTarget>
  readonly input: { readonly remotePath: string; readonly byteLength: number; readonly sha256: string }
}
/** Observations only: neither an output candidate nor raw log capture proves SDK success. */
export interface IosDemoRunEvidence {
  readonly sdkSuccessProven: false
  readonly output: { readonly status: 'output_not_observed' } | {
    readonly status: 'output_candidate'; readonly remotePath: string; readonly byteLength: number; readonly sha256: string
  }
  readonly logs: { readonly status: 'unavailable' } | {
    readonly status: 'captured'; readonly processId: number; readonly byteLength: number; readonly sha256: string
  }
}
export interface IosDemoRunIdleProof extends IosDeviceFenceIdentity {
  readonly application: Readonly<IosDemoProcessTarget>
  readonly observedAt: string
  readonly applicationStopped: boolean
  readonly noActiveOperations: boolean
}
export interface IosDemoRunRecord {
  id: string; requestId: string; importId: string; deviceId: string; phase: IosDemoRunPhase
  reservationHeld: boolean; sdkSuccessProven: false; processId: number | null
  evidence: IosDemoRunEvidence | null; failureCode: string | null
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
function fail(code: string): never { throw new Error(code) }
function sameApplication(a: Readonly<IosDemoProcessTarget>, b: Readonly<IosDemoProcessTarget>) {
  return ['udid', 'deviceIdentifier', 'bundleId', 'version', 'bundleVersion', 'executableName']
    .every(k => a[k as keyof IosDemoProcessTarget] === b[k as keyof IosDemoProcessTarget])
}
function validateApplication(a: Readonly<IosDemoProcessTarget>) {
  if (!/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(a.udid)
    || !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(a.deviceIdentifier)
    || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(a.bundleId)
    || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(a.executableName)
    || ![a.version, a.bundleVersion].every(v => typeof v === 'string' && v.length > 0 && v.length <= 128)) fail('IOS_DEMO_RUN_BINDING_INVALID')
}
/** Host-only authority; never accept claims/proofs from HTTP request bodies.
 * Completion denotes an idle, released acceptance run, NOT a passed SDK test.
 * Recovery deliberately has no release shortcut or restart adoption API.
 */
export class IosDemoSdkRunStore {
  readonly application: Readonly<IosDemoProcessTarget>
  constructor(private readonly db: DatabaseSync, application: IosDemoProcessTarget,
    private readonly now: () => string = () => new Date().toISOString()) {
    validateApplication(application)
    this.application = Object.freeze({ ...application })
  }
  private time() {
    const at = this.now(), ms = Date.parse(at)
    if (!Number.isFinite(ms) || new Date(ms).toISOString() !== at) fail('IOS_DEMO_RUN_CLOCK_INVALID')
    return at
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private row(id: string): Row {
    const row = this.db.prepare('SELECT * FROM ios_demo_sdk_runs WHERE run_id = ?').get(id) as Row | undefined
    if (!row) fail('IOS_DEMO_RUN_NOT_FOUND')
    return row
  }
  private claim(row: Row): IosDemoRunClaim {
    return Object.freeze({ leaseId: asString(row.run_id), targetKey: asString(row.target_key),
      ownerId: asString(row.owner_id), fencingToken: asNumber(row.fencing_token),
      importId: asString(row.import_id), deviceId: asString(row.device_id),
      application: Object.freeze(JSON.parse(asString(row.application_json)) as IosDemoProcessTarget),
      input: Object.freeze({ remotePath: asString(row.input_path), byteLength: asNumber(row.input_bytes), sha256: asString(row.input_sha256) }) })
  }
  private owned(claim: IosDemoRunClaim): Row {
    const row = this.row(claim.leaseId), saved = this.claim(row)
    if (row.completed_at !== null || claim.targetKey !== saved.targetKey || claim.ownerId !== saved.ownerId
      || claim.fencingToken !== saved.fencingToken || claim.importId !== saved.importId || claim.deviceId !== saved.deviceId
      || !sameApplication(claim.application, saved.application) || !sameApplication(saved.application, this.application)
      || claim.input.remotePath !== saved.input.remotePath || claim.input.byteLength !== saved.input.byteLength
      || claim.input.sha256 !== saved.input.sha256) fail('IOS_DEMO_RUN_OWNERSHIP_LOST')
    return row
  }
  /** Read-only local Host guard, not a new launch admission or recovery API.
   * Exact persisted claim and active phase must still match immediately before
   * side effects. Physical-fence ownership is checked separately by the Host. */
  assertHostOperation(claim: IosDemoRunClaim, phases: readonly IosDemoRunPhase[]): IosDemoRunPhase {
    const row = this.owned(claim), phase = asString(row.phase) as IosDemoRunPhase
    if (!phases.includes(phase) || !['reserved', 'launch_requested', 'running', 'waiting_for_exit'].includes(phase)) {
      fail('IOS_DEMO_RUN_HOST_PHASE_INVALID')
    }
    if ((phase === 'reserved' || phase === 'launch_requested')
      && Date.parse(this.time()) >= Date.parse(asString(row.deadline_at))) fail('IOS_DEMO_RUN_DEADLINE_EXPIRED')
    return phase
  }
  get(id: string): IosDemoRunRecord {
    const row = this.row(id)
    return { id: asString(row.run_id), requestId: asString(row.request_id), importId: asString(row.import_id),
      deviceId: asString(row.device_id), phase: asString(row.phase) as IosDemoRunPhase,
      reservationHeld: row.completed_at === null, sdkSuccessProven: false,
      processId: row.process_id === null ? null : asNumber(row.process_id),
      evidence: row.evidence_json === null ? null : JSON.parse(asString(row.evidence_json)) as IosDemoRunEvidence,
      failureCode: row.failure_code === null ? null : asString(row.failure_code) }
  }
  private event(id: string, phase: IosDemoRunPhase, at: string, failure: string | null = null) {
    this.db.prepare('INSERT INTO ios_demo_sdk_run_events (run_id, phase, created_at, failure_code) VALUES (?, ?, ?, ?)').run(id, phase, at, failure)
  }
  reserve(input: { requestId: string; importId: string }, ownerId: string): { record: IosDemoRunRecord; claim?: IosDemoRunClaim } {
    if (!uuid.test(input.requestId) || !uuid.test(input.importId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) fail('IOS_DEMO_RUN_REQUEST_INVALID')
    return this.transaction(() => {
      const replay = this.db.prepare('SELECT * FROM ios_demo_sdk_runs WHERE request_id = ?').get(input.requestId) as Row | undefined
      if (replay) {
        if (replay.import_id !== input.importId || !sameApplication(this.claim(replay).application, this.application)) fail('IOS_DEMO_RUN_REQUEST_CONFLICT')
        return { record: this.get(asString(replay.run_id)) } // No new claim, even for same owner.
      }
      const i = this.db.prepare('SELECT * FROM ios_demo_video_imports WHERE import_id = ?').get(input.importId) as Row | undefined
      if (!i || i.phase !== 'completed' || i.completed_at === null || i.receipt_json === null) fail('IOS_DEMO_RUN_IMPORT_NOT_VERIFIED')
      const d = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(asString(i.device_id)) as Row | undefined
      if (!d || d.platform !== 'ios' || !d.eligible || d.serial !== i.udid_snapshot
        || i.udid_snapshot !== this.application.udid || i.bundle_id !== this.application.bundleId) fail('IOS_DEMO_RUN_BINDING_MISMATCH')
      const receipt = JSON.parse(asString(i.receipt_json)) as Record<string, unknown>
      const receiptTarget = receipt.target as Record<string, unknown> | undefined
      if (!receiptTarget || receiptTarget.udid !== this.application.udid || receiptTarget.bundleId !== this.application.bundleId
        || receipt.remotePath !== i.remote_path || receipt.byteLength !== i.byte_length || receipt.sha256 !== i.sha256
        || i.remote_path !== `Documents/compat-upload-${input.importId}.mp4` || !digest.test(asString(i.sha256))
        || !Number.isSafeInteger(i.byte_length) || asNumber(i.byte_length) < 1 || asNumber(i.byte_length) > 268435456
        || i.target_key !== createHash('sha256').update(this.application.udid.toUpperCase()).digest('hex')) fail('IOS_DEMO_RUN_IMPORT_NOT_VERIFIED')
      const key = asString(i.target_key)
      if (this.db.prepare('SELECT 1 FROM ios_demo_sdk_runs WHERE target_key = ? AND completed_at IS NULL').get(key)) fail('IOS_DEMO_RUN_DEVICE_BUSY')
      const at = this.time(), id = randomUUID()
      this.db.prepare(`INSERT INTO ios_demo_sdk_run_fences (target_key, token) VALUES (?, 1)
        ON CONFLICT(target_key) DO UPDATE SET token = token + 1`).run(key)
      const token = asNumber(this.db.prepare('SELECT token FROM ios_demo_sdk_run_fences WHERE target_key = ?').get(key)!.token)
      this.db.prepare(`INSERT INTO ios_demo_sdk_runs (run_id, request_id, import_id, device_id, udid_snapshot,
        target_key, bundle_id, application_json, input_path, input_bytes, input_sha256, owner_id, fencing_token,
        phase, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`).run(
        id, input.requestId, input.importId, asString(i.device_id), this.application.udid, key, this.application.bundleId,
        JSON.stringify(this.application), asString(i.remote_path), asNumber(i.byte_length), asString(i.sha256), ownerId, token,
        new Date(Date.parse(at) + 300_000).toISOString(), at, at)
      this.event(id, 'reserved', at)
      return { record: this.get(id), claim: this.claim(this.row(id)) }
    })
  }
  private transition(claim: IosDemoRunClaim, from: IosDemoRunPhase, to: IosDemoRunPhase, extra: (row: Row, at: string) => void = () => {}) {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== from) fail('IOS_DEMO_RUN_TRANSITION_INVALID')
      extra(row, at)
      this.db.prepare('UPDATE ios_demo_sdk_runs SET phase = ?, updated_at = ? WHERE run_id = ?').run(to, at, claim.leaseId)
      this.event(claim.leaseId, to, at)
      return this.get(claim.leaseId)
    })
  }
  /** Commit launch intent BEFORE invoking devicectl. Unknown outcome may never retry. */
  beginLaunch(claim: IosDemoRunClaim) {
    return this.transition(claim, 'reserved', 'launch_requested', (row, at) => {
      if (Date.parse(at) >= Date.parse(asString(row.deadline_at))) fail('IOS_DEMO_RUN_DEADLINE_EXPIRED')
    })
  }
  recordLaunched(claim: IosDemoRunClaim, processId: number) {
    if (!Number.isSafeInteger(processId) || processId < 1 || processId > 0x7fffffff) fail('IOS_DEMO_RUN_PID_INVALID')
    return this.transition(claim, 'launch_requested', 'running', () => {
      this.db.prepare('UPDATE ios_demo_sdk_runs SET process_id = ? WHERE run_id = ?').run(processId, claim.leaseId)
    })
  }
  recordEvidence(claim: IosDemoRunClaim, evidence: IosDemoRunEvidence) {
    return this.transition(claim, 'running', 'waiting_for_exit', row => {
      if (evidence.sdkSuccessProven !== false) fail('IOS_DEMO_RUN_EVIDENCE_INVALID')
      const output = evidence.output, logs = evidence.logs
      if (output.status !== 'output_not_observed' && output.status !== 'output_candidate') fail('IOS_DEMO_RUN_EVIDENCE_INVALID')
      if (output.status === 'output_candidate' && (output.remotePath !== `Documents/output/output_compat-upload-${claim.importId}.mp4`
        || !Number.isSafeInteger(output.byteLength) || output.byteLength < 1 || output.byteLength > 268435456
        || !digest.test(output.sha256))) fail('IOS_DEMO_RUN_EVIDENCE_INVALID')
      if (logs.status !== 'unavailable' && logs.status !== 'captured') fail('IOS_DEMO_RUN_EVIDENCE_INVALID')
      if (logs.status === 'captured' && (logs.processId !== row.process_id || !digest.test(logs.sha256)
        || !Number.isSafeInteger(logs.byteLength) || logs.byteLength < 1 || logs.byteLength > 4 * 1024 * 1024)) fail('IOS_DEMO_RUN_EVIDENCE_INVALID')
      // Normalize, never persist arbitrary host/browser payload fields as conclusions.
      const normalized: IosDemoRunEvidence = { sdkSuccessProven: false,
        output: output.status === 'output_not_observed' ? { status: output.status } : {
          status: output.status, remotePath: output.remotePath, byteLength: output.byteLength, sha256: output.sha256 },
        logs: logs.status === 'unavailable' ? { status: logs.status } : {
          status: logs.status, processId: logs.processId, byteLength: logs.byteLength, sha256: logs.sha256 } }
      this.db.prepare('UPDATE ios_demo_sdk_runs SET evidence_json = ? WHERE run_id = ?').run(JSON.stringify(normalized), claim.leaseId)
    })
  }
  beginRelease(claim: IosDemoRunClaim, proof: IosDemoRunIdleProof) {
    return this.transition(claim, 'waiting_for_exit', 'releasing', (row, at) => {
      const ms = Date.parse(proof.observedAt), age = Date.parse(at) - ms
      if (proof.leaseId !== claim.leaseId || proof.targetKey !== claim.targetKey || proof.ownerId !== claim.ownerId
        || proof.fencingToken !== claim.fencingToken || !sameApplication(proof.application, claim.application)
        || proof.applicationStopped !== true || proof.noActiveOperations !== true || !Number.isFinite(ms)
        || new Date(ms).toISOString() !== proof.observedAt || age < 0 || age > 5000
        || ms < Date.parse(asString(row.updated_at))) fail('IOS_DEMO_RUN_IDLE_PROOF_INVALID')
      const normalized = { leaseId: claim.leaseId, targetKey: claim.targetKey, ownerId: claim.ownerId,
        fencingToken: claim.fencingToken, application: { ...claim.application }, observedAt: proof.observedAt,
        applicationStopped: true, noActiveOperations: true }
      this.db.prepare('UPDATE ios_demo_sdk_runs SET idle_proof_json = ? WHERE run_id = ?').run(JSON.stringify(normalized), claim.leaseId)
    })
  }
  /** Only after physical fence removal; occupancy remains if SQL completion fails. */
  completeAfterFenceRelease(claim: IosDemoRunClaim) {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'releasing') fail('IOS_DEMO_RUN_TRANSITION_INVALID')
      this.db.prepare("UPDATE ios_demo_sdk_runs SET phase = 'completed', completed_at = ?, updated_at = ? WHERE run_id = ?")
        .run(at, at, claim.leaseId)
      this.event(claim.leaseId, 'completed', at)
      return this.get(claim.leaseId)
    })
  }

  requireRecovery(claim: IosDemoRunClaim, failureCode: string) {
    if (!/^[A-Z][A-Z0-9_]{0,95}$/.test(failureCode)) fail('IOS_DEMO_RUN_FAILURE_INVALID')
    return this.transaction(() => {
      const row = this.owned(claim)
      if (row.phase === 'recovery_required') return this.get(claim.leaseId)
      const at = this.time()
      this.db.prepare("UPDATE ios_demo_sdk_runs SET phase = 'recovery_required', failure_code = ?, updated_at = ? WHERE run_id = ?").run(failureCode, at, claim.leaseId)
      this.event(claim.leaseId, 'recovery_required', at, failureCode)
      return this.get(claim.leaseId)
    })
  }
}
