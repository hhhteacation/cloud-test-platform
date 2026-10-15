import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { IosDemoVideoReceipt } from '../../execution/ios-afc-client.js'
import type { IosDeviceFenceIdentity } from '../../execution/ios-device-fence.js'
import { asNumber, asString, type Row } from './shared.js'

export type IosDemoImportPhase = 'reserved' | 'transferring' | 'verified' | 'releasing' | 'completed' | 'recovery_required' | 'recovery_releasing' | 'recovered'
export interface IosDemoImportRecord {
  id: string
  requestId: string
  deviceId: string
  artifactId: string
  originalName: string
  remotePath: string
  byteLength: number
  sha256: string
  phase: IosDemoImportPhase
  createdAt: string
  updatedAt: string
  deadlineAt: string
  completedAt?: string
  failureCode?: string
  reservationHeld: boolean
  recoveryRequired: boolean
  fileVerified: boolean
  events: Array<{ sequence: number; phase: IosDemoImportPhase; createdAt: string; failureCode?: string }>
}
/** Private host claim; never return UDID, source path or owner identity to a browser. */
export interface IosDemoImportClaim extends Readonly<IosDeviceFenceIdentity> {
  readonly target: { readonly udid: string; readonly bundleId: string }
  readonly artifactId: string
  /** Declared metadata only: the AFC helper must independently verify the file. */
  readonly source: { readonly localPath: string; readonly byteLength: number; readonly sha256: string }
}
/** Only a trusted host may produce this after its physical operations settle. */
export interface IosDemoImportIdleProof {
  readonly leaseId: string
  readonly ownerId: string
  readonly fencingToken: number
  readonly target: { readonly udid: string; readonly bundleId: string }
  readonly observedAt: string
  readonly noActiveOperations: boolean
  readonly applicationStopped: boolean
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
const udid = /^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/
const owner = /^[A-Za-z0-9._:-]{1,128}$/
const errorCode = /^[A-Z][A-Z0-9_]{0,95}$/
function fail(code: string): never { throw new Error(code) }
function iso(value: string) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

/**
 * Durable ownership and audit for file-only imports, not an SDK execution lease.
 * This module never contacts a phone or infers trust/write access from metadata.
 * Internal host callers must also hold the existing IosDeviceFence. Expiry,
 * restart and failures retain ownership; recovery never retries/deletes files.
 */
export class IosDemoVideoImportStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bundleId: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId) || bundleId.length > 255) fail('IOS_DEMO_IMPORT_BUNDLE_INVALID')
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = action(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private time() {
    const at = this.now()
    if (!iso(at)) fail('IOS_DEMO_IMPORT_CLOCK_INVALID')
    return at
  }
  private row(id: string): Row {
    const row = this.db.prepare('SELECT * FROM ios_demo_video_imports WHERE import_id = ?').get(id) as Row | undefined
    if (!row) fail('IOS_DEMO_IMPORT_NOT_FOUND')
    return row
  }
  private claim(row: Row): IosDemoImportClaim {
    return Object.freeze({
      targetKey: asString(row.target_key), leaseId: asString(row.import_id), ownerId: asString(row.owner_id), fencingToken: asNumber(row.fencing_token),
      target: Object.freeze({ udid: asString(row.udid_snapshot), bundleId: asString(row.bundle_id) }),
      artifactId: asString(row.artifact_id),
      source: Object.freeze({ localPath: asString(row.source_path), byteLength: asNumber(row.byte_length), sha256: asString(row.sha256) }),
    })
  }
  private owned(claim: IosDemoImportClaim): Row {
    const row = this.row(claim.leaseId)
    const persisted = this.claim(row)
    if (row.completed_at !== null || persisted.targetKey !== claim.targetKey || persisted.ownerId !== claim.ownerId
      || persisted.fencingToken !== claim.fencingToken || persisted.target.udid !== claim.target.udid
      || persisted.target.bundleId !== claim.target.bundleId || persisted.artifactId !== claim.artifactId
      || persisted.source.localPath !== claim.source.localPath || persisted.source.sha256 !== claim.source.sha256
      || persisted.source.byteLength !== claim.source.byteLength) fail('IOS_DEMO_IMPORT_OWNERSHIP_LOST')
    return row
  }
  private event(id: string, phase: IosDemoImportPhase, at: string, code?: string) {
    this.db.prepare('INSERT INTO ios_demo_video_import_events (import_id, phase, created_at, failure_code) VALUES (?, ?, ?, ?)')
      .run(id, phase, at, code ?? null)
  }
  get(id: string): IosDemoImportRecord {
    const row = this.row(id)
    const active = row.completed_at === null
    return {
      id, requestId: asString(row.request_id), deviceId: asString(row.device_id), artifactId: asString(row.artifact_id),
      originalName: asString(row.original_name), remotePath: asString(row.remote_path), byteLength: asNumber(row.byte_length), sha256: asString(row.sha256),
      phase: asString(row.phase) as IosDemoImportPhase, createdAt: asString(row.created_at), updatedAt: asString(row.updated_at), deadlineAt: asString(row.deadline_at),
      ...(row.completed_at ? { completedAt: asString(row.completed_at) } : {}), ...(row.failure_code ? { failureCode: asString(row.failure_code) } : {}),
      reservationHeld: active, recoveryRequired: active && (row.phase === 'recovery_required' || Date.parse(this.time()) >= Date.parse(asString(row.deadline_at))),
      fileVerified: row.receipt_json !== null,
      events: (this.db.prepare('SELECT * FROM ios_demo_video_import_events WHERE import_id = ? ORDER BY sequence').all(id) as Row[]).map(event => ({
        sequence: asNumber(event.sequence), phase: asString(event.phase) as IosDemoImportPhase, createdAt: asString(event.created_at),
        ...(event.failure_code ? { failureCode: asString(event.failure_code) } : {}),
      })),
    }
  }
  /** Bounded, redacted history. Reading never claims/restarts interrupted work. */
  list(): IosDemoImportRecord[] {
    return (this.db.prepare('SELECT import_id FROM ios_demo_video_imports ORDER BY created_at DESC, rowid DESC LIMIT 20').all() as Row[])
      .map(row => this.get(asString(row.import_id)))
  }
  /** Declared eligible resources only; actual file integrity is checked by Host. */
  videos(): Array<{ id: string; name: string; byteLength: number }> {
    return (this.db.prepare(`SELECT id, original_name, size_bytes FROM artifacts
      WHERE kind = 'video' AND mime_type = 'video/mp4' AND LOWER(original_name) LIKE '%.mp4'
        AND size_bytes BETWEEN 1 AND 268435456
      ORDER BY rowid DESC LIMIT 100`).all() as Row[]).map(row => ({
        id: asString(row.id), name: asString(row.original_name), byteLength: asNumber(row.size_bytes),
      }))
  }
  reserve(input: { requestId: string; deviceId: string; videoArtifactId: string }, ownerId: string): { record: IosDemoImportRecord; claim?: IosDemoImportClaim } {
    if (!uuid.test(input.requestId) || !owner.test(ownerId) || typeof input.deviceId !== 'string' || !input.deviceId
      || typeof input.videoArtifactId !== 'string' || !input.videoArtifactId) fail('IOS_DEMO_IMPORT_REQUEST_INVALID')
    return this.transaction(() => {
      const replay = this.db.prepare('SELECT * FROM ios_demo_video_imports WHERE request_id = ?').get(input.requestId) as Row | undefined
      if (replay) {
        if (replay.device_id !== input.deviceId || replay.artifact_id !== input.videoArtifactId || replay.bundle_id !== this.bundleId) fail('IOS_DEMO_IMPORT_REQUEST_CONFLICT')
        // A replay never creates a new owner claim or repeats a phone operation.
        return { record: this.get(asString(replay.import_id)) }
      }
      const device = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(input.deviceId) as Row | undefined
      if (!device || device.platform !== 'ios' || !device.eligible || !udid.test(asString(device.serial))) fail('IOS_DEMO_IMPORT_TARGET_UNAVAILABLE')
      const video = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(input.videoArtifactId) as Row | undefined
      if (!video || video.kind !== 'video' || video.mime_type !== 'video/mp4' || !/\.mp4$/i.test(asString(video.original_name))
        || !digest.test(asString(video.sha256)) || !Number.isSafeInteger(video.size_bytes) || asNumber(video.size_bytes) < 1 || asNumber(video.size_bytes) > 268435456
        || !path.isAbsolute(asString(video.storage_path)) || path.resolve(asString(video.storage_path)) !== video.storage_path
        || asString(video.storage_path).includes('\0')) fail('IOS_DEMO_IMPORT_SOURCE_INVALID')
      const serial = asString(device.serial)
      const key = createHash('sha256').update(serial.toUpperCase()).digest('hex')
      if (this.db.prepare('SELECT 1 FROM ios_demo_video_imports WHERE target_key = ? AND completed_at IS NULL').get(key)) fail('IOS_DEMO_IMPORT_DEVICE_BUSY')
      const at = this.time(), id = randomUUID()
      this.db.prepare(`INSERT INTO ios_demo_video_import_fences (target_key, token) VALUES (?, 1)
        ON CONFLICT(target_key) DO UPDATE SET token = token + 1`).run(key)
      const token = asNumber(this.db.prepare('SELECT token FROM ios_demo_video_import_fences WHERE target_key = ?').get(key)!.token)
      const deadline = new Date(Date.parse(at) + 300_000).toISOString()
      this.db.prepare(`INSERT INTO ios_demo_video_imports (
        import_id, request_id, device_id, udid_snapshot, target_key, bundle_id, artifact_id, original_name,
        source_path, byte_length, sha256, remote_path, owner_id, fencing_token, phase, deadline_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`).run(
        id, input.requestId, input.deviceId, serial, key, this.bundleId, input.videoArtifactId, asString(video.original_name),
        asString(video.storage_path), asNumber(video.size_bytes), asString(video.sha256), `Documents/compat-upload-${id}.mp4`, ownerId, token, deadline, at, at,
      )
      this.event(id, 'reserved', at)
      return { record: this.get(id), claim: this.claim(this.row(id)) }
    })
  }
  beginTransfer(claim: IosDemoImportClaim): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'reserved' || Date.parse(at) >= Date.parse(asString(row.deadline_at))) fail('IOS_DEMO_IMPORT_TRANSFER_NOT_ALLOWED')
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'transferring', updated_at = ? WHERE import_id = ?").run(at, claim.leaseId)
      this.event(claim.leaseId, 'transferring', at)
      return this.get(claim.leaseId)
    })
  }
  recordVerified(claim: IosDemoImportClaim, receipt: IosDemoVideoReceipt): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim)
      if (row.phase !== 'transferring') fail('IOS_DEMO_IMPORT_RECEIPT_NOT_ALLOWED')
      if (receipt.target.udid !== claim.target.udid || receipt.target.bundleId !== claim.target.bundleId
        || receipt.remotePath !== row.remote_path || receipt.byteLength !== claim.source.byteLength || receipt.sha256 !== claim.source.sha256) fail('IOS_DEMO_IMPORT_RECEIPT_INVALID')
      const normalized: IosDemoVideoReceipt = { target: { ...claim.target }, remotePath: asString(row.remote_path), byteLength: claim.source.byteLength, sha256: claim.source.sha256 }
      const at = this.time()
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'verified', receipt_json = ?, updated_at = ? WHERE import_id = ?").run(JSON.stringify(normalized), at, claim.leaseId)
      this.event(claim.leaseId, 'verified', at)
      return this.get(claim.leaseId)
    })
  }
  private validateIdle(claim: IosDemoImportClaim, proof: IosDemoImportIdleProof, at: string) {
    if (proof.leaseId !== claim.leaseId || proof.ownerId !== claim.ownerId || proof.fencingToken !== claim.fencingToken
      || proof.target.udid !== claim.target.udid || proof.target.bundleId !== claim.target.bundleId
      || proof.noActiveOperations !== true || proof.applicationStopped !== true || !iso(proof.observedAt)
      || Date.parse(at) - Date.parse(proof.observedAt) < 0 || Date.parse(at) - Date.parse(proof.observedAt) > 5_000) fail('IOS_DEMO_IMPORT_IDLE_PROOF_INVALID')
  }
  /** Call only after the AFC process has settled and the host independently observed idle. */
  beginRelease(claim: IosDemoImportClaim, proof: IosDemoImportIdleProof): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'verified') fail('IOS_DEMO_IMPORT_RELEASE_NOT_ALLOWED')
      this.validateIdle(claim, proof, at)
      if (Date.parse(proof.observedAt) < Date.parse(asString(row.updated_at))) fail('IOS_DEMO_IMPORT_IDLE_PROOF_INVALID')
      const normalized = { leaseId: claim.leaseId, ownerId: claim.ownerId, fencingToken: claim.fencingToken, target: { ...claim.target }, observedAt: proof.observedAt, noActiveOperations: true, applicationStopped: true }
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'releasing', idle_proof_json = ?, updated_at = ? WHERE import_id = ?").run(JSON.stringify(normalized), at, claim.leaseId)
      this.event(claim.leaseId, 'releasing', at)
      return this.get(claim.leaseId)
    })
  }
  /** Trusted coordinator calls AFTER physical fence removal succeeds; SQL stays occupied until then. */
  completeAfterFenceRelease(claim: IosDemoImportClaim): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'releasing') fail('IOS_DEMO_IMPORT_COMPLETION_NOT_ALLOWED')
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'completed', completed_at = ?, updated_at = ? WHERE import_id = ?").run(at, at, claim.leaseId)
      this.event(claim.leaseId, 'completed', at)
      return this.get(claim.leaseId)
    })
  }
  /** Host-only lookup. Ownership alone is NOT settlement evidence: the
   * coordinator must also retain its original, actually settled operation. */
  recoveryClaim(id: string, ownerId: string): IosDemoImportClaim {
    const row = this.row(id)
    if (row.owner_id !== ownerId || row.bundle_id !== this.bundleId) fail('IOS_DEMO_IMPORT_OWNERSHIP_LOST')
    if (row.phase !== 'recovery_required' || row.completed_at !== null) fail('IOS_DEMO_IMPORT_RECOVERY_NOT_ALLOWED')
    return this.claim(row)
  }
  beginRecoveryRelease(claim: IosDemoImportClaim, proof: IosDemoImportIdleProof): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'recovery_required') fail('IOS_DEMO_IMPORT_RECOVERY_NOT_ALLOWED')
      this.validateIdle(claim, proof, at)
      if (Date.parse(proof.observedAt) < Date.parse(asString(row.updated_at))) fail('IOS_DEMO_IMPORT_IDLE_PROOF_INVALID')
      const normalized = { leaseId: claim.leaseId, ownerId: claim.ownerId, fencingToken: claim.fencingToken,
        target: { ...claim.target }, observedAt: proof.observedAt, noActiveOperations: true, applicationStopped: true }
      this.db.prepare('INSERT INTO ios_demo_video_import_recovery_proofs (import_id, created_at, proof_json) VALUES (?, ?, ?)')
        .run(claim.leaseId, at, JSON.stringify(normalized))
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'recovery_releasing', updated_at = ? WHERE import_id = ?").run(at, claim.leaseId)
      this.event(claim.leaseId, 'recovery_releasing', at)
      return this.get(claim.leaseId)
    })
  }
  /** Only AFTER the physical fence was removed. Recovery never promotes an
   * interrupted transfer to completed, even when an old file receipt exists. */
  completeRecoveryAfterFenceRelease(claim: IosDemoImportClaim): IosDemoImportRecord {
    return this.transaction(() => {
      const row = this.owned(claim), at = this.time()
      if (row.phase !== 'recovery_releasing') fail('IOS_DEMO_IMPORT_RECOVERY_NOT_ALLOWED')
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'recovered', completed_at = ?, updated_at = ? WHERE import_id = ?").run(at, at, claim.leaseId)
      this.event(claim.leaseId, 'recovered', at)
      return this.get(claim.leaseId)
    })
  }
  requireRecovery(claim: IosDemoImportClaim, failureCode: string): IosDemoImportRecord {
    if (!errorCode.test(failureCode)) fail('IOS_DEMO_IMPORT_FAILURE_CODE_INVALID')
    return this.transaction(() => {
      const row = this.owned(claim)
      if (row.phase === 'recovery_required') return this.get(claim.leaseId)
      const at = this.time()
      this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'recovery_required', failure_code = ?, updated_at = ? WHERE import_id = ?").run(failureCode, at, claim.leaseId)
      this.event(claim.leaseId, 'recovery_required', at, failureCode)
      return this.get(claim.leaseId)
    })
  }
  /** Trusted startup recovery for one known interrupted owner, not other live hosts.
   * Intentionally not wired to production startup yet; no ownership is released. */
  markInterrupted(ownerId: string): number {
    if (!owner.test(ownerId)) fail('IOS_DEMO_IMPORT_OWNER_INVALID')
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM ios_demo_video_imports WHERE completed_at IS NULL AND phase <> 'recovery_required' AND owner_id = ?").all(ownerId) as Row[]
      const at = this.time()
      for (const row of rows) {
        const id = asString(row.import_id)
        this.db.prepare("UPDATE ios_demo_video_imports SET phase = 'recovery_required', failure_code = 'SERVICE_RESTARTED', updated_at = ? WHERE import_id = ?").run(at, id)
        this.event(id, 'recovery_required', at, 'SERVICE_RESTARTED')
      }
      return rows.length
    })
  }
}
