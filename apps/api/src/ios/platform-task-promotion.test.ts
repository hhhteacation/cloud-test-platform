import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { DeviceQueueManager } from '../queue.js'
import { PlatformDispatchWorker } from '../execution/platform-dispatch-worker.js'
import { TaskDeletionService } from '../task-deletion.js'
import { registerIosXcodeRoutes } from '../routes/ios-xcode-routes.js'
import type { IosXcodeCatalogService } from './xcode-catalog.js'
import { IosXcodePreparationService } from './xcode-preparations.js'
import type { IosXcodePreflight } from './xcode-contract.js'
import type { SignedBuildEvidence } from './signed-build.js'
import { IosPlatformTaskPromotionService } from './platform-task-promotion.js'
import { inventoryBuildProduct } from './unsigned-build.js'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
let directory: string, db: PlatformDatabase, app: FastifyInstance, service: IosPlatformTaskPromotionService
let prepId: string, buildId: string, spec: IosXcodePreflight['specification'], product: NonNullable<SignedBuildEvidence['product']>
const input = () => ({ requestId: randomUUID(), expectedSpecificationSha256: digest(spec), expectedProductSha256: product.sha256 })
const endpoint = () => `/api/ios/xcode/preparations/${prepId}/builds/${buildId}/task`
const post = (payload: unknown = input()) => app.inject({ method: 'POST', url: endpoint(), payload: payload as Record<string, unknown> })
const count = (table: string) => Number((db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
function assertNoAggregate() {
  for (const table of ['tasks', 'device_runs', 'task_videos', 'video_run_results', 'ios_xcode_products', 'ios_xcode_task_promotions']) expect(count(table), table).toBe(0)
  expect(db.artifacts.listStoragePaths()).toHaveLength(1)
}
beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ios-promote-')))
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.prepare(`INSERT INTO devices(id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'Isolated iPhone', 'Apple', '26', 0, 'arm64', 'xctest', 1, 'isolated-serial', 'ios')`).run()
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
afterEach(async () => { await app?.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

describe('formal held Xcode task promotion, no physical device side effects', () => {
  it('HTTP registers ios_app and a real formal video/device matrix, not an IPA or queued execution', async () => {
    const response = await post(); expect(response.statusCode).toBe(201)
    const task = response.json()
    expect(task).toMatchObject({ platform: 'ios', status: 'awaiting_gates', executionMode: 'xcode_project', progress: 0, apk: { kind: 'ios_app', sha256: product.sha256 }, executionGate: { code: 'IOS_EXECUTION_GATES_PENDING' }, capabilities: { canCancel: true, canDelete: false }, xcodeBuild: { preparationId: prepId, buildId, productSha256: product.sha256 } })
    expect(task.passRate).toBeUndefined(); expect(task.videos).toHaveLength(1); expect(task.deviceIds).toEqual(['iphone'])
    expect(count('video_run_results')).toBe(1); expect(count('ios_xcode_products')).toBe(1)
    expect(db.listTasks()[0].id).toBe(task.id); expect(db.getReport(task.id)?.conclusion).toBe('not_executed')
    expect(db.listQueuedDeviceRunJobs()).toEqual([])
    expect(JSON.stringify(task)).not.toContain(directory); expect(JSON.stringify(task)).not.toContain('certificateSha256')
    expect((await app.inject('/api/ios/xcode/preparations')).json()[0].promotedTaskId).toBe(task.id)
    db.tasks.recompute(task.id); expect(db.getTask(task.id)?.status).toBe('awaiting_gates')
  })
  it('replays lost HTTP response on the same identity, after cancel and after service is disabled', async () => {
    const command = input(), first = (await post(command)).json()
    await writeFile(path.join(product.path, 'Info.plist'), 'changed after registration')
    db.cancelTask(first.id)
    const disabled = new IosPlatformTaskPromotionService(db.iosXcodeTaskPromotions, db.iosXcodeBuilds)
    expect((await disabled.request(prepId, buildId, command)).id).toBe(first.id)
    expect((await post(command)).json().status).toBe('cancelled'); expect(count('tasks')).toBe(1)
    expect((await post()).json().code).toBe('IOS_PROMOTION_CONFLICT')
  })
  it('deduplicates concurrent requests across independent DB connections and persists through restart', async () => {
    const other = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
    try {
      const second = new IosPlatformTaskPromotionService(other.iosXcodeTaskPromotions, other.iosXcodeBuilds, directory), command = input()
      const [first, next] = await Promise.all([service.request(prepId, buildId, command), second.request(prepId, buildId, command)])
      expect(next.id).toBe(first.id); expect(count('tasks')).toBe(1); expect(count('ios_xcode_products')).toBe(1)
    } finally { other.close() }
  })
  it.each([{ extra: 'path', value: '/private/app' }, { extra: 'installAuthorized', value: true }, { extra: 'deviceId', value: 'different' }, { extra: 'executionEnabled', value: true }])('rejects browser control $extra', async ({ extra, value }) => {
    expect((await post({ ...input(), [extra]: value })).json().code).toBe('INVALID_IOS_PROMOTION_REQUEST'); assertNoAggregate()
  })
  it.each(['expectedSpecificationSha256', 'expectedProductSha256'] as const)('rejects mismatched %s', async field => {
    expect((await post({ ...input(), [field]: '0'.repeat(64) })).json().code).toBe('IOS_PROMOTION_BUILD_MISMATCH'); assertNoAggregate()
  })
  it('rejects missing signature evidence or unaccepted builds', async () => {
    const other = db.iosXcodePreparations.create(randomUUID(), 'e'.repeat(64), { configurationValid: true, executionEnabled: false, checkedAt: '', specificationSha256: digest(spec), specification: spec, blockers: [] }).id
    const queued = db.iosXcodeBuilds.create(other, randomUUID(), digest(spec)).record
    await expect(service.request(other, queued.id, input())).rejects.toMatchObject({ code: 'IOS_PROMOTION_BUILD_MISMATCH' }); assertNoAggregate()
  })
  it('rejects cancelled preparation even if its accepted build still exists', async () => {
    db.iosXcodePreparations.cancel(prepId)
    expect((await post()).json().code).toBe('IOS_PREPARATION_NOT_ACTIVE'); assertNoAggregate()
  })
  it('rejects cancellation arriving during asynchronous product inventory before transactional admission', async () => {
    const pending = service.request(prepId, buildId, input()); db.iosXcodePreparations.cancel(prepId)
    await expect(pending).rejects.toMatchObject({ code: 'IOS_PREPARATION_NOT_ACTIVE' }); assertNoAggregate()
  })
  it.each(['changed', 'missing', 'extra', 'symlink'] as const)('rejects %s signed product before creating records', async mode => {
    if (mode === 'changed') await writeFile(path.join(product.path, 'Info.plist'), 'changed')
    if (mode === 'missing') await rm(product.path, { recursive: true })
    if (mode === 'extra') await writeFile(path.join(product.path, 'extra'), 'extra')
    if (mode === 'symlink') { await rm(product.path, { recursive: true }); await symlink(directory, product.path) }
    expect((await post()).json().code).toBe('IOS_PROMOTION_PRODUCT_CHANGED'); assertNoAggregate()
  })
  it('rejects a build directory outside the server-owned product root', async () => {
    await mkdir(path.join(directory, 'another-root'))
    const restricted = new IosPlatformTaskPromotionService(db.iosXcodeTaskPromotions, db.iosXcodeBuilds, path.join(directory, 'another-root'))
    await expect(restricted.request(prepId, buildId, input())).rejects.toMatchObject({ code: 'IOS_PROMOTION_PRODUCT_CHANGED' }); assertNoAggregate()
  })
  it('fails closed when product-root policy is not configured', async () => {
    await expect(new IosPlatformTaskPromotionService(db.iosXcodeTaskPromotions, db.iosXcodeBuilds).request(prepId, buildId, input())).rejects.toMatchObject({ code: 'IOS_PROMOTION_NOT_CONFIGURED' }); assertNoAggregate()
  })
  it('rejects changed video metadata and non-iOS device', async () => {
    db.db.prepare("UPDATE devices SET platform = 'android' WHERE id = 'iphone'").run()
    expect((await post()).json().code).toBe('IOS_PROMOTION_DEVICE_CHANGED'); assertNoAggregate()
    db.db.prepare("UPDATE devices SET platform = 'ios' WHERE id = 'iphone'").run()
    db.db.prepare("UPDATE artifacts SET sha256 = 'changed' WHERE kind = 'video'").run()
    expect((await post()).json().code).toBe('IOS_PROMOTION_VIDEO_CHANGED'); assertNoAggregate()
  })
  it('rolls back app registration, task and matrix on a late promotion write failure', async () => {
    db.db.exec("CREATE TRIGGER injected_failure BEFORE INSERT ON ios_xcode_task_promotions BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
    expect((await post()).statusCode).toBe(500); assertNoAggregate()
  })
  it('atomically cancels the held task and matrix when preparation is cancelled', async () => {
    const task = (await post()).json()
    db.iosXcodePreparations.cancel(prepId)
    expect(db.getTask(task.id)?.status).toBe('cancelled')
    expect(db.getTask(task.id)?.runs.iphone.failureCode).toBe('TASK_CANCELLED')
    expect(db.listQueuedDeviceRunJobs()).toEqual([])
  })
  it('forbids task activation at persistence and keeps the signed app artifact immutable', async () => {
    const task = (await post()).json()
    expect(() => db.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(task.id)).toThrow('gates are not connected')
    expect(() => db.db.prepare("UPDATE artifacts SET storage_path = '/private/other' WHERE id = ?").run(task.apk.id)).toThrow('immutable')
    expect(db.getTask(task.id)?.status).toBe('awaiting_gates')
  })
  it('queue restore sees no held jobs, and direct dispatch never reaches legacy iOS or Android', async () => {
    const task = (await post()).json(), android = { execute: vi.fn(), cancelTask: vi.fn() }, ios = { execute: vi.fn(), cancelTask: vi.fn() }
    const dispatch = new PlatformDispatchWorker(db, android, ios), queue = new DeviceQueueManager(db, dispatch)
    queue.restore(); expect(queue.isIdle()).toBe(true)
    await dispatch.execute({ taskId: task.id, runId: task.runs.iphone.id, deviceId: 'iphone' })
    expect(android.execute).not.toHaveBeenCalled(); expect(ios.execute).not.toHaveBeenCalled()
    expect(db.getTask(task.id)?.status).toBe('awaiting_gates')
  })
  it('audited deletion retains build-owned .app and promotion tombstone, no resurrection on retry', async () => {
    const command = input(), task = (await post(command)).json()
    db.cancelTask(task.id)
    const deletion = new TaskDeletionService(db, { tasksDir: path.join(directory, 'tasks'), artifactsDir: path.join(directory, 'uploads'), trashDir: path.join(directory, 'trash') })
    const receipt = await deletion.deleteTask(task.id)
    expect(receipt.retainedArtifactIds).toContain(task.apk.id)
    expect(await inventoryBuildProduct(product.path)).toEqual(product.files)
    expect(count('ios_xcode_products')).toBe(1); expect(count('ios_xcode_task_promotions')).toBe(1)
    expect((await post(command)).json().code).toBe('IOS_PROMOTED_TASK_DELETED')
    expect((await post()).json().code).toBe('IOS_PROMOTION_CONFLICT'); expect(db.listTasks()).toEqual([])
  })
})
