import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { iosExecutionAdmissionsMigration } from './migrations/030-ios-execution-admissions.js'
import {
  IOS_REQUIRED_EXECUTION_GATES,
  IOS_REQUIRED_INSTALLATION_GATES,
  IosTaskExecutionLeaseStore,
  type IosExecutionGateAssertion,
} from './stores/ios-task-execution-lease-store.js'

const now0 = '2026-10-13T01:00:00.000Z'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

let directory: string
let db: PlatformDatabase
let store: IosTaskExecutionLeaseStore
let assertion: IosExecutionGateAssertion
let clock: string

function gates() {
  return Object.fromEntries(IOS_REQUIRED_EXECUTION_GATES.map(key => [key, true])) as IosExecutionGateAssertion['gates']
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'ios-execution-lease-'))
  clock = now0
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.prepare(`INSERT INTO devices
    (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'iPhone 17 Pro', 'Apple', '26', 0, 'arm64', 'xctest', 1, '00008150-000404A80E62401C', 'ios')`).run()
  const video = db.artifacts.insert({ kind: 'video', originalName: 'clip.mp4', mimeType: 'video/mp4', storagePath: '/tmp/clip.mp4', sizeBytes: 4, sha256: 'd'.repeat(64) })
  const app = db.artifacts.insert({ kind: 'ios_app', originalName: 'Demo.app', mimeType: 'application/x-ios-app-directory', storagePath: '/tmp/Demo.app', sizeBytes: 4, sha256: 'e'.repeat(64), packageName: 'com.example.demo' })
  const spec = {
    schemaVersion: 1, preparationMode: 'xcode_project',
    template: { id: 'demo', version: 'v1', snapshotSha256: 'a'.repeat(64) },
    build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo' },
    sdk: { name: 'SDK.framework', version: 'v1', sha256: 'b'.repeat(64) }, resources: { count: 0, sha256: 'c'.repeat(64) },
    protocolId: 'manifest-v1', deviceId: 'iphone', videos: [{ artifactId: video.id, sizeBytes: 4, sha256: video.sha256 }],
  }
  const specificationSha256 = digest(spec)
  const productSha256 = app.sha256
  const at = now0
  db.db.prepare(`INSERT INTO ios_xcode_preparations
    (id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
    VALUES ('prep-1', ?, ?, ?, ?, '[]', 'awaiting_execution_gates', ?, ?)`).run(randomUUID(), specificationSha256, specificationSha256, JSON.stringify(spec), at, at)
  db.db.prepare(`INSERT INTO ios_xcode_builds
    (id, preparation_id, request_id, specification_sha256, status, created_at, updated_at, private_result_json)
    VALUES ('build-1', 'prep-1', ?, ?, 'accepted', ?, ?, '{}')`).run(randomUUID(), specificationSha256, at, at)
  db.db.prepare(`INSERT INTO ios_xcode_products(build_id, artifact_id, product_sha256, created_at)
    VALUES ('build-1', ?, ?, ?)`).run(app.id, productSha256, at)
  db.db.prepare(`INSERT INTO tasks
    (id, name, platform, apk_artifact_id, video_artifact_id, execution_mode, xcode_scheme, xcode_configuration,
     connection_mode, timeout_seconds, status, progress, created_at, updated_at)
    VALUES ('task-1', 'formal iOS task', 'ios', ?, ?, 'xcode_project', 'Demo', 'Debug', 'usb', 300, 'awaiting_gates', 0, ?, ?)`).run(app.id, video.id, at, at)
  db.db.prepare(`INSERT INTO device_runs(id, task_id, device_id, status, progress) VALUES ('run-1', 'task-1', 'iphone', 'queued', 0)`).run()
  db.db.prepare(`INSERT INTO ios_xcode_task_promotions
    (preparation_id, build_id, request_id, specification_sha256, product_sha256, task_id, created_at)
    VALUES ('prep-1', 'build-1', ?, ?, ?, 'task-1', ?)`).run(randomUUID(), specificationSha256, productSha256, at)
  db.db.prepare(`INSERT INTO ios_task_device_checks
    (id, request_id, task_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256,
     status, created_at, deadline_at, finished_at, observation_json)
    VALUES ('check-1', ?, 'task-1', 'iphone', ?, 'probe-owner', 1, ?, ?, 'observed', ?, ?, ?, ?)`).run(
      randomUUID(), createHash('sha256').update('00008150-000404A80E62401C').digest('hex'), specificationSha256, productSha256,
      at, new Date(Date.parse(at) + 90_000).toISOString(), at,
      JSON.stringify({ status: 'prerequisites_observed', observedAt: at, blockers: [], appInstalled: true }),
    )
  // Migration 024 deliberately keeps this transition closed until the future
  // gate-opening service is wired. The fixture models that future transition.
  db.db.exec('DROP TRIGGER ios_xcode_task_activation_closed')
  db.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = 'task-1'").run()
  store = new IosTaskExecutionLeaseStore(db.db, () => clock)
  assertion = {
    checkId: 'check-1', target: { udid: '00008150-000404A80E62401C', bundleId: 'com.example.demo' },
    specificationSha256, productSha256, observedAt: at, gates: gates(),
  }
})

afterEach(async () => {
  db.close()
  await rm(directory, { recursive: true, force: true })
})

describe('IosTaskExecutionLeaseStore', () => {
  it('does not treat a device check as execution authorization', () => {
    const incomplete = { ...assertion, gates: { ...assertion.gates, developerTrustConfirmed: false } }
    expect(() => store.acquire('task-1', 'run-1', randomUUID(), 'runner-1', incomplete, 60_000)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_GATES_NOT_CONFIRMED' }))
    expect(store.latest('task-1')).toBeNull()
  })

  it('acquires one durable lease, fences replays, and records the lifecycle', () => {
    const first = store.acquire('task-1', 'run-1', 'request-1', 'runner-1', assertion, 60_000)
    const replay = store.acquire('task-1', 'run-1', 'request-1', 'runner-1', assertion, 60_000)
    expect(replay.claim).toEqual(first.claim)
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_task_execution_leases').get()).toMatchObject({ n: 1 })

    store.transition(first.claim, 'installing')
    store.transition(first.claim, 'transferring')
    store.transition(first.claim, 'launching')
    store.transition(first.claim, 'executing')
    store.transition(first.claim, 'collecting')
    store.transition(first.claim, 'releasing')
    const released = store.release(first.claim, {
      leaseId: first.claim.leaseId, fencingToken: first.claim.fencingToken,
      target: assertion.target, noActiveOperations: true, observedAt: clock,
    })
    expect(released.phase).toBe('released')
    expect(released.recoveryRequired).toBe(false)
    expect(released.events.map(event => event.type)).toEqual([
      'acquired', 'phase_changed', 'phase_changed', 'phase_changed', 'phase_changed', 'phase_changed', 'phase_changed', 'released',
    ])
  })

  it('never releases without same-lease physical idle proof and does not auto-take over expiry', () => {
    const first = store.acquire('task-1', 'run-1', 'request-2', 'runner-1', assertion, 10_000)
    clock = new Date(Date.parse(clock) + 11_000).toISOString()
    expect(store.get(first.claim.leaseId)?.recoveryRequired).toBe(true)
    expect(() => store.renew(first.claim)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
    expect(() => store.acquire('task-1', 'run-1', 'request-3', 'runner-2', { ...assertion, observedAt: clock }, 60_000)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
    expect(() => store.release(first.claim, {
      leaseId: first.claim.leaseId, fencingToken: first.claim.fencingToken,
      target: assertion.target, noActiveOperations: false, observedAt: clock,
    })).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_IDLE_NOT_CONFIRMED' }))
    expect(store.get(first.claim.leaseId)?.phase).toBe('reserved')
    store.markRecoveryRequired(first.claim, 'IOS_RUN_STOP_TIMEOUT')
    expect(store.get(first.claim.leaseId)?.phase).toBe('recovery_required')
  })

  it('retains lease audit and rejects stale fencing identities', () => {
    const first = store.acquire('task-1', 'run-1', 'request-4', 'runner-1', assertion, 60_000)
    expect(() => store.transition({ ...first.claim, fencingToken: first.claim.fencingToken + 1 }, 'installing')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_FENCE_MISMATCH' }))
    expect(() => db.db.prepare('DELETE FROM ios_task_execution_leases WHERE lease_id = ?').run(first.claim.leaseId)).toThrow('audit is retained')
    expect(() => db.db.prepare('DELETE FROM ios_task_execution_lease_events WHERE lease_id = ?').run(first.claim.leaseId)).toThrow('events are retained')
  })
  it('checks the current renewed deadline rather than the stale claim snapshot', () => {
    const { claim } = store.acquire('task-1', 'run-1', 'request-renew', 'runner-1', assertion, 10_000)
    clock = new Date(Date.parse(clock) + 5_000).toISOString()
    store.renew(claim, 60_000)
    clock = new Date(Date.parse(clock) + 6_000).toISOString()
    expect(() => store.assertExecutable(claim, 'reserved')).not.toThrow()
    expect(() => store.transition(claim, 'installing')).not.toThrow()
    expect(() => store.assertExecutable(claim, 'transferring')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_PHASE_INVALID' }))
  })

  it('does not advance or renew a recovery-required lease before its original expiry', () => {
    const { claim } = store.acquire('task-1', 'run-1', 'request-recovery', 'runner-1', assertion, 60_000)
    store.markRecoveryRequired(claim, 'IOS_XCODE_RUN_FAILED')
    expect(() => store.assertExecutable(claim)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
    expect(() => store.renew(claim)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
    expect(() => store.transition(claim, 'installing')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
  })

  it('blocks stage advancement after expiry without releasing the physical device', () => {
    const { claim } = store.acquire('task-1', 'run-1', 'request-expired', 'runner-1', assertion, 10_000)
    clock = new Date(Date.parse(clock) + 10_000).toISOString()
    expect(() => store.transition(claim, 'installing')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_RECOVERY_REQUIRED' }))
    expect(store.get(claim.leaseId)?.phase).toBe('reserved')
    expect(store.get(claim.leaseId)?.releasedAt).toBeUndefined()
    store.markRecoveryRequired(claim, 'IOS_XCODE_OPERATION_TIMEOUT')
  })

  it.each(['requestId', 'deviceId', 'bundleId', 'targetKey', 'specificationSha256', 'productSha256'] as const)('rejects a forged %s in a lease claim', key => {
    const { claim } = store.acquire('task-1', 'run-1', 'request-forged', 'runner-1', assertion, 60_000)
    expect(() => store.assertExecutable({ ...claim, [key]: 'forged' })).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_FENCE_MISMATCH' }))
  })

  it('fails closed for installation admission until migration 030 is explicitly deployed', () => {
    expect(() => store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', assertion))
      .toThrowError(expect.objectContaining({ code: 'IOS_INSTALLATION_ADMISSION_NOT_CONFIGURED' }))
    expect(store.latest('task-1')).toBeNull()
  })

  it('blocks device operations after task cancellation but permits same-lease idle recovery', () => {
    const { claim } = store.acquire('task-1', 'run-1', 'request-cancel', 'runner-1', assertion, 60_000)
    db.db.prepare("UPDATE tasks SET status='cancelled' WHERE id='task-1'").run()
    expect(() => store.assertExecutable(claim)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_TASK_NOT_ACTIVE' }))
    expect(() => store.renew(claim)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_TASK_NOT_ACTIVE' }))
    store.markRecoveryRequired(claim, 'IOS_XCODE_EXECUTION_ABORTED')
    expect(store.release(claim, { leaseId: claim.leaseId, fencingToken: claim.fencingToken, target: assertion.target,
      noActiveOperations: true, observedAt: clock }).phase).toBe('released')
  })

})


describe('durable installation admission', () => {
  beforeEach(() => {
    db.db.exec(iosExecutionAdmissionsMigration)
    db.db.prepare(`INSERT INTO ios_task_device_checks
      SELECT 'check-install', 'request-install-check', task_id, device_id, target_key, owner_id,
        fencing_token, specification_sha256, product_sha256, 'blocked', created_at, deadline_at,
        finished_at, NULL, ? FROM ios_task_device_checks WHERE id = 'check-1'`).run(JSON.stringify({
          status: 'app_missing', observedAt: clock, blockers: ['DEMO_APP_NOT_INSTALLED'], appInstalled: false,
        }))
    assertion = { ...assertion, checkId: 'check-install' }
  })

  it('permits first installation but requires a fresh same-lease confirmation before video transfer', () => {
    const preinstall = { ...assertion, gates: { ...assertion.gates, appInstalled: false,
      developerTrustConfirmed: false, afcAccessConfirmed: false, applicationIdentityConfirmed: false } }
    const { claim } = store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', preinstall)
    store.transition(claim, 'installing')
    const restarted = new IosTaskExecutionLeaseStore(db.db, () => clock)
    expect(() => restarted.transition(claim, 'transferring')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_INSTALLATION_ONLY' }))
    expect(restarted.get(claim.leaseId)?.phase).toBe('installing')
    restarted.recordInstallationCompleted(claim)
    restarted.confirmInstalled(claim, { ...assertion, leaseId: claim.leaseId, fencingToken: claim.fencingToken })
    expect(() => restarted.transition(claim, 'transferring')).not.toThrow()
    const audit = db.db.prepare('SELECT * FROM ios_task_execution_admissions WHERE lease_id = ?').get(claim.leaseId)!
    expect(audit.stage).toBe('execution')
    expect(JSON.parse(String(audit.installation_json)).gates.appInstalled).toBe(false)
    expect(JSON.parse(String(audit.confirmation_json)).gates.appInstalled).toBe(true)
    // Historical observation is retained, not rewritten to pretend the app was installed.
    expect(db.db.prepare("SELECT status FROM ios_task_device_checks WHERE id='check-install'").get()?.status).toBe('blocked')
  })

  it.each(IOS_REQUIRED_INSTALLATION_GATES)('rejects installation admission when %s is not confirmed', gate => {
    expect(() => store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', {
      ...assertion, gates: { ...assertion.gates, [gate]: false },
    })).toThrowError(expect.objectContaining({ code: 'IOS_INSTALLATION_GATES_NOT_CONFIRMED' }))
    expect(store.latest('task-1')).toBeNull()
  })

  it('requires durable install completion and rejects proof observed during installation', () => {
    const { claim } = store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', assertion)
    store.transition(claim, 'installing')
    const duringInstall = { ...assertion, leaseId: claim.leaseId, fencingToken: claim.fencingToken }
    expect(() => store.confirmInstalled(claim, duringInstall)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_POST_INSTALL_NOT_CONFIRMED' }))
    clock = new Date(Date.parse(now0) + 1_000).toISOString()
    store.recordInstallationCompleted(claim)
    const restarted = new IosTaskExecutionLeaseStore(db.db, () => clock)
    expect(() => restarted.confirmInstalled(claim, duringInstall)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_POST_INSTALL_NOT_CONFIRMED' }))
    restarted.confirmInstalled(claim, { ...duringInstall, observedAt: clock })
    expect(() => restarted.transition(claim, 'transferring')).not.toThrow()
  })

  it.each(['leaseId', 'fencingToken', 'checkId', 'target', 'specificationSha256', 'productSha256', 'observedAt', 'gates'] as const)(
    'retains installation-only authority for invalid post-install %s', field => {
      const { claim } = store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', assertion)
      store.transition(claim, 'installing')
      store.recordInstallationCompleted(claim)
      const proof = { ...structuredClone(assertion), leaseId: claim.leaseId, fencingToken: claim.fencingToken }
      if (field === 'fencingToken') proof.fencingToken++
      else if (field === 'target') proof.target.udid = '00008150-0000000000000000'
      else if (field === 'observedAt') proof.observedAt = new Date(Date.parse(clock) + 1_000).toISOString()
      else if (field === 'gates') proof.gates.developerTrustConfirmed = false
      else proof[field] = 'other'
      expect(() => store.confirmInstalled(claim, proof)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_POST_INSTALL_NOT_CONFIRMED' }))
      expect(() => store.transition(claim, 'transferring')).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_INSTALLATION_ONLY' }))
      expect(db.db.prepare('SELECT stage, confirmation_json FROM ios_task_execution_admissions').get()).toMatchObject({ stage: 'installation', confirmation_json: null })
    })

  it('retains immutable completion and execution evidence and disallows re-confirmation', () => {
    const { claim } = store.acquireForInstallation('task-1', 'run-1', 'install-request', 'runner', assertion)
    store.transition(claim, 'installing')
    store.recordInstallationCompleted(claim)
    expect(() => store.recordInstallationCompleted(claim)).toThrow()
    expect(() => db.db.prepare('UPDATE ios_task_execution_admissions SET installation_completed_at = ?').run(clock)).toThrow('completion is immutable')
    store.confirmInstalled(claim, { ...assertion, leaseId: claim.leaseId, fencingToken: claim.fencingToken })
    expect(() => store.confirmInstalled(claim, { ...assertion, leaseId: claim.leaseId, fencingToken: claim.fencingToken })).toThrow()
    expect(() => db.db.prepare("UPDATE ios_task_execution_admissions SET stage='installation', confirmed_at=NULL, confirmation_json=NULL").run()).toThrow('terminal')
    expect(() => db.db.prepare('DELETE FROM ios_task_execution_admissions').run()).toThrow('audit is retained')
  })

  it('does not weaken the original all-gates acquisition path', () => {
    expect(() => store.acquire('task-1', 'run-1', 'legacy', 'runner', assertion)).toThrowError(expect.objectContaining({ code: 'IOS_EXECUTION_CHECK_NOT_OBSERVED' }))
    expect(store.latest('task-1')).toBeNull()
  })
})
