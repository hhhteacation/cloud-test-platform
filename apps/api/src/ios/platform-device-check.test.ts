import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { registerIosXcodeRoutes } from '../routes/ios-xcode-routes.js'
import type { IosXcodeCatalogService } from './xcode-catalog.js'
import { IosXcodePreparationService } from './xcode-preparations.js'
import type { IosXcodePreflight } from './xcode-contract.js'
import type { SignedBuildEvidence } from './signed-build.js'
import { IosPlatformTaskPromotionService } from './platform-task-promotion.js'
import { inventoryBuildProduct } from './unsigned-build.js'
import { IosPlatformDeviceCheckService } from './platform-device-check.js'
import { IosTaskDeviceCheckStore } from '../database/stores/ios-task-device-check-store.js'
import { iosTaskDeviceChecksMigration } from '../database/migrations/025-ios-task-device-checks.js'
import { registerIosTaskDeviceCheckRoutes } from '../routes/ios-task-device-check-routes.js'
import type { IosDeviceReadinessObservation } from './device-readiness.js'
import { DatabaseSync } from 'node:sqlite'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
let directory: string, db: PlatformDatabase, app: FastifyInstance, service: IosPlatformTaskPromotionService
let prepId: string, buildId: string, spec: IosXcodePreflight['specification'], product: NonNullable<SignedBuildEvidence['product']>
const input = () => ({ requestId: randomUUID(), expectedSpecificationSha256: digest(spec), expectedProductSha256: product.sha256 })
const endpoint = () => `/api/ios/xcode/preparations/${prepId}/builds/${buildId}/task`
const post = (payload: unknown = input()) => app.inject({ method: 'POST', url: endpoint(), payload: payload as Record<string, unknown> })
beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ios-promote-')))
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.prepare(`INSERT INTO devices(id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'Isolated iPhone', 'Apple', '26', 0, 'arm64', 'xctest', 1, '00008150-000404A80E62401C', 'ios')`).run()
  const video = db.artifacts.insert({ kind: 'video', originalName: 'clip.mp4', mimeType: 'video/mp4', storagePath: path.join(directory, 'clip.mp4'), sizeBytes: 4, sha256: 'd'.repeat(64) })
  spec = { schemaVersion: 1, preparationMode: 'xcode_project', template: { id: 'demo', version: 'v1', snapshotSha256: 'a'.repeat(64) }, build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo' }, sdk: { name: 'SDK.framework', version: 'v1', sha256: 'b'.repeat(64) }, resources: { count: 0, sha256: 'c'.repeat(64) }, protocolId: 'manifest-v1', deviceId: 'iphone', videos: [{ artifactId: video.id, sizeBytes: 4, sha256: video.sha256 }] }
  prepId = db.iosXcodePreparations.create(randomUUID(), digest(spec), { configurationValid: true, executionEnabled: false, checkedAt: new Date().toISOString(), specificationSha256: digest(spec), specification: spec, blockers: [] }).id
  const runDirectory = path.join(directory, 'build-run'), appPath = path.join(runDirectory, 'Demo.app')
  await mkdir(appPath, { recursive: true }); await writeFile(path.join(appPath, 'Info.plist'), 'test-info')
  const files = await inventoryBuildProduct(appPath)
  product = { path: appPath, sha256: digest(files), bundleId: spec.build.bundleId, certificateSha256: 'b'.repeat(64), profileSha256: 'c'.repeat(64), files }
  const build = db.iosXcodeBuilds.create(prepId, randomUUID(), digest(spec)).record
  buildId = build.id; db.iosXcodeBuilds.start(buildId)
  db.iosXcodeBuilds.finish(buildId, 'accepted', undefined, { runDirectory, approvalSha256: 'a'.repeat(64), product })
  service = new IosPlatformTaskPromotionService(db.iosXcodeTaskPromotions, db.iosXcodeBuilds, directory)
  app = Fastify(); const catalog = {} as IosXcodeCatalogService
  registerIosXcodeRoutes(app, catalog, new IosXcodePreparationService(catalog, db.iosXcodePreparations, undefined, service), undefined, service)
})
afterEach(async () => { await checks?.close(5); await app?.close(); db.close(); await rm(directory, { recursive: true, force: true }) })


let checks: IosPlatformDeviceCheckService, store: IosTaskDeviceCheckStore, taskId: string
let clock: string, observer: ReturnType<typeof vi.fn>
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const gateUrl = () => `/api/ios/xcode/tasks/${taskId}/device-check`
const request = (requestId = randomUUID()) => checks.request(taskId, { requestId })
const result = (target = { udid: '00008150-000404A80E62401C', bundleId: 'com.example.demo' }): IosDeviceReadinessObservation => ({
  status: 'prerequisites_observed', observedAt: clock, target, blockers: [], executionEnabled: false, installAuthorized: false,
  device: { identifier: '00008150-000404A80E62401C', name: 'iPhone 17 Pro', model: 'iPhone18,1', osVersion: '26.0', pairing: 'paired', developerMode: 'enabled', transport: 'wired', tunnel: 'connected', ddiAvailable: true },
  app: { installed: true, version: '1.2.3', bundleVersion: '42' }, unknownChecks: ['screen_lock', 'application_identity_and_protocol', 'developer_trust', 'afc_access', 'exclusive_ownership_and_idle'],
})
describe('formal task device checks, persistent probe reservations and no execution grant', () => {
  beforeEach(async () => {
    // Works before and after formal registration of migration025.
    if (!db.db.prepare("SELECT name FROM sqlite_master WHERE name='ios_task_device_checks'").get()) db.db.exec(iosTaskDeviceChecksMigration)
    taskId = (await service.request(prepId, buildId, input())).id
    clock = new Date().toISOString()
    store = new IosTaskDeviceCheckStore(db.db, () => clock)
    observer = vi.fn(async (target) => result(target))
    checks = new IosPlatformDeviceCheckService(store, observer)
    registerIosTaskDeviceCheckRoutes(app, checks)
  })
  it('explicit POST persists observation on a real held task; GET and replay never start a probe or queue it', async () => {
    expect((await app.inject(gateUrl())).json()).toBe(null); expect(observer).not.toHaveBeenCalled()
    const command = { requestId: randomUUID() }
    const response = await app.inject({ method: 'POST', url: gateUrl(), payload: command })
    expect(response.statusCode).toBe(202); expect(response.headers['cache-control']).toBe('no-store')
    await settle()
    const latest = (await app.inject(gateUrl())).json()
    expect(latest).toMatchObject({ taskId, status: 'observed', reservationHeld: false, observation: { status: 'prerequisites_observed', appInstalled: true, device: { name: 'iPhone 17 Pro', transport: 'wired' }, app: { version: '1.2.3', bundleVersion: '42' } }, executionEnabled: false, installAuthorized: false })
    expect(latest.unknownChecks).toHaveLength(5)
    expect(latest.observation).toMatchObject({ observedAt: clock, device: { model: 'iPhone18,1', osVersion: '26.0', pairing: 'paired', developerMode: 'enabled', transport: 'wired', tunnel: 'connected', ddiAvailable: true }, app: { version: '1.2.3', bundleVersion: '42' } })
    expect(JSON.stringify(latest)).not.toContain('00008150'); expect(JSON.stringify(latest)).not.toContain(directory)
    const replay = await app.inject({ method: 'POST', url: gateUrl(), payload: command })
    expect(replay.json().id).toBe(latest.id); expect(observer).toHaveBeenCalledTimes(1)
    expect(db.getTask(taskId)?.status).toBe('awaiting_gates'); expect(db.listQueuedDeviceRunJobs()).toEqual([])
    expect(() => db.db.prepare("UPDATE tasks SET status='queued' WHERE id=?").run(taskId)).toThrow('gates are not connected')
  })
  it.each([null, {}, { requestId: 'bad' }, { requestId: randomUUID(), udid: 'injected' }, { requestId: randomUUID(), ready: true }, { requestId: randomUUID(), installAuthorized: true }])('rejects browser-supplied targets/authority or invalid request %j', async payload => {
    const response = await app.inject({ method: 'POST', url: gateUrl(), payload: JSON.stringify(payload), headers: { 'content-type': 'application/json' } })
    expect(response.statusCode).toBe(400); expect(observer).not.toHaveBeenCalled()
  })
  it('canonicalizes UUID case so the same submission cannot issue another physical check', async () => {
    const id = randomUUID(); const first = request(id); await settle()
    expect(request(id.toUpperCase() as typeof id).id).toBe(first.id); expect(observer).toHaveBeenCalledTimes(1)
  })
  it.each(['queued', 'running'])('refuses a probe while an existing formal device task is %s', status => {
    db.db.prepare(`INSERT INTO tasks(id,name,apk_artifact_id,video_artifact_id,status,created_at,updated_at,platform,execution_mode)
      SELECT 'busy','Busy',apk_artifact_id,video_artifact_id,?,created_at,updated_at,'ios','ipa' FROM tasks WHERE id=?`).run(status,taskId)
    db.db.prepare(`INSERT INTO device_runs(id,task_id,device_id,status,progress) VALUES ('busy-run','busy','iphone',?,0)`).run(status)
    expect(() => request()).toThrow('排队或运行任务'); expect(observer).not.toHaveBeenCalled()
    expect(store.latest(taskId)).toBe(null)
  })
  it('device prerequisites blocked never become observed and never authorize trust or installation', async () => {
    observer.mockResolvedValue({ ...result(), status: 'device_blocked', app: undefined, blockers: ['DEVELOPER_MODE_NOT_CONFIRMED'] })
    request(); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'blocked', reservationHeld: false, observation: { blockers: ['DEVELOPER_MODE_NOT_CONFIRMED'] }, executionEnabled: false, installAuthorized: false })
    expect(store.latest(taskId)?.unknownChecks).toContain('developer_trust')
  })
  it('serializes independent API owners and never steals expired reservations after restart', async () => {
    observer.mockImplementation(() => new Promise(() => {}))
    const first = request(); await settle()
    const otherDb = new DatabaseSync(path.join(directory, 'isolated.sqlite'))
    try {
      const other = new IosTaskDeviceCheckStore(otherDb, () => clock)
      expect(() => other.begin(taskId, randomUUID(), 'other-owner')).toThrow('仍占用预约')
      clock = new Date(Date.parse(clock) + 91_000).toISOString()
      expect(other.latest(taskId)).toMatchObject({ id: first.id, recoveryRequired: true, reservationHeld: true })
      expect(() => other.begin(taskId, randomUUID(), 'restarted-owner')).toThrow('仍占用预约')
      expect(observer).toHaveBeenCalledTimes(1)
    } finally { otherDb.close() }
  })
  it('requires scoped fence/owner and settled completion before release; fences increase after release', () => {
    const first = store.begin(taskId, randomUUID(), 'owner').claim!
    expect(() => store.settle({ ...first, ownerId: 'other' }, result())).toThrow('预约已失效')
    expect(() => store.settle({ ...first, fencingToken: first.fencingToken + 1 }, result())).toThrow('预约已失效')
    expect(store.latest(taskId)?.reservationHeld).toBe(true)
    store.settle(first, result())
    const second = store.begin(taskId, randomUUID(), 'owner').claim!
    expect(second.fencingToken).toBe(first.fencingToken + 1)
    expect(() => store.settle(first, result())).toThrow('预约已失效')
    expect(store.latest(taskId)?.reservationHeld).toBe(true)
    store.settle(second, result())
  })
  it('cancelled tasks reject late observations, without turning into observed/passed or leaving a settled reservation', async () => {
    let resolve!: (value: IosDeviceReadinessObservation) => void
    observer.mockImplementation(() => new Promise(r => { resolve = r }))
    request(); await settle(); db.cancelTask(taskId); resolve(result()); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'cancelled', reservationHeld: false, failureCode: 'IOS_CHECK_TASK_CANCELLED' })
    expect(store.latest(taskId)?.observation).toBeUndefined(); expect(() => request()).toThrow('等待门禁')
  })
  it('rejects changed target identity after observation instead of checking or trusting a different phone', async () => {
    let resolve!: (value: IosDeviceReadinessObservation) => void
    observer.mockImplementation(() => new Promise(r => { resolve = r }))
    request(); await settle(); db.db.prepare("UPDATE devices SET serial='00008150-000404A80E62402C' WHERE id='iphone'").run()
    resolve(result()); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'blocked', failureCode: 'IOS_CHECK_TARGET_CHANGED', reservationHeld: false })
    expect(observer.mock.calls[0][0].udid).toBe('00008150-000404A80E62401C')
  })
  it.each(['identity', 'stale', 'authority'] as const)('rejects mismatched/stale observations or forged authority: %s', async kind => {
    const value = result()
    if (kind === 'identity') value.target.udid = '00008150-000404A80E62402C'
    if (kind === 'stale') value.observedAt = new Date(Date.parse(clock) - 6000).toISOString()
    if (kind === 'authority') Object.assign(value, { executionEnabled: true })
    observer.mockResolvedValue(value); request(); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'blocked', failureCode: 'IOS_CHECK_OBSERVATION_INVALID', reservationHeld: false })
  })
  it.each(['status', 'blockers', 'private', 'target', 'contradiction', 'app'] as const)('fails closed on malformed runtime observations: %s', async kind => {
    const value = result()
    if (kind === 'status') Object.assign(value, { status: 'ready' })
    if (kind === 'blockers') Object.assign(value, { blockers: 'not-an-array' })
    if (kind === 'private') value.blockers = ['private /path/UDID']
    if (kind === 'target') Object.assign(value, { target: null })
    if (kind === 'contradiction') value.blockers = ['PAIRING_NOT_CONFIRMED']
    if (kind === 'app') Object.assign(value, { app: { installed: 'yes' } })
    observer.mockResolvedValue(value); request(); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'blocked', failureCode: 'IOS_CHECK_OBSERVATION_INVALID', reservationHeld: false })
    expect(store.latest(taskId)?.observation).toBeUndefined()
  })
  it('retains audit when a task is deleted, but releases a physically settled probe and refuses replay resurrection', async () => {
    let resolve!: (value: IosDeviceReadinessObservation) => void
    observer.mockImplementation(() => new Promise(r => { resolve = r }))
    const id = randomUUID(); request(id); await settle()
    db.db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
    resolve(result()); await settle()
    expect(db.db.prepare('SELECT status FROM ios_task_device_checks WHERE task_id=?').get(taskId)).toMatchObject({ status: 'cancelled' })
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_device_probe_reservations').get()?.n).toBe(0)
    expect(() => request(id)).toThrow('不存在'); expect(observer).toHaveBeenCalledTimes(1)
  })
  it('request UUID is scoped to its original task, never redirects an observer', async () => {
    const id = randomUUID(); request(id); await settle()
    expect(() => checks.request('different-task', { requestId: id })).toThrow('其他任务')
    expect(observer).toHaveBeenCalledTimes(1)
  })
  it('missing apps and failed observation remain blocked, never device-ready', async () => {
    observer.mockResolvedValue({ ...result(), status: 'app_missing', blockers: ['DEMO_APP_NOT_INSTALLED'], app: { installed: false } })
    request(); await settle(); expect(store.latest(taskId)).toMatchObject({ status: 'blocked', observation: { status: 'app_missing' } })
    observer.mockRejectedValue(new Error('private command /path and UDID'))
    request(); await settle(); expect(store.latest(taskId)).toMatchObject({ status: 'blocked', failureCode: 'IOS_CHECK_OBSERVATION_FAILED', reservationHeld: false })
    expect(JSON.stringify(store.latest(taskId))).not.toContain('private command')
  })
  it('does not accept a late check as valid, but a truly settled observer can release its expired reservation', async () => {
    let resolve!: (value: IosDeviceReadinessObservation) => void
    observer.mockImplementation(() => new Promise(r => { resolve = r }))
    request(); await settle(); clock = new Date(Date.parse(clock) + 91_000).toISOString(); resolve(result()); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'blocked', failureCode: 'IOS_CHECK_DEADLINE_EXCEEDED', reservationHeld: false })
  })
  it('shutdown aborts, preserves an unresponsive reservation and prevents writes after DB ownership closes', async () => {
    let resolve!: (value: IosDeviceReadinessObservation) => void
    observer.mockImplementation(() => new Promise(r => { resolve = r }))
    request(); await settle(); await checks.close(1)
    expect(observer.mock.calls[0][1].aborted).toBe(true)
    expect(() => request()).toThrow('服务正在关闭')
    resolve(result()); await settle()
    expect(store.latest(taskId)).toMatchObject({ status: 'checking', reservationHeld: true })
  })
  it('no target is queried for nonexistent, deleted, ineligible or unregistered tasks', async () => {
    expect(() => checks.request('missing', { requestId: randomUUID() })).toThrow('尚未登记')
    db.db.prepare("UPDATE devices SET eligible=0 WHERE id='iphone'").run()
    expect(() => request()).toThrow('不可用'); expect(observer).not.toHaveBeenCalled()
  })
  it('transaction rollback leaves no check/fence/reservation when the reservation insert fails', () => {
    db.db.exec("CREATE TRIGGER reject_probe BEFORE INSERT ON ios_device_probe_reservations BEGIN SELECT RAISE(ABORT,'injected'); END")
    expect(() => request()).toThrow('injected')
    for (const table of ['ios_device_probe_fences','ios_device_probe_reservations','ios_task_device_checks']) expect(db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0)
    expect(observer).not.toHaveBeenCalled()
  })
})
