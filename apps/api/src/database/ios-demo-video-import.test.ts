import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PlatformDatabase } from '../database.js'
import type { IosDemoVideoReceipt } from '../execution/ios-afc-client.js'
import { IosDeviceFence } from '../execution/ios-device-fence.js'
import { iosDemoVideoImportsMigration } from './migrations/031-ios-demo-video-imports.js'
import { IosDemoVideoImportStore, type IosDemoImportClaim, type IosDemoImportIdleProof } from './stores/ios-demo-video-import-store.js'

const at0 = '2026-10-14T01:00:00.000Z'
const serial = '00008150-000404A80E62401C'
const bundle = 'com.morphoinc.VideoStabilizerDemoAPO'
const key = createHash('sha256').update(serial.toUpperCase()).digest('hex')
let directory: string, db: PlatformDatabase, store: IosDemoVideoImportStore, clock: string, artifactId: string
const connections: DatabaseSync[] = []
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'ios-demo-import-'))
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.exec(iosDemoVideoImportsMigration)
  clock = at0
  store = new IosDemoVideoImportStore(db.db, bundle, () => clock)
  db.db.prepare(`INSERT INTO devices
    (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'iPhone 17 Pro', 'Apple', '26', 0, 'arm64', 'xctest', 1, ?, 'ios')`).run(serial)
  artifactId = db.artifacts.insert({ kind: 'video', originalName: '原素材.mp4', mimeType: 'video/mp4', storagePath: path.join(directory, 'clip.mp4'), sizeBytes: 4, sha256: 'd'.repeat(64) }).id
})
afterEach(async () => { for (const connection of connections.splice(0)) connection.close(); db?.close(); await rm(directory, { recursive: true, force: true }) })
function request(): { requestId: string; deviceId: string; videoArtifactId: string } { return { requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId } }
function reserve() { return store.reserve(request(), 'host-1') }
function claim(): IosDemoImportClaim {
  const result = reserve()
  if (!result.claim) throw new Error('missing fixture claim')
  return result.claim
}
function receipt(c: IosDemoImportClaim): IosDemoVideoReceipt {
  return { target: { ...c.target }, remotePath: `Documents/compat-upload-${c.leaseId}.mp4`, byteLength: c.source.byteLength, sha256: c.source.sha256 }
}
function proof(c: IosDemoImportClaim): IosDemoImportIdleProof {
  return { leaseId: c.leaseId, ownerId: c.ownerId, fencingToken: c.fencingToken, target: { ...c.target }, observedAt: clock, noActiveOperations: true, applicationStopped: true }
}
function verified() {
  const c = claim(); store.beginTransfer(c); store.recordVerified(c, receipt(c)); return c
}
function legacyTask(status = 'queued') {
  db.db.prepare(`INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
    VALUES ('legacy', 'legacy IPA', ?, ?, ?, ?, ?, 'ios')`).run(artifactId, artifactId, status, clock, clock)
}
function run(status = 'queued') {
  db.db.prepare("INSERT INTO device_runs (id, task_id, device_id, status) VALUES ('run', 'legacy', 'iphone', ?)").run(status)
}
function probe() {
  db.db.prepare(`INSERT INTO ios_task_device_checks
    (id, request_id, task_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256, status, created_at, deadline_at)
    VALUES ('check', ?, 'not-running', 'iphone', ?, 'probe-host', 1, ?, ?, 'checking', ?, ?)`).run(randomUUID(), key, 'a'.repeat(64), 'b'.repeat(64), clock, clock)
  db.db.prepare("INSERT INTO ios_device_probe_reservations (target_key, check_id, owner_id, fencing_token, deadline_at) VALUES (?, 'check', 'probe-host', 1, ?)").run(key, clock)
}
function execution() {
  db.db.prepare(`INSERT INTO ios_task_execution_leases
    (lease_id, request_id, task_id, run_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256,
      phase, lease_deadline_at, created_at, updated_at, bundle_id)
    VALUES ('execution', ?, 'task', 'execution-run', 'iphone', ?, 'execution-host', 1, ?, ?, 'reserved', ?, ?, ?, ?)`).run(randomUUID(), key, 'a'.repeat(64), 'b'.repeat(64), clock, clock, clock, bundle)
}

describe('durable standalone import ownership (isolated DB; no phone)', () => {
  it('binds server-owned target and declared source; returns redacted audit with original-name mapping', () => {
    const { record, claim: c } = reserve()
    expect(record).toMatchObject({ deviceId: 'iphone', artifactId, originalName: '原素材.mp4', phase: 'reserved', fileVerified: false, reservationHeld: true, recoveryRequired: false })
    expect(record.remotePath).toBe(`Documents/compat-upload-${record.id}.mp4`)
    expect(c).toMatchObject({ leaseId: record.id, targetKey: key, target: { udid: serial, bundleId: bundle }, source: { byteLength: 4 } })
    expect(Object.isFrozen(c)).toBe(true)
    expect(Object.isFrozen(c?.target)).toBe(true)
    const publicJson = JSON.stringify(record)
    expect(publicJson).not.toContain(serial)
    expect(publicJson).not.toContain(directory)
    expect(publicJson).not.toContain('host-1')
  })
  it('idempotently replays without granting a claim or adding events', () => {
    const input = request(), a = store.reserve(input, 'host-1')
    expect(store.reserve(input, 'other-host')).toEqual({ record: a.record })
    expect(a.record.events).toHaveLength(1)
    expect(() => store.reserve({ ...input, deviceId: 'other' }, 'host-1')).toThrow('REQUEST_CONFLICT')
    expect(() => new IosDemoVideoImportStore(db.db, 'com.example.other', () => clock).reserve(input, 'host-1')).toThrow('REQUEST_CONFLICT')
  })
  it('prevents independent connections from reserving the same physical device', () => {
    const other = new DatabaseSync(path.join(directory, 'isolated.sqlite')); connections.push(other)
    reserve()
    expect(() => new IosDemoVideoImportStore(other, bundle, () => clock).reserve(request(), 'host-2')).toThrow('DEVICE_BUSY')
    expect(db.db.prepare('SELECT token FROM ios_demo_video_import_fences').get()?.token).toBe(1)
  })
  it('keeps expired imports occupied and forbids starting late work', () => {
    const c = claim(); clock = '2026-10-14T01:05:00.000Z'
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'reserved', recoveryRequired: true, reservationHeld: true })
    expect(() => store.beginTransfer(c)).toThrow('TRANSFER_NOT_ALLOWED')
    expect(() => reserve()).toThrow('DEVICE_BUSY')
  })
  it('retains persisted ownership and uncertain files across a service restart', () => {
    const c = verified()
    const restarted = new IosDemoVideoImportStore(db.db, bundle, () => clock)
    expect(restarted.markInterrupted('other-live-host')).toBe(0)
    expect(restarted.get(c.leaseId).phase).toBe('verified')
    expect(restarted.markInterrupted('host-1')).toBe(1)
    expect(restarted.markInterrupted('host-1')).toBe(0)
    expect(restarted.get(c.leaseId)).toMatchObject({ phase: 'recovery_required', reservationHeld: true, recoveryRequired: true, fileVerified: true, failureCode: 'SERVICE_RESTARTED' })
    expect(() => restarted.reserve(request(), 'new-host')).toThrow('DEVICE_BUSY')
    expect(() => restarted.beginTransfer(c)).toThrow('TRANSFER_NOT_ALLOWED')
    expect(() => restarted.beginRelease(c, proof(c))).toThrow('RELEASE_NOT_ALLOWED')
  })
  it.each(['AFC_TIMEOUT', 'TRANSFER_ABORTED', 'FENCE_RELEASE_FAILED'])('preserves ownership and event on %s; no retry or cleanup', code => {
    const c = claim(); store.beginTransfer(c)
    const failed = store.requireRecovery(c, code)
    expect(failed).toMatchObject({ phase: 'recovery_required', reservationHeld: true, fileVerified: false, failureCode: code })
    expect(store.requireRecovery(c, 'OTHER_FAILURE')).toEqual(failed)
    expect(() => store.beginTransfer(c)).toThrow('TRANSFER_NOT_ALLOWED')
    expect(() => store.completeAfterFenceRelease(c)).toThrow('COMPLETION_NOT_ALLOWED')
  })
  it.each(['device', 'owner', 'token', 'bundle', 'source'] as const)('rejects mutated %s claim', field => {
    const c = claim()
    const altered: IosDemoImportClaim = { ...c, ...(field === 'device' ? { targetKey: 'a'.repeat(64) } : field === 'owner' ? { ownerId: 'other' }
      : field === 'token' ? { fencingToken: c.fencingToken + 1 } : field === 'bundle' ? { target: { ...c.target, bundleId: 'com.other.demo' } }
      : { source: { ...c.source, byteLength: 5 } }) }
    expect(() => store.beginTransfer(altered)).toThrow('OWNERSHIP_LOST')
    expect(store.get(c.leaseId).phase).toBe('reserved')
  })
  it.each(['target', 'path', 'bytes', 'sha256'] as const)('rejects mismatched receipt %s without releasing the reservation', field => {
    const c = claim(); store.beginTransfer(c)
    const r = receipt(c)
    const altered = { ...r, ...(field === 'target' ? { target: { ...r.target, udid: serial.toLowerCase() } }
      : field === 'path' ? { remotePath: 'Documents/other.mp4' } : field === 'bytes' ? { byteLength: 5 } : { sha256: 'e'.repeat(64) }) }
    expect(() => store.recordVerified(c, altered)).toThrow('RECEIPT_INVALID')
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'transferring', reservationHeld: true, fileVerified: false })
  })
  it('only accepts a receipt after transfer; verified is not completed or SDK passed', () => {
    const c = claim()
    expect(() => store.recordVerified(c, receipt(c))).toThrow('RECEIPT_NOT_ALLOWED')
    expect(() => store.beginRelease(c, proof(c))).toThrow('RELEASE_NOT_ALLOWED')
    store.beginTransfer(c); store.recordVerified(c, receipt(c))
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'verified', fileVerified: true, reservationHeld: true })
    expect(store.get(c.leaseId)).not.toHaveProperty('sdkPassed')
    expect(() => store.completeAfterFenceRelease(c)).toThrow('COMPLETION_NOT_ALLOWED')
  })
  it.each(['stale', 'future', 'owner', 'token', 'target', 'active', 'running'] as const)('rejects %s idle proof', field => {
    const c = verified(), p = proof(c)
    const altered = { ...p, ...(field === 'stale' ? { observedAt: '2026-10-14T00:59:54.999Z' } : field === 'future' ? { observedAt: '2026-10-14T01:00:00.001Z' }
      : field === 'owner' ? { ownerId: 'other' } : field === 'token' ? { fencingToken: 2 }
      : field === 'target' ? { target: { ...p.target, bundleId: 'com.other.demo' } } : field === 'active' ? { noActiveOperations: false } : { applicationStopped: false }) }
    expect(() => store.beginRelease(c, altered)).toThrow('IDLE_PROOF_INVALID')
    expect(store.get(c.leaseId).reservationHeld).toBe(true)
  })
  it('holds SQL across physical release and only marks file-import completed after release succeeds', async () => {
    const c = claim(), fence = new IosDeviceFence(path.join(directory, 'fence')), competitor = new IosDeviceFence(path.join(directory, 'fence'))
    const signal = new AbortController().signal
    await fence.runExclusive(c, signal, async () => { store.beginTransfer(c); store.recordVerified(c, receipt(c)) })
    store.beginRelease(c, proof(c))
    expect(() => reserve()).toThrow('DEVICE_BUSY')
    await expect(competitor.runExclusive({ ...c, leaseId: 'execution-lease' }, signal, async () => undefined)).rejects.toThrow('FENCE_BUSY')
    await fence.releaseAfterIdle(c)
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'releasing', reservationHeld: true })
    expect(() => reserve()).toThrow('DEVICE_BUSY')
    expect(store.completeAfterFenceRelease(c)).toMatchObject({ phase: 'completed', reservationHeld: false, fileVerified: true, completedAt: clock })
    const next = reserve()
    expect(next.claim?.fencingToken).toBe(c.fencingToken + 1)
  })
  it('keeps failed physical release in durable recovery with the verified receipt', async () => {
    const c = verified(); store.beginRelease(c, proof(c))
    store.requireRecovery(c, 'FENCE_RELEASE_FAILED')
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
    expect(() => store.completeAfterFenceRelease(c)).toThrow('COMPLETION_NOT_ALLOWED')
    expect(() => reserve()).toThrow('DEVICE_BUSY')
  })
  it.each(['import', 'event'] as const)('retains immutable %s audit', scope => {
    const c = claim()
    if (scope === 'import') {
      expect(() => db.db.prepare("UPDATE ios_demo_video_imports SET sha256 = ? WHERE import_id = ?").run('a'.repeat(64), c.leaseId)).toThrow('immutable')
      expect(() => db.db.prepare('DELETE FROM ios_demo_video_imports WHERE import_id = ?').run(c.leaseId)).toThrow('retained')
    } else {
      expect(() => db.db.exec("UPDATE ios_demo_video_import_events SET phase = 'completed'")).toThrow('immutable')
      expect(() => db.db.exec('DELETE FROM ios_demo_video_import_events')).toThrow('retained')
    }
  })
  it('freezes terminal rows and receipts; completed request replay cannot restart transfer', () => {
    const input = request(), result = store.reserve(input, 'host-1'), c = result.claim!
    store.beginTransfer(c); store.recordVerified(c, receipt(c))
    expect(() => db.db.exec("UPDATE ios_demo_video_imports SET receipt_json = '{}'")).toThrow('immutable')
    store.beginRelease(c, proof(c)); store.completeAfterFenceRelease(c)
    expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'recovery_required'")).toThrow('terminal')
    expect(store.reserve(input, 'host-2')).toEqual({ record: store.get(c.leaseId) })
    expect(() => store.beginTransfer(c)).toThrow('OWNERSHIP_LOST')
  })
})

describe('symmetric SQL admission against other platform operations', () => {
  it.each(['probe', 'execution', 'legacy'] as const)('rejects import while %s owns the device, even when deadlines expired', kind => {
    if (kind === 'probe') probe(); else if (kind === 'execution') execution(); else { legacyTask(); run() }
    expect(() => reserve()).toThrow('DEVICE_BUSY')
    expect(db.db.prepare('SELECT COUNT(*) AS n FROM ios_demo_video_imports').get()?.n).toBe(0)
    expect(db.db.prepare('SELECT COUNT(*) AS n FROM ios_demo_video_import_fences').get()?.n).toBe(0)
  })
  it.each(['probe', 'execution', 'legacy'] as const)('rejects %s admission while import owns the device', kind => {
    reserve()
    expect(() => { if (kind === 'probe') probe(); else if (kind === 'execution') execution(); else { legacyTask(); run() } }).toThrow('DEVICE_BUSY')
  })
  it('blocks legacy task reactivation and run activation, including a serial alias', () => {
    legacyTask('blocked'); run('queued'); reserve()
    expect(() => db.db.exec("UPDATE tasks SET status = 'queued' WHERE id = 'legacy'")).toThrow('DEVICE_BUSY')
    db.db.exec("UPDATE device_runs SET status = 'blocked' WHERE id = 'run'")
    db.db.exec("UPDATE tasks SET status = 'queued' WHERE id = 'legacy'")
    expect(() => db.db.exec("UPDATE device_runs SET status = 'running' WHERE id = 'run'")).toThrow('DEVICE_BUSY')
    db.db.prepare(`INSERT INTO devices (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
      VALUES ('alias', 'alias', 'Apple', '26', 0, 'arm64', 'xctest', 1, ?, 'ios')`).run(serial.toLowerCase())
    expect(() => db.db.exec("UPDATE device_runs SET device_id = 'alias', status = 'queued' WHERE id = 'run'")).toThrow('DEVICE_BUSY')
  })
  it('blocks device and resource mutation/deletion while retaining original snapshot audit', () => {
    const c = claim()
    expect(() => db.db.exec("UPDATE devices SET serial = 'AAAAAAAA-AAAAAAAAAAAAAAAA' WHERE id = 'iphone'")).toThrow('retained')
    expect(() => db.db.exec("DELETE FROM devices WHERE id = 'iphone'")).toThrow('retained')
    expect(() => db.db.prepare('DELETE FROM artifacts WHERE id = ?').run(artifactId)).toThrow('retained')
    expect(() => db.db.prepare('UPDATE artifacts SET storage_path = ? WHERE id = ?').run('/tmp/changed.mp4', artifactId)).toThrow('retained')
    expect(store.get(c.leaseId).originalName).toBe('原素材.mp4')
  })
  it('does not install new migration implicitly in the production migration registry', async () => {
    const isolated = new PlatformDatabase({ databasePath: path.join(directory, 'registered-only.sqlite'), seedDevice: false })
    try { expect(isolated.db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined() }
    finally { isolated.close() }
  })
})

describe('request/source validation (metadata is not physical-file acceptance)', () => {
  it.each(['request', 'owner', 'target', 'android', 'ineligible'] as const)('rejects invalid %s', kind => {
    const input = request()
    if (kind === 'request') input.requestId = 'not-a-uuid'
    if (kind === 'target') input.deviceId = 'unknown'
    if (kind === 'android') db.db.exec("UPDATE devices SET platform = 'android'")
    if (kind === 'ineligible') db.db.exec('UPDATE devices SET eligible = 0')
    expect(() => store.reserve(input, kind === 'owner' ? 'unsafe owner' : 'host-1')).toThrow(kind === 'request' || kind === 'owner' ? 'REQUEST_INVALID' : 'TARGET_UNAVAILABLE')
  })
  it.each([['kind', 'apk'], ['mime_type', 'video/quicktime'], ['original_name', 'clip.mov'], ['storage_path', 'relative.mp4'],
    ['storage_path', '/tmp/../clip.mp4'], ['sha256', 'invalid'], ['size_bytes', 0], ['size_bytes', 268435457]] as const)('rejects %s = %s', (column, value) => {
    db.db.prepare(`UPDATE artifacts SET ${column} = ? WHERE id = ?`).run(value, artifactId)
    expect(() => reserve()).toThrow('SOURCE_INVALID')
  })
  it('rejects untrusted bundle configuration', () => {
    expect(() => new IosDemoVideoImportStore(db.db, 'com.example/demo')).toThrow('BUNDLE_INVALID')
  })
})

it('rejects SQL phase rollback and proof replacement; recovery cannot silently retry', () => {
  const c = verified()
  expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'transferring'")).toThrow('transition')
  store.beginRelease(c, proof(c))
  expect(() => db.db.exec("UPDATE ios_demo_video_imports SET idle_proof_json = '{}'")).toThrow('immutable')
  store.requireRecovery(c, 'RELEASE_INTERRUPTED')
  expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'reserved'")).toThrow('transition')
})

it('retains a failed import across reopening the database, not just a new store object', () => {
  const input = request(), result = store.reserve(input, 'host-1'), c = result.claim!
  store.beginTransfer(c); store.requireRecovery(c, 'AFC_TIMEOUT')
  db.close()
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  store = new IosDemoVideoImportStore(db.db, bundle, () => clock)
  expect(store.get(c.leaseId)).toMatchObject({ phase: 'recovery_required', reservationHeld: true, failureCode: 'AFC_TIMEOUT' })
  expect(store.reserve(input, 'host-2')).toEqual({ record: store.get(c.leaseId) })
  expect(() => reserve()).toThrow('DEVICE_BUSY')
})

it('does not accept fresh-looking idle evidence observed before the transfer settled', () => {
  const c = claim(); store.beginTransfer(c)
  const early = proof(c)
  clock = '2026-10-14T01:00:02.000Z'
  store.recordVerified(c, receipt(c))
  expect(() => store.beginRelease(c, early)).toThrow('IDLE_PROOF_INVALID')
  expect(store.get(c.leaseId).reservationHeld).toBe(true)
})

it('rejects retargeting an existing probe reservation into an import-owned physical device', () => {
  probe()
  db.db.prepare('UPDATE ios_device_probe_reservations SET target_key = ?').run('a'.repeat(64))
  reserve()
  expect(() => db.db.prepare('UPDATE ios_device_probe_reservations SET target_key = ?').run(key)).toThrow('DEVICE_BUSY')
})

it('does not block another physical target or task completion while an import is active', () => {
  reserve()
  db.db.prepare(`INSERT INTO devices (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('other', 'other', 'Apple', '26', 0, 'arm64', 'xctest', 1, 'AAAAAAAA-AAAAAAAAAAAAAAAA', 'ios')`).run()
  const other = store.reserve({ ...request(), deviceId: 'other' }, 'host-2')
  expect(other.record.reservationHeld).toBe(true)
  legacyTask('blocked'); run('blocked')
  expect(() => db.db.exec("UPDATE tasks SET status = 'passed' WHERE id = 'legacy'")).not.toThrow()
})

describe('recovery persistence (explicit trusted Host; no phone)', () => {
  it.each([false, true])('releases interrupted ownership without success promotion; receipt=%s', hasReceipt => {
    const c = hasReceipt ? verified() : claim()
    store.requireRecovery(c, 'AFC_INTERRUPTED')
    expect(store.recoveryClaim(c.leaseId, c.ownerId)).toEqual(c)
    store.beginRecoveryRelease(c, proof(c))
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'recovery_releasing', reservationHeld: true })
    expect(() => reserve()).toThrow('DEVICE_BUSY')
    const result = store.completeRecoveryAfterFenceRelease(c)
    expect(result).toMatchObject({ phase: 'recovered', reservationHeld: false, recoveryRequired: false, fileVerified: hasReceipt, failureCode: 'AFC_INTERRUPTED' })
    expect(() => store.completeAfterFenceRelease(c)).toThrow('OWNERSHIP_LOST')
    expect(() => store.recoveryClaim(c.leaseId, c.ownerId)).toThrow('RECOVERY_NOT_ALLOWED')
    expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'completed'")).toThrow('terminal')
    expect(reserve().claim?.fencingToken).toBe(2)
  })
  it('requires the exact original owner and recovery phase', () => {
    const c = claim()
    expect(() => store.recoveryClaim(c.leaseId, c.ownerId)).toThrow('RECOVERY_NOT_ALLOWED')
    store.requireRecovery(c, 'AFC_INTERRUPTED')
    expect(() => store.recoveryClaim(c.leaseId, 'host-2')).toThrow('OWNERSHIP_LOST')
    expect(() => store.beginRecoveryRelease({ ...c, fencingToken: 2 }, proof(c))).toThrow('OWNERSHIP_LOST')
    expect(() => store.completeRecoveryAfterFenceRelease(c)).toThrow('RECOVERY_NOT_ALLOWED')
  })
  it.each([
    { noActiveOperations: false }, { applicationStopped: false }, { ownerId: 'other' },
    { fencingToken: 2 }, { leaseId: 'other' }, { observedAt: '2026-10-14T00:59:54.000Z' },
    { observedAt: '2026-10-14T01:00:01.000Z' }, { observedAt: 'invalid' },
  ])('rejects invalid recovery proof and keeps ownership: %j', change => {
    const c = claim(); store.requireRecovery(c, 'AFC_INTERRUPTED')
    expect(() => store.beginRecoveryRelease(c, { ...proof(c), ...change })).toThrow('IDLE_PROOF_INVALID')
    expect(store.get(c.leaseId).reservationHeld).toBe(true)
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 0 })
  })
  it('requires NEW proof on each retry, retains original idle proof and audit', () => {
    const c = verified(); store.beginRelease(c, proof(c))
    const original = db.db.prepare('SELECT idle_proof_json FROM ios_demo_video_imports').get()?.idle_proof_json
    store.requireRecovery(c, 'FENCE_RELEASE_FAILED')
    store.beginRecoveryRelease(c, proof(c)); store.requireRecovery(c, 'FENCE_RELEASE_FAILED')
    clock = '2026-10-14T01:00:02.000Z'
    store.beginRecoveryRelease(c, proof(c)); store.completeRecoveryAfterFenceRelease(c)
    expect(db.db.prepare('SELECT idle_proof_json FROM ios_demo_video_imports').get()?.idle_proof_json).toBe(original)
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 2 })
    expect(() => db.db.exec('DELETE FROM ios_demo_video_import_recovery_proofs')).toThrow('retained')
    expect(() => db.db.exec("UPDATE ios_demo_video_import_recovery_proofs SET proof_json = '{}'")).toThrow('immutable')
  })
  it('SQL guards refuse recovery without proof or promotion into normal success', () => {
    const c = claim(); store.requireRecovery(c, 'AFC_INTERRUPTED')
    expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'recovery_releasing'")).toThrow('proof')
    expect(() => db.db.exec("UPDATE ios_demo_video_imports SET phase = 'completed', completed_at = '2026-10-14T01:00:00.000Z'")).toThrow('transition')
  })
  it('a proof predating the failure is invalid even within freshness window', () => {
    const c = claim(); clock = '2026-10-14T01:00:02.000Z'; store.requireRecovery(c, 'AFC_INTERRUPTED')
    expect(() => store.beginRecoveryRelease(c, { ...proof(c), observedAt: at0 })).toThrow('IDLE_PROOF_INVALID')
  })
})
