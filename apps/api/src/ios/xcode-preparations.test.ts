import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { registerIosXcodeRoutes } from '../routes/ios-xcode-routes.js'
import { IosXcodeCatalogService, type RegisteredXcodeTemplate } from './xcode-catalog.js'
import { IosXcodePreparationService } from './xcode-preparations.js'
import type { CreateIosXcodePreparation } from './xcode-contract.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
let directory: string, db: PlatformDatabase, app: FastifyInstance
let service: IosXcodePreparationService, catalog: IosXcodeCatalogService, command: CreateIosXcodePreparation
let videoFiles: string[]
const endpoint = '/api/ios/xcode/preparations'
const post = (payload: unknown = command) => app.inject({ method: 'POST', url: endpoint, payload: payload as object })
beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-preparation-admission-')))
  const templatesRoot = path.join(directory, 'ios-templates'), artifactsDir = path.join(directory, 'artifacts')
  await mkdir(path.join(templatesRoot, 'demo/v1/Demo.xcodeproj'), { recursive: true }); await mkdir(artifactsDir)
  const source = 'Demo.xcodeproj/project.pbxproj'
  await writeFile(path.join(templatesRoot, 'demo/v1', source), 'controlled-source')
  const template: RegisteredXcodeTemplate = { id: 'demo', name: 'Demo', version: 'v1', rootRelativePath: 'demo/v1', projectRelativePath: 'Demo.xcodeproj',
    scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo', protocolId: 'manifest-v1', sdkName: 'SDK.framework', sdkVersion: 'v1', resourcePaths: [],
    files: [{ path: source, sizeBytes: 17, sha256: sha('controlled-source') }] }
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false, markInterruptedTasks: false })
  db.db.prepare("INSERT INTO devices (id,name,manufacturer,os_version,api_level,architecture,execution_mode,eligible,serial,platform) VALUES ('iphone','iPhone','Apple','18',0,'arm64','xctest',0,'PRIVATE-TEST-UDID','ios')").run()
  videoFiles = []
  const videos = await Promise.all(['first', 'second'].map(async name => {
    const file = path.join(artifactsDir, `${name}.mp4`); videoFiles.push(file); await writeFile(file, name)
    return db.insertArtifact({ kind: 'video', originalName: `${name}.mp4`, mimeType: 'video/mp4', storagePath: file, sizeBytes: name.length, sha256: sha(name) })
  }))
  catalog = new IosXcodeCatalogService({ dataDir: directory, artifactsDir, iosXcodeTemplatesDir: templatesRoot, maxVideoBytes: 1024, maxTaskVideos: 10, maxTaskInputVideoBytes: 4096 }, db, [template])
  service = new IosXcodePreparationService(catalog, db.iosXcodePreparations)
  app = Fastify(); registerIosXcodeRoutes(app, catalog, service)
  const input = { templateId: 'demo', templateVersion: 'v1', videoArtifactIds: videos.map(video => video.id).reverse(), deviceId: 'iphone' }
  command = { ...input, requestId: randomUUID(), expectedSpecificationSha256: (await catalog.preflight(input)).specificationSha256 }
})
afterEach(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

describe('formal iOS Xcode preparation admission (isolated real SQLite + HTTP)', () => {
  it('rechecks and atomically persists the ordered immutable specification, without creating runnable tasks', async () => {
    const response = await post()
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store')
    const record = response.json()
    expect(record).toMatchObject({ status: 'awaiting_execution_gates', executionEnabled: false, signingAuthorized: false, installAuthorized: false, specificationSha256: command.expectedSpecificationSha256 })
    expect(record.specification.videos.map((video: { artifactId: string }) => video.artifactId)).toEqual(command.videoArtifactIds)
    expect(record.events).toHaveLength(1); expect(record.events[0].type).toBe('configuration_accepted')
    expect(record.blockers).toHaveLength(3)
    for (const table of ['tasks', 'device_runs', 'task_outputs', 'task_logs', 'video_run_results']) expect(db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n).toBe(0)
    expect(db.listQueuedDeviceRunJobs()).toEqual([])
    expect(response.body).not.toContain(directory); expect(response.body).not.toContain('PRIVATE-TEST-UDID')
    expect(db.db.prepare('SELECT kind FROM artifacts ORDER BY id').all().map(artifact => artifact.kind)).toEqual(['video', 'video'])
  })
  it('lists and reads durable records with no-store rather than test reports', async () => {
    const record = (await post()).json()
    expect((await app.inject(endpoint)).json()).toEqual([record])
    const response = await app.inject(`${endpoint}/${record.id}`)
    expect(response.json()).toEqual(record); expect(response.headers['cache-control']).toBe('no-store')
  })
  it('deduplicates a replay without extra events or writes, even when JSON field order differs', async () => {
    const record = (await post()).json()
    const changes = db.db.prepare('SELECT total_changes() AS n').get()!.n
    const { requestId, ...rest } = command
    expect((await post({ requestId, ...rest })).json()).toEqual(record)
    expect(db.db.prepare('SELECT total_changes() AS n').get()!.n).toBe(changes)
  })
  it('deduplicates concurrent preflights inside the transaction', async () => {
    const responses = await Promise.all(Array.from({ length: 4 }, () => post()))
    expect(new Set(responses.map(response => response.json().id)).size).toBe(1)
    expect(db.iosXcodePreparations.list()).toHaveLength(1)
    expect(db.iosXcodePreparations.list()[0].events).toHaveLength(1)
  })
  it('rejects conflicting request ID reuse, including video order or digest changes', async () => {
    await post()
    for (const change of [{ videoArtifactIds: [...command.videoArtifactIds].reverse() }, { expectedSpecificationSha256: 'a'.repeat(64) }]) {
      const response = await post({ ...command, ...change })
      expect(response.statusCode).toBe(409); expect(response.json().code).toBe('IOS_PREPARATION_REQUEST_CONFLICT')
    }
    expect(db.iosXcodePreparations.list()).toHaveLength(1)
  })
  it('cancels atomically and idempotently without invoking an executor or generating test output', async () => {
    const record = (await post()).json()
    const cancel = () => app.inject({ method: 'POST', url: `${endpoint}/${record.id}/cancel` })
    const first = (await cancel()).json(), second = (await cancel()).json()
    expect(first.status).toBe('cancelled'); expect(second).toEqual(first)
    expect(first.events.map((event: { type: string }) => event.type)).toEqual(['configuration_accepted', 'preparation_cancelled'])
    expect((await post()).json()).toEqual(first)
    expect(db.listQueuedDeviceRunJobs()).toEqual([])
  })
  it('never rechecks or revives an existing cancelled record on network retry', async () => {
    const record = (await post()).json(); service.cancel(record.id)
    await rm(videoFiles[0])
    expect((await post()).json().status).toBe('cancelled')
  })
  it('retains awaiting gates and cancellation after database restart, with no startup jobs', async () => {
    const first = (await post()).json(), second = (await post({ ...command, requestId: randomUUID() })).json()
    service.cancel(second.id)
    db.close(); db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
    expect(db.iosXcodePreparations.get(first.id)?.status).toBe('awaiting_execution_gates')
    expect(db.iosXcodePreparations.get(second.id)?.status).toBe('cancelled')
    expect(db.listQueuedDeviceRunJobs()).toEqual([])
  })
  it('rejects a stale expected snapshot before any admission writes', async () => {
    const response = await post({ ...command, expectedSpecificationSha256: 'a'.repeat(64) })
    expect(response.statusCode).toBe(409); expect(response.json().code).toBe('IOS_PREPARATION_CONFIGURATION_CHANGED')
    expect(db.iosXcodePreparations.list()).toEqual([])
  })
  it('rechecks the real file after preflight and refuses a changed video', async () => {
    await writeFile(videoFiles[0], 'other')
    const response = await post()
    expect(response.statusCode).toBe(409); expect(response.json().code).toBe('XCODE_VIDEO_UNAVAILABLE')
    expect(db.iosXcodePreparations.list()).toEqual([])
  })
  it('rechecks template integrity and refuses a changed source', async () => {
    await writeFile(path.join(directory, 'ios-templates/demo/v1/Demo.xcodeproj/project.pbxproj'), 'different-source')
    expect((await post()).json().code).toBe('XCODE_TEMPLATE_UNAVAILABLE')
    expect(db.iosXcodePreparations.list()).toEqual([])
  })
  it.each(['executionEnabled', 'signingAuthorized', 'installAuthorized', 'teamId', 'identity', 'udid', 'path'])('refuses user-provided authorization/privileged input: %s', async field => {
    const response = await post({ ...command, [field]: true })
    expect(response.statusCode).toBe(400); expect(response.json().code).toBe('INVALID_IOS_PREPARATION')
    expect(db.iosXcodePreparations.list()).toEqual([])
  })
  it.each(['not-a-uuid', '', 'a'.repeat(100)])('requires a bounded UUIDv4 request ID: %s', async requestId => {
    expect((await post({ ...command, requestId })).statusCode).toBe(400)
  })
  it('rejects missing records and parameterized cancel without any mutation', async () => {
    expect((await app.inject(`${endpoint}/missing`)).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `${endpoint}/missing/cancel` })).statusCode).toBe(404)
    const record = (await post()).json()
    const response = await app.inject({ method: 'POST', url: `${endpoint}/${record.id}/cancel`, payload: { installAuthorized: true } })
    expect(response.statusCode).toBe(400); expect(service.get(record.id).status).toBe('awaiting_execution_gates')
  })
  it('rolls back admission if event persistence fails', async () => {
    db.db.exec("CREATE TRIGGER deny_admission_event BEFORE INSERT ON ios_xcode_preparation_events BEGIN SELECT RAISE(ABORT, 'event failure'); END;")
    expect((await post()).statusCode).toBe(500)
    expect(db.iosXcodePreparations.list()).toEqual([])
    db.db.exec('DROP TRIGGER deny_admission_event')
    expect((await post()).statusCode).toBe(200)
  })
  it('rolls back cancellation if its event cannot be recorded', async () => {
    const record = (await post()).json()
    db.db.exec("CREATE TRIGGER deny_cancel_event BEFORE INSERT ON ios_xcode_preparation_events WHEN NEW.event_type = 'preparation_cancelled' BEGIN SELECT RAISE(ABORT, 'event failure'); END;")
    expect((await app.inject({ method: 'POST', url: `${endpoint}/${record.id}/cancel` })).statusCode).toBe(500)
    expect(service.get(record.id).status).toBe('awaiting_execution_gates')
    expect(service.get(record.id).events).toHaveLength(1)
  })
  it('enforces immutable snapshots and terminal cancellation at SQL level', async () => {
    const record = (await post()).json()
    expect(() => db.db.prepare('UPDATE ios_xcode_preparations SET specification_json = ? WHERE id = ?').run('{}', record.id)).toThrow('immutable')
    service.cancel(record.id)
    expect(() => db.db.prepare("UPDATE ios_xcode_preparations SET status = 'awaiting_execution_gates' WHERE id = ?").run(record.id)).toThrow('terminal')
  })
  it('does not expose build, install or start actions', async () => {
    for (const action of ['build', 'install', 'start']) expect((await app.inject({ method: 'POST', url: `${endpoint}/any/${action}`, payload: {} })).statusCode).toBe(404)
  })
})
