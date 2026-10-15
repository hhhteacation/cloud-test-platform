import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, readdir, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { iosDemoVideoImportsMigration } from './migrations/031-ios-demo-video-imports.js'
import { iosDemoSdkRunsMigration } from './migrations/032-ios-demo-sdk-runs.js'
import { IosDemoVideoImportStore } from './stores/ios-demo-video-import-store.js'
import { IosDemoSdkRunStore, type IosDemoRunClaim, type IosDemoRunEvidence } from './stores/ios-demo-sdk-run-store.js'
import { IosDeviceFence } from '../execution/ios-device-fence.js'
import { IosDemoSdkRunCoordinator, type IosRawDemoHost } from '../execution/ios-demo-sdk-run-coordinator.js'
import type { IosDemoProcessTarget } from '../execution/ios-demo-process-control.js'
import type { ProcessRunner } from '../process.js'
import { IosRawDemoDeviceOperations } from '../execution/ios-raw-demo-device-operations.js'

const application: IosDemoProcessTarget = { udid: '00008150-000404A80E62401C',
  deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO',
  version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const key = createHash('sha256').update(application.udid.toUpperCase()).digest('hex')
const initialTime = '2026-10-15T01:00:00.000Z'
let root: string, db: PlatformDatabase, store: IosDemoSdkRunStore, imports: IosDemoVideoImportStore,
  clock: string, artifactId: string, importId: string, fence: IosDeviceFence, host: IosRawDemoHost,
  coordinator: IosDemoSdkRunCoordinator, running: boolean
const connections: DatabaseSync[] = []
const signal = () => new AbortController().signal
const noEvidence: IosDemoRunEvidence = { sdkSuccessProven: false, output: { status: 'output_not_observed' }, logs: { status: 'unavailable' } }
function input() { return { requestId: randomUUID(), importId } }
function claim() { const c = store.reserve(input(), 'host-1').claim; if (!c) throw new Error('fixture'); return c }
function completeImport() {
  const c = imports.reserve({ requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId }, 'import-host').claim!
  imports.beginTransfer(c)
  imports.recordVerified(c, { target: c.target, remotePath: `Documents/compat-upload-${c.leaseId}.mp4`, byteLength: 4, sha256: 'd'.repeat(64) })
  imports.beginRelease(c, { ...c, observedAt: clock, noActiveOperations: true, applicationStopped: true })
  // Isolated DB fixture only, no physical import takes place.
  return imports.completeAfterFenceRelease(c).id
}
function evidenceReady(c: IosDemoRunClaim) {
  store.beginLaunch(c); store.recordLaunched(c, 900); store.recordEvidence(c, noEvidence)
}
function idle(c: IosDemoRunClaim) { return { ...c, observedAt: clock, applicationStopped: true, noActiveOperations: true } }
function legacy(status = 'queued') {
  db.db.prepare(`INSERT INTO tasks (id,name,apk_artifact_id,video_artifact_id,status,created_at,updated_at,platform)
    VALUES ('legacy','legacy',?,?,?, ?,?,'ios')`).run(artifactId, artifactId, status, clock, clock)
}
function legacyRun(status = 'queued') {
  db.db.prepare("INSERT INTO device_runs (id,task_id,device_id,status) VALUES ('legacy-run','legacy','iphone',?)").run(status)
}
function execution() {
  db.db.prepare(`INSERT INTO ios_task_execution_leases
    (lease_id,request_id,task_id,run_id,device_id,target_key,owner_id,fencing_token,specification_sha256,product_sha256,
     phase,lease_deadline_at,created_at,updated_at,bundle_id)
    VALUES ('exec',?,'task','exec-run','iphone',?,'exec-host',1,?,?,'reserved',?,?,?,?)`)
    .run(randomUUID(), key, 'a'.repeat(64), 'b'.repeat(64), clock, clock, clock, application.bundleId)
}
function probe() {
  db.db.prepare(`INSERT INTO ios_task_device_checks
    (id,request_id,task_id,device_id,target_key,owner_id,fencing_token,specification_sha256,product_sha256,status,created_at,deadline_at)
    VALUES ('check',?,'inactive','iphone',?,'probe-host',1,?,?,'checking',?,?)`)
    .run(randomUUID(), key, 'a'.repeat(64), 'b'.repeat(64), clock, clock)
  db.db.prepare("INSERT INTO ios_device_probe_reservations (target_key,check_id,owner_id,fencing_token,deadline_at) VALUES (?,'check','probe-host',1,?)")
    .run(key, clock)
}
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ios-raw-demo-run-'))
  db = new PlatformDatabase({ databasePath: path.join(root, 'isolated.sqlite'), seedDevice: false })
  db.db.exec(iosDemoVideoImportsMigration); db.db.exec(iosDemoSdkRunsMigration)
  clock = initialTime
  db.db.prepare(`INSERT INTO devices (id,name,manufacturer,os_version,api_level,architecture,execution_mode,eligible,serial,platform)
    VALUES ('iphone','iPhone 17 Pro','Apple','26',0,'arm64','xctest',1,?,'ios')`).run(application.udid)
  artifactId = db.artifacts.insert({ kind: 'video', originalName: 'clip.mp4', mimeType: 'video/mp4', storagePath: path.join(root, 'clip.mp4'), sizeBytes: 4, sha256: 'd'.repeat(64) }).id
  imports = new IosDemoVideoImportStore(db.db, application.bundleId, () => clock)
  importId = completeImport()
  store = new IosDemoSdkRunStore(db.db, application, () => clock)
  fence = new IosDeviceFence(path.join(root, 'fences'))
  running = false
  host = {
    observe: vi.fn(async () => ({ target: application, observedAt: clock,
      installationUrl: 'file:///private/var/containers/Bundle/Application/11111111-1111-1111-1111-111111111111/Demo.app/',
      processIds: running ? [900] : [], demoProcessAbsent: !running })),
    verifyBaseline: vi.fn(async () => {}), startCapture: vi.fn(async () => {}),
    launchOnce: vi.fn(async () => { running = true; return 900 }),
    collect: vi.fn(async () => noEvidence), closeCapture: vi.fn(async () => {}),
  }
  coordinator = new IosDemoSdkRunCoordinator(store, fence, host, 'host-1', () => clock)
})
afterEach(async () => { vi.restoreAllMocks(); for (const c of connections.splice(0)) c.close(); db?.close(); await rm(root, { recursive: true, force: true }) })

describe('raw Demo durable admission, isolated DB only', () => {
  it('binds a new run to completed import without modifying original file receipt', () => {
    const c = claim()
    expect(c).toMatchObject({ targetKey: key, importId, application, input: { remotePath: `Documents/compat-upload-${importId}.mp4`, byteLength: 4, sha256: 'd'.repeat(64) } })
    expect(c.leaseId).not.toBe(importId)
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'reserved', reservationHeld: true, sdkSuccessProven: false })
    expect(JSON.stringify(store.get(c.leaseId))).not.toContain(application.udid)
    expect(imports.get(importId)).toMatchObject({ phase: 'completed', fileVerified: true, reservationHeld: false })
  })
  it('replay never creates a claim, including another Host or expired reservation', () => {
    const request = input(), first = store.reserve(request, 'host-1')
    clock = '2026-10-16T01:00:00.000Z'
    expect(store.reserve(request, 'host-2')).toEqual({ record: store.get(first.record.id) })
    expect(() => claim()).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
    expect(() => store.beginLaunch(first.claim!)).toThrow('IOS_DEMO_RUN_DEADLINE_EXPIRED')
  })
  it('rejects unverified imports and request identity reuse', () => {
    const request = input(); store.reserve(request, 'host-1')
    expect(() => store.reserve({ ...request, importId: randomUUID() }, 'host-1')).toThrow('IOS_DEMO_RUN_REQUEST_CONFLICT')
    expect(() => store.reserve({ requestId: randomUUID(), importId: randomUUID() }, 'host-1')).toThrow('IOS_DEMO_RUN_IMPORT_NOT_VERIFIED')
  })
  it('rejects a pending import even when the target matches', () => {
    const pending = imports.reserve({ requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId }, 'other').record
    expect(() => store.reserve({ requestId: randomUUID(), importId: pending.id }, 'host-1')).toThrow('IOS_DEMO_RUN_IMPORT_NOT_VERIFIED')
  })
  it('rejects an internally inconsistent historical receipt', () => {
    // Corrupt legacy data in isolated fixture ONLY, never the production DB.
    db.db.exec('DROP TRIGGER ios_demo_import_terminal_immutable; DROP TRIGGER ios_demo_import_receipt_immutable;')
    db.db.prepare('UPDATE ios_demo_video_imports SET receipt_json = ? WHERE import_id = ?')
      .run(JSON.stringify({ target: { udid: application.udid, bundleId: application.bundleId },
        remotePath: `Documents/compat-upload-${importId}.mp4`, byteLength: 4, sha256: 'e'.repeat(64) }), importId)
    expect(() => claim()).toThrow('IOS_DEMO_RUN_IMPORT_NOT_VERIFIED')
  })
  it('rejects altered installed binding and current device identity', () => {
    const changed = new IosDemoSdkRunStore(db.db, { ...application, bundleId: 'other.demo' })
    expect(() => changed.reserve(input(), 'host-1')).toThrow('IOS_DEMO_RUN_BINDING_MISMATCH')
    db.db.prepare("UPDATE devices SET serial = '00008150-000404A80E62401D' WHERE id = 'iphone'").run()
    expect(() => claim()).toThrow('IOS_DEMO_RUN_BINDING_MISMATCH')
  })
  it.each(['ownerId', 'fencingToken', 'application', 'input'] as const)('rejects changed claim %s', field => {
    const c = claim(), bad = { ...c, [field]: field === 'ownerId' ? 'other' : field === 'fencingToken' ? 100
      : field === 'application' ? { ...c.application, version: '2' } : { ...c.input, sha256: 'e'.repeat(64) } }
    expect(() => store.beginLaunch(bad)).toThrow('IOS_DEMO_RUN_OWNERSHIP_LOST')
  })
  it('launch intent is single-use; uncertainty is durable recovery without retry', () => {
    const c = claim(); store.beginLaunch(c)
    expect(() => store.beginLaunch(c)).toThrow('IOS_DEMO_RUN_TRANSITION_INVALID')
    store.requireRecovery(c, 'LAUNCH_OUTCOME_UNKNOWN')
    expect(() => store.recordLaunched(c, 900)).toThrow('IOS_DEMO_RUN_TRANSITION_INVALID')
    expect(() => store.completeAfterFenceRelease(c)).toThrow('IOS_DEMO_RUN_TRANSITION_INVALID')
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
  })
  it('unknown logs and absent output are never promoted to test success', () => {
    const c = claim(); evidenceReady(c)
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'waiting_for_exit', evidence: noEvidence, sdkSuccessProven: false })
    expect(() => store.beginRelease(c, { ...idle(c), applicationStopped: false })).toThrow('IOS_DEMO_RUN_IDLE_PROOF_INVALID')
    expect(() => store.beginRelease(c, { ...idle(c), noActiveOperations: false })).toThrow('IOS_DEMO_RUN_IDLE_PROOF_INVALID')
    expect(() => store.beginRelease(c, { ...idle(c), observedAt: '2026-10-15T00:59:54.000Z' })).toThrow('IOS_DEMO_RUN_IDLE_PROOF_INVALID')
    expect(() => store.beginRelease(c, { ...idle(c), observedAt: '2026-10-15T01:00:01.000Z' })).toThrow('IOS_DEMO_RUN_IDLE_PROOF_INVALID')
    store.beginRelease(c, idle(c)); expect(store.get(c.leaseId).reservationHeld).toBe(true)
    store.completeAfterFenceRelease(c)
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'completed', reservationHeld: false, sdkSuccessProven: false })
  })
  it('rejects fake success and an output belonging to another import', () => {
    const c = claim(); store.beginLaunch(c); store.recordLaunched(c, 900)
    const forged = JSON.parse(JSON.stringify({ ...noEvidence, sdkSuccessProven: true })) as IosDemoRunEvidence
    expect(() => store.recordEvidence(c, forged)).toThrow('IOS_DEMO_RUN_EVIDENCE_INVALID')
    expect(() => store.recordEvidence(c, { ...noEvidence,
      output: { status: 'output_candidate', remotePath: `Documents/output/output_compat-upload-${randomUUID()}.mp4`, byteLength: 10, sha256: 'a'.repeat(64) } }))
      .toThrow('IOS_DEMO_RUN_EVIDENCE_INVALID')
    expect(store.get(c.leaseId).phase).toBe('running')
  })
  it('candidate output and PID-specific logs remain observations, not a passed test', () => {
    const c = claim(); store.beginLaunch(c); store.recordLaunched(c, 900)
    const evidence: IosDemoRunEvidence = { sdkSuccessProven: false,
      output: { status: 'output_candidate', remotePath: `Documents/output/output_compat-upload-${importId}.mp4`, byteLength: 50, sha256: 'a'.repeat(64) },
      logs: { status: 'captured', processId: 900, byteLength: 20, sha256: 'b'.repeat(64) } }
    expect(() => store.recordEvidence(c, { ...evidence, logs: { status: 'captured', processId: 901, byteLength: 20, sha256: 'b'.repeat(64) } })).toThrow('IOS_DEMO_RUN_EVIDENCE_INVALID')
    store.recordEvidence(c, evidence)
    expect(store.get(c.leaseId)).toMatchObject({ evidence, sdkSuccessProven: false })
  })
  it.each(['imports', 'probes', 'execution', 'legacy'] as const)('blocks %s already occupying the physical device', kind => {
    if (kind === 'imports') imports.reserve({ requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId }, 'other')
    if (kind === 'probes') probe()
    if (kind === 'execution') execution()
    if (kind === 'legacy') { legacy(); legacyRun() }
    expect(() => claim()).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
  })
  it.each(['imports', 'probes', 'execution', 'legacy'] as const)('blocks new %s while raw run occupies device', kind => {
    claim()
    expect(() => {
      if (kind === 'imports') imports.reserve({ requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId }, 'other')
      if (kind === 'probes') probe()
      if (kind === 'execution') execution()
      if (kind === 'legacy') { legacy(); legacyRun() }
    }).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
  })
  it('blocks dormant legacy task activation and device identity mutation', () => {
    legacy('completed'); legacyRun(); claim()
    expect(() => db.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = 'legacy'").run()).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
    expect(() => db.db.prepare("UPDATE devices SET serial = 'other' WHERE id = 'iphone'").run()).toThrow('identity is retained')
    expect(() => db.db.prepare("DELETE FROM devices WHERE id = 'iphone'").run()).toThrow('device is retained')
  })
  it('blocks activation of a previously idle legacy device run', () => {
    legacy(); legacyRun('completed'); claim()
    expect(() => db.db.prepare("UPDATE device_runs SET status = 'queued' WHERE id = 'legacy-run'").run()).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
  })
  it('retains occupancy across connection restart and keeps identity/events immutable', () => {
    const c = claim(); store.requireRecovery(c, 'SERVICE_RESTARTED')
    const other = new DatabaseSync(path.join(root, 'isolated.sqlite')); connections.push(other)
    const reconnected = new IosDemoSdkRunStore(other, application, () => clock)
    expect(() => reconnected.reserve(input(), 'host-2')).toThrow('IOS_DEMO_RUN_DEVICE_BUSY')
    expect(() => db.db.prepare('UPDATE ios_demo_sdk_runs SET owner_id = ? WHERE run_id = ?').run('other', c.leaseId)).toThrow('identity is immutable')
    expect(() => db.db.prepare('DELETE FROM ios_demo_sdk_run_events').run()).toThrow('events are retained')
    expect(() => db.db.prepare('DELETE FROM ios_demo_sdk_runs').run()).toThrow('run is retained')
  })
})

describe('raw Demo composed coordinator, fake Host and real local fence only', () => {
  it('launches once with durable intent and keeps locks while Demo is visible', async () => {
    const request = input()
    vi.mocked(host.launchOnce).mockImplementation(async c => {
      expect(store.get(c.leaseId).phase).toBe('launch_requested'); fence.assertHeld(c); running = true; return 900
    })
    const record = await coordinator.run(request, signal())
    expect(record).toMatchObject({ phase: 'waiting_for_exit', reservationHeld: true, sdkSuccessProven: false })
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
    const count = vi.mocked(host.observe).mock.calls.length
    expect(await coordinator.run(request, signal())).toEqual(record)
    expect(host.launchOnce).toHaveBeenCalledTimes(1); expect(host.observe).toHaveBeenCalledTimes(count)
    running = false
    const release = fence.releaseAfterIdle.bind(fence)
    vi.spyOn(fence, 'releaseAfterIdle').mockImplementation(async c => {
      expect(store.get(c.leaseId)).toMatchObject({ phase: 'releasing', reservationHeld: true }); await release(c)
    })
    expect(await coordinator.finishIfIdle(record.id, signal())).toMatchObject({ phase: 'completed', sdkSuccessProven: false, reservationHeld: false })
    expect(await readdir(path.join(root, 'fences'))).toEqual([])
  })
  it.each(['EXTRA_MP4_PRESENT', 'OUTPUT_ALREADY_EXISTS', 'INPUT_HASH_MISMATCH'])('baseline %s blocks capture and launch', async code => {
    vi.mocked(host.verifyBaseline).mockRejectedValue(new Error(code))
    await expect(coordinator.run(input(), signal())).rejects.toThrow(code)
    expect(host.launchOnce).not.toHaveBeenCalled(); expect(host.startCapture).not.toHaveBeenCalled()
    expect(db.db.prepare('SELECT phase FROM ios_demo_sdk_runs').get()!.phase).toBe('recovery_required')
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
  it('already running process blocks launch without killing it', async () => {
    running = true
    await expect(coordinator.run(input(), signal())).rejects.toThrow('IOS_DEMO_RUN_PROCESS_RUNNING')
    expect(host.launchOnce).not.toHaveBeenCalled(); expect(host.verifyBaseline).not.toHaveBeenCalled(); expect(running).toBe(true)
  })
  it('unknown launch outcome stops host capture only and replay never retries', async () => {
    const request = input()
    vi.mocked(host.launchOnce).mockRejectedValue(new Error('LAUNCH_OUTCOME_UNKNOWN'))
    await expect(coordinator.run(request, signal())).rejects.toThrow('LAUNCH_OUTCOME_UNKNOWN')
    expect(host.closeCapture).toHaveBeenCalledTimes(1)
    expect(await coordinator.run(request, signal())).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(host.launchOnce).toHaveBeenCalledTimes(1)
  })
  it('cancellation during launch retains occupancy and prevents evidence promotion', async () => {
    const abort = new AbortController()
    vi.mocked(host.launchOnce).mockImplementation(async () => { abort.abort(); running = true; return 900 })
    await expect(coordinator.run(input(), abort.signal)).rejects.toThrow('IOS_DEMO_RUN_ABORTED')
    expect(host.collect).not.toHaveBeenCalled(); expect(host.closeCapture).toHaveBeenCalledTimes(1)
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1); expect(running).toBe(true)
  })
  it('capture cleanup failure prevents idle release even when App has exited', async () => {
    vi.mocked(host.collect).mockImplementation(async () => { running = false; return noEvidence })
    vi.mocked(host.closeCapture).mockRejectedValue(new Error('CAPTURE_CLOSE_FAILED'))
    await expect(coordinator.run(input(), signal())).rejects.toThrow('CAPTURE_CLOSE_FAILED')
    const id = String(db.db.prepare('SELECT run_id FROM ios_demo_sdk_runs').get()!.run_id)
    expect(store.get(id)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    await expect(coordinator.finishIfIdle(id, signal())).rejects.toThrow('IOS_DEMO_RUN_RELEASE_NOT_ALLOWED')
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
  it('capture startup failure still closes host capture and does not launch', async () => {
    vi.mocked(host.startCapture).mockRejectedValue(new Error('CAPTURE_NOT_READY'))
    await expect(coordinator.run(input(), signal())).rejects.toThrow('CAPTURE_NOT_READY')
    expect(host.closeCapture).toHaveBeenCalledTimes(1); expect(host.launchOnce).not.toHaveBeenCalled()
  })
  it('stale absence and changed installation never unlock or launch', async () => {
    vi.mocked(host.observe).mockResolvedValue({ target: application, observedAt: '2026-10-15T00:59:54.000Z',
      installationUrl: 'file:///demo', processIds: [], demoProcessAbsent: true })
    await expect(coordinator.run(input(), signal())).rejects.toThrow('IOS_DEMO_RUN_OBSERVATION_INVALID')
    expect(host.launchOnce).not.toHaveBeenCalled()
  })
  it('a new installation after execution prevents release', async () => {
    const record = await coordinator.run(input(), signal()); running = false
    vi.mocked(host.observe).mockResolvedValue({ target: application, observedAt: clock,
      installationUrl: 'file:///other-installation', processIds: [], demoProcessAbsent: true })
    await expect(coordinator.finishIfIdle(record.id, signal())).rejects.toThrow('IOS_DEMO_RUN_APPLICATION_CHANGED')
    expect(store.get(record.id)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
  it('refuses to release while a capture child has not settled', async () => {
    let settle!: () => void
    vi.mocked(host.closeCapture).mockImplementation(() => new Promise<void>(resolve => { settle = resolve }))
    const run = coordinator.run(input(), signal())
    await vi.waitFor(() => expect(host.closeCapture).toHaveBeenCalledTimes(1))
    const id = String(db.db.prepare('SELECT run_id FROM ios_demo_sdk_runs').get()!.run_id)
    await expect(coordinator.finishIfIdle(id, signal())).rejects.toThrow('IOS_DEMO_RUN_SETTLEMENT_UNPROVEN')
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
    settle(); await run
  })
  it('physical fence conflict stops all Host operations, without adopting another owner', async () => {
    const other = new IosDeviceFence(path.join(root, 'fences'))
    await other.runExclusive({ targetKey: key, leaseId: randomUUID(), ownerId: 'external-host', fencingToken: 1 }, signal(), async () => {})
    await expect(coordinator.run(input(), signal())).rejects.toThrow()
    expect(host.observe).not.toHaveBeenCalled(); expect(host.launchOnce).not.toHaveBeenCalled()
    expect(db.db.prepare('SELECT phase FROM ios_demo_sdk_runs').get()!.phase).toBe('recovery_required')
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
  it('restart cannot adopt waiting run or unlock original fence', async () => {
    const record = await coordinator.run(input(), signal())
    const restarted = new IosDemoSdkRunCoordinator(store, new IosDeviceFence(path.join(root, 'fences')), host, 'host-2', () => clock)
    await expect(restarted.finishIfIdle(record.id, signal())).rejects.toThrow('IOS_DEMO_RUN_SETTLEMENT_UNPROVEN')
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
  it('failed fence removal keeps SQL occupied in recovery state', async () => {
    const record = await coordinator.run(input(), signal()); running = false
    vi.spyOn(fence, 'releaseAfterIdle').mockRejectedValue(new Error('FENCE_RELEASE_FAILED'))
    await expect(coordinator.finishIfIdle(record.id, signal())).rejects.toThrow('FENCE_RELEASE_FAILED')
    expect(store.get(record.id)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(1)
  })
})


describe('real device-operation adapters with isolated SQL/fence and synthetic tools', () => {
  const appUrl = 'file:///private/var/containers/Bundle/Application/CE5D0F09-7867-4AC6-9549-14BBECB80CFD/VideoStabilizerDemo.app/'
  async function operations(c: IosDemoRunClaim) {
    const runner: ProcessRunner = { run: vi.fn(async (command, args) => {
      if (command === '/trusted/python3') {
        return { code: 0, stdout: JSON.stringify({ status: 'baseline_verified',
          target: { udid: application.udid, bundleId: application.bundleId }, importId: c.importId,
          ...c.input, expectedOutputAbsent: true, rootMp4Count: 1, sdkSuccessProven: false }), stderr: '' }
      }
      const kind = args[3]
      let result: unknown
      if (kind === 'details') result = { identifier: application.deviceIdentifier,
        hardwareProperties: { udid: application.udid, platform: 'iOS', deviceType: 'iPhone', reality: 'physical' },
        connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' },
        deviceProperties: { developerModeStatus: 'enabled', ddiServicesAvailable: true, bootState: 'booted' } }
      if (kind === 'apps') result = { deviceIdentifier: application.deviceIdentifier, matchingBundleIdentifier: application.bundleId,
        apps: [{ bundleIdentifier: application.bundleId, version: application.version, bundleVersion: application.bundleVersion, url: appUrl }] }
      if (kind === 'processes') result = { deviceIdentifier: application.deviceIdentifier, runningProcesses: [] }
      if (kind === 'launch') {
        // Assert the actual side-effect boundary, not just call order in a mock Host.
        expect(store.get(c.leaseId).phase).toBe('launch_requested')
        fence.assertHeld(c)
        result = { deviceIdentifier: application.deviceIdentifier,
          process: { processIdentifier: 900, executable: appUrl + application.executableName } }
      }
      if (!result) throw new Error('UNEXPECTED_TOOL_OPERATION')
      await writeFile(args[args.indexOf('--json-output') + 1], JSON.stringify({
        info: { jsonVersion: 3, outcome: 'success', arguments: args,
          commandType: kind === 'launch' ? 'devicectl.device.process.launch' : `devicectl.device.info.${kind}` }, result,
      }))
      return { code: 0, stdout: 'ignored stdout (pid: 7777)', stderr: '' }
    }) }
    const ops = new IosRawDemoDeviceOperations({ store, fence, runner, pythonPath: '/trusted/python3',
      baselineHelperPath: '/trusted/ios-demo-baseline.py', stagingRoot: await realpath(root), now: () => clock })
    return { ops, runner }
  }
  it('Host guard checks exact claim, allowed phase, deadline and recovery without writing state', () => {
    const c = claim()
    expect(store.assertHostOperation(c, ['reserved'])).toBe('reserved')
    expect(() => store.assertHostOperation({ ...c, input: { ...c.input, sha256: 'a'.repeat(64) } }, ['reserved'])).toThrow('OWNERSHIP_LOST')
    expect(() => store.assertHostOperation(c, ['running'])).toThrow('HOST_PHASE_INVALID')
    clock = '2026-10-15T01:05:00.000Z'
    expect(() => store.assertHostOperation(c, ['reserved'])).toThrow('DEADLINE_EXPIRED')
    clock = initialTime
    store.requireRecovery(c, 'TEST_FAILURE')
    expect(() => store.assertHostOperation(c, ['recovery_required'])).toThrow('HOST_PHASE_INVALID')
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
  })
  it('never accesses tools without the shared fence or with a forged SQL claim', async () => {
    const c = claim(), { ops, runner } = await operations(c)
    await expect(ops.observe(c, signal())).rejects.toThrow('FENCE_NOT_HELD')
    await fence.runExclusive(c, signal(), async () => {
      await expect(ops.verifyBaseline({ ...c, input: { ...c.input, sha256: 'a'.repeat(64) } }, signal())).rejects.toThrow('OWNERSHIP_LOST')
    })
    expect(runner.run).not.toHaveBeenCalled()
  })
  it('does not launch before durable intent or after baseline invalidates the old observation', async () => {
    const c = claim(), { ops, runner } = await operations(c)
    await fence.runExclusive(c, signal(), async () => {
      await ops.observe(c, signal())
      await expect(ops.launchOnce(c, signal())).rejects.toThrow('HOST_PHASE_INVALID')
      await ops.verifyBaseline(c, signal())
      store.beginLaunch(c)
      await expect(ops.launchOnce(c, signal())).rejects.toThrow('PRELAUNCH_OBSERVATION_REQUIRED')
    })
    expect(vi.mocked(runner.run).mock.calls.filter(([, args]) => args.includes('launch'))).toHaveLength(0)
  })
  it('cannot substitute a fresh process observation for verified input baseline', async () => {
    const c = claim(), { ops, runner } = await operations(c)
    await fence.runExclusive(c, signal(), async () => {
      await ops.observe(c, signal())
      store.beginLaunch(c)
      await expect(ops.launchOnce(c, signal())).rejects.toThrow('PRELAUNCH_OBSERVATION_REQUIRED')
    })
    expect(vi.mocked(runner.run).mock.calls.filter(([, args]) => args.includes('launch'))).toHaveLength(0)
  })
  it('deadline expiry after intent still prevents the physical launch', async () => {
    const c = claim(), { ops, runner } = await operations(c)
    await fence.runExclusive(c, signal(), async () => {
      await ops.verifyBaseline(c, signal())
      await ops.observe(c, signal())
      store.beginLaunch(c)
      clock = '2026-10-15T01:05:00.000Z'
      await expect(ops.launchOnce(c, signal())).rejects.toThrow('DEADLINE_EXPIRED')
    })
    expect(vi.mocked(runner.run).mock.calls.filter(([, args]) => args.includes('launch'))).toHaveLength(0)
  })
  it('launches once after a fresh post-baseline observation and rejects reuse', async () => {
    const c = claim(), { ops, runner } = await operations(c)
    await fence.runExclusive(c, signal(), async () => {
      await ops.verifyBaseline(c, signal())
      await ops.observe(c, signal())
      store.beginLaunch(c)
      await expect(ops.launchOnce(c, signal())).resolves.toBe(900)
      await expect(ops.launchOnce(c, signal())).rejects.toThrow('PRELAUNCH_OBSERVATION_REQUIRED')
      store.recordLaunched(c, 900)
    })
    expect(vi.mocked(runner.run).mock.calls.filter(([, args]) => args.includes('launch'))).toHaveLength(1)
    expect(store.get(c.leaseId)).toMatchObject({ phase: 'running', processId: 900, sdkSuccessProven: false, reservationHeld: true })
  })
  it('runs the new device adapters inside the existing coordinator; capture/collection remain explicitly mocked', async () => {
    // Use the already-reserved claim through a one-use reserve spy, not production replay admission.
    const c = claim(), { ops, runner } = await operations(c)
    const reserve = vi.spyOn(store, 'reserve').mockReturnValueOnce({ record: store.get(c.leaseId), claim: c })
    const hostWithMockCapture: IosRawDemoHost = {
      observe: (claim, signal) => ops.observe(claim, signal),
      verifyBaseline: (claim, signal) => ops.verifyBaseline(claim, signal),
      launchOnce: (claim, signal) => ops.launchOnce(claim, signal),
      startCapture: vi.fn(async () => {}), collect: vi.fn(async () => noEvidence), closeCapture: vi.fn(async () => {}),
    }
    const bound = new IosDemoSdkRunCoordinator(store, fence, hostWithMockCapture, c.ownerId, () => clock)
    const record = await bound.run(input(), signal())
    reserve.mockRestore()
    expect(record).toMatchObject({ phase: 'completed', processId: 900, reservationHeld: false, sdkSuccessProven: false })
    expect(vi.mocked(runner.run).mock.calls.filter(([, args]) => args.includes('launch'))).toHaveLength(1)
    expect(hostWithMockCapture.startCapture).toHaveBeenCalledTimes(1)
    expect(await readdir(path.join(root, 'fences'))).toHaveLength(0)
  })
})
