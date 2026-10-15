import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { registerIosXcodeRoutes } from '../routes/ios-xcode-routes.js'
import { loadConfig } from '../config.js'
import { IosPlatformBuildService } from './platform-build.js'
import { IosXcodePreparationService } from './xcode-preparations.js'
import type { IosXcodeCatalogService } from './xcode-catalog.js'
import type { IosXcodePreflight } from './xcode-contract.js'
import type { SignedBuildEvidence } from './signed-build.js'

let directory: string, db: PlatformDatabase, service: IosPlatformBuildService, app: FastifyInstance, prepId: string
const builder = { build: vi.fn<(id: string, signal?: AbortSignal) => Promise<SignedBuildEvidence>>() }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const spec: IosXcodePreflight['specification'] = {
  schemaVersion: 1, preparationMode: 'xcode_project', template: { id: 'demo', version: 'v1', snapshotSha256: 'a'.repeat(64) },
  build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo' },
  sdk: { name: 'SDK.framework', version: 'v1', sha256: 'b'.repeat(64) }, resources: { count: 0, sha256: 'c'.repeat(64) },
  protocolId: 'manifest-v1', deviceId: 'iphone', videos: [{ artifactId: 'video', sizeBytes: 20, sha256: 'd'.repeat(64) }],
}
const checked: IosXcodePreflight = { configurationValid: true, executionEnabled: false, checkedAt: new Date().toISOString(), specificationSha256: digest(spec), specification: spec, blockers: [] }
const input = () => ({ requestId: randomUUID(), expectedSpecificationSha256: digest(spec) })
function seed() { return db.iosXcodePreparations.create(randomUUID(), 'e'.repeat(64), checked).id }
function evidence(id = prepId): SignedBuildEvidence {
  const files = [{ path: 'Info.plist', sizeBytes: 20, sha256: 'f'.repeat(64) }]
  return {
    schemaVersion: 1, purpose: 'approved_ios_development_build', preparationId: id, status: 'accepted', stage: 'complete',
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), executionEnabled: false, installAuthorized: false,
    signingAttempted: true, signingPerformed: true, keychainAccessed: true, effectiveProfileAuthorization: 'device_verification_required',
    specificationSha256: digest(spec), approvalSha256: 'a'.repeat(64), runDirectory: '/private/admin/build',
    commands: [{ tool: '/usr/bin/codesign', args: ['secret'], code: 0, stdoutTruncated: false, stderrTruncated: false }], remainingGates: ['DEVICE_GATE'],
    product: { path: '/private/admin/build/Demo.app', sha256: digest(files), bundleId: spec.build.bundleId, certificateSha256: 'b'.repeat(64), profileSha256: 'c'.repeat(64), files },
  }
}
function deferred() {
  let resolve!: (value: SignedBuildEvidence) => void
  const promise = new Promise<SignedBuildEvidence>(done => { resolve = done })
  builder.build.mockImplementationOnce(() => promise)
  return resolve
}
async function settle() { await Promise.resolve(); await Promise.resolve(); await new Promise<void>(resolve => setImmediate(resolve)) }
const post = (body: unknown = input(), id = prepId) => app.inject({ method: 'POST', url: `/api/ios/xcode/preparations/${id}/builds`, headers: { 'Content-Type': 'application/json' }, payload: JSON.stringify(body) })
beforeEach(async () => {
  vi.resetAllMocks(); directory = await mkdtemp(path.join(os.tmpdir(), 'ios-platform-build-'))
  db = new PlatformDatabase({ databasePath: path.join(directory, 'test.sqlite'), seedDevice: false }); prepId = seed()
  builder.build.mockImplementation(async id => evidence(id))
  service = new IosPlatformBuildService(db.iosXcodeBuilds, db.iosXcodePreparations, builder)
  const catalog = {} as IosXcodeCatalogService
  app = Fastify(); registerIosXcodeRoutes(app, catalog, new IosXcodePreparationService(catalog, db.iosXcodePreparations, service), service)
})
afterEach(async () => { await service.shutdown(20); await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })
describe('formal platform signed-build admission, no device dispatch', () => {
  it('connects HTTP -> durable build -> reviewed builder -> redacted history without test jobs', async () => {
    const response = await post(); expect(response.statusCode).toBe(202); await settle()
    const record = service.get(prepId, response.json().id)
    expect(record.status).toBe('accepted'); expect(record.events.map(e => e.type)).toEqual(['build_requested', 'build_started', 'build_accepted'])
    expect(builder.build).toHaveBeenCalledWith(prepId, expect.any(AbortSignal))
    expect(record).toMatchObject({ executionEnabled: false, installAuthorized: false, productSha256: evidence().product!.sha256 })
    const history = (await app.inject('/api/ios/xcode/preparations')).json()
    expect(history[0]).toMatchObject({ buildConfigured: true, latestBuild: record })
    expect(JSON.stringify(history)).not.toContain('/private/admin'); expect(JSON.stringify(history)).not.toContain('secret')
    expect(db.listTasks()).toEqual([]); expect(db.listQueuedDeviceRunJobs()).toEqual([])
  })
  it('replays the same request after completion without signing again', async () => {
    const body = input(), first = (await post(body)).json(); await settle()
    expect((await post(body)).json().id).toBe(first.id); expect(builder.build).toHaveBeenCalledTimes(1)
    expect((await post()).json().code).toBe('IOS_BUILD_ALREADY_ACCEPTED')
  })
  it('rejects reusing a UUID for a different preparation or digest', async () => {
    const body = input(); await post(body); await settle()
    expect((await post(body, seed())).json().code).toBe('IOS_BUILD_REQUEST_CONFLICT')
    expect((await post({ ...body, expectedSpecificationSha256: 'f'.repeat(64) })).json().code).toBe('IOS_BUILD_REQUEST_CONFLICT')
  })
  it('keeps the lane busy across independent SQLite connections and restart, without auto re-signing', async () => {
    const pending = db.iosXcodeBuilds.create(prepId, input().requestId, digest(spec)).record
    const second = new PlatformDatabase({ databasePath: path.join(directory, 'test.sqlite'), seedDevice: false })
    try {
      expect(() => second.iosXcodeBuilds.create(prepId, input().requestId, digest(spec))).toThrow('遗留构建')
      expect(second.iosXcodeBuilds.get(pending.id)?.status).toBe('queued')
    } finally { second.close() }
    expect((await post()).json().code).toBe('IOS_BUILD_BUSY'); expect(builder.build).not.toHaveBeenCalled()
  })
  it('rejects simultaneous requests until the first builder actually settles', async () => {
    const resolve = deferred(); const first = (await post()).json()
    expect((await post(input(), seed())).json().code).toBe('IOS_BUILD_BUSY')
    service.cancel(prepId, first.id)
    expect(service.get(prepId, first.id).status).toBe('cancel_requested')
    expect((await post()).json().code).toBe('IOS_BUILD_BUSY')
    resolve(evidence()); await settle()
    expect(service.get(prepId, first.id).status).toBe('cancelled')
  })
  it('does not touch the builder or admit a record when admin configuration is missing', () => {
    const disabled = new IosPlatformBuildService(db.iosXcodeBuilds, db.iosXcodePreparations)
    expect(() => disabled.request(prepId, input())).toThrow('管理员未配置'); expect(builder.build).not.toHaveBeenCalled()
    expect(db.iosXcodeBuilds.latest(prepId)).toBeUndefined()
  })
  it.each(['path', 'identity', 'executionEnabled', 'installAuthorized', 'approval', 'udid'])('refuses browser-controlled privileged field %s', async field => {
    const response = await post({ ...input(), [field]: true })
    expect(response.statusCode).toBe(400); expect(response.json().code).toBe('INVALID_IOS_BUILD_REQUEST'); expect(builder.build).not.toHaveBeenCalled()
  })
  it('rejects stale configuration and cancelled preparations before invoking Xcode', async () => {
    expect((await post({ ...input(), expectedSpecificationSha256: 'a'.repeat(64) })).json().code).toBe('IOS_BUILD_CONFIGURATION_CHANGED')
    db.iosXcodePreparations.cancel(prepId)
    expect((await post()).json().code).toBe('IOS_PREPARATION_NOT_ACTIVE'); expect(builder.build).not.toHaveBeenCalled()
  })
  it('cancels a queued build before any tool call and terminal cancellation cannot revive', async () => {
    const body = input(), record = service.request(prepId, body)
    expect(service.cancel(prepId, record.id).status).toBe('cancelled'); await settle()
    expect(builder.build).not.toHaveBeenCalled(); expect(service.request(prepId, body).status).toBe('cancelled')
    expect(() => db.db.prepare("UPDATE ios_xcode_builds SET status = 'running' WHERE id = ?").run(record.id)).toThrow('terminal')
  })
  it('cancelling the preparation aborts a running build; late success cannot be accepted', async () => {
    const resolve = deferred(), record = (await post()).json()
    const response = await app.inject({ method: 'POST', url: `/api/ios/xcode/preparations/${prepId}/cancel` })
    expect(response.json().status).toBe('cancelled'); expect(builder.build.mock.calls[0][1]?.aborted).toBe(true)
    resolve(evidence()); await settle()
    expect(service.get(prepId, record.id).status).toBe('cancelled'); expect(service.get(prepId, record.id).productSha256).toBeUndefined()
  })
  it.each(['preparation', 'specification', 'product', 'bundle', 'authorization', 'approval'])('refuses mismatched accepted evidence: %s', async mismatch => {
    const bad = evidence()
    if (mismatch === 'preparation') bad.preparationId = 'different'
    if (mismatch === 'specification') bad.specificationSha256 = 'd'.repeat(64)
    if (mismatch === 'product') bad.product!.sha256 = 'd'.repeat(64)
    if (mismatch === 'bundle') bad.product!.bundleId = 'com.other'
    if (mismatch === 'authorization') bad.installAuthorized = true as never
    if (mismatch === 'approval') bad.approvalSha256 = undefined
    builder.build.mockResolvedValueOnce(bad); const record = (await post()).json(); await settle()
    expect(service.get(prepId, record.id)).toMatchObject({ status: 'blocked', failureCode: 'IOS_BUILD_EVIDENCE_MISMATCH' })
    expect(service.get(prepId, record.id).productSha256).toBeUndefined()
  })
  it('retains safe failure codes but never exposes private exceptions or paths', async () => {
    builder.build.mockRejectedValueOnce(new Error('/private/password'))
    const record = (await post()).json(); await settle()
    expect(service.get(prepId, record.id).failureCode).toBe('IOS_PLATFORM_BUILD_FAILED')
    const blocked = { ...evidence(), status: 'blocked' as const, failure: { code: 'SIGNING_BUILD_APPROVAL_EXPIRED', message: '/private/password' } }
    builder.build.mockResolvedValueOnce(blocked); const next = (await post()).json(); await settle()
    expect(service.get(prepId, next.id).failureCode).toBe('SIGNING_BUILD_APPROVAL_EXPIRED')
    expect(JSON.stringify(service.get(prepId, next.id))).not.toContain('/private/password')
  })
  it('rolls back admission with a failed event, without starting the builder', async () => {
    db.db.exec("CREATE TRIGGER deny_build BEFORE INSERT ON ios_xcode_build_events BEGIN SELECT RAISE(ABORT, 'deny'); END;")
    expect((await post()).statusCode).toBe(500); expect(db.iosXcodeBuilds.latest(prepId)).toBeUndefined(); expect(builder.build).not.toHaveBeenCalled()
  })
  it('keeps terminal outcomes and queued snapshots immutable', async () => {
    const first = (await post()).json(); await settle()
    expect(db.iosXcodeBuilds.finish(first.id, 'blocked')?.status).toBe('accepted')
    expect(() => db.db.prepare("UPDATE ios_xcode_builds SET specification_sha256 = 'other' WHERE id = ?").run(first.id)).toThrow('terminal')
    const pending = db.iosXcodeBuilds.create(seed(), input().requestId, digest(spec)).record
    expect(() => db.db.prepare("UPDATE ios_xcode_builds SET specification_sha256 = 'other' WHERE id = ?").run(pending.id)).toThrow('immutable')
    expect(db.iosXcodeBuilds.get(pending.id)?.specificationSha256).toBe(digest(spec))
  })
  it('rejects record scope confusion and parameterized cancel', async () => {
    const record = (await post()).json(); await settle()
    expect((await app.inject(`/api/ios/xcode/preparations/wrong/builds/${record.id}`)).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `/api/ios/xcode/preparations/${prepId}/builds/${record.id}/cancel`, payload: { force: true } })).statusCode).toBe(400)
  })
  it('cannot manufacture a final accepted outcome for a build that never started', () => {
    const pending = db.iosXcodeBuilds.create(prepId, input().requestId, digest(spec)).record
    expect(db.iosXcodeBuilds.finish(pending.id, 'accepted', undefined, evidence())?.status).toBe('queued')
    expect(db.iosXcodeBuilds.get(pending.id)?.productSha256).toBeUndefined()
  })
  it('still aborts a running signer when persistence of cancellation fails', async () => {
    const resolve = deferred(), record = (await post()).json()
    db.db.exec("CREATE TRIGGER deny_cancel BEFORE UPDATE ON ios_xcode_builds WHEN NEW.status = 'cancel_requested' BEGIN SELECT RAISE(ABORT, 'persistence failed'); END;")
    expect(() => service.cancel(prepId, record.id)).toThrow('persistence failed')
    expect(builder.build.mock.calls[0][1]?.aborted).toBe(true)
    resolve(evidence()); await settle()
    expect(service.get(prepId, record.id).status).toBe('blocked')
    expect(service.get(prepId, record.id).productSha256).toBeUndefined()
  })
  it('shutdown reports persistence failure, aborts all work and fences late writes', async () => {
    const resolve = deferred(), record = (await post()).json()
    db.db.exec("CREATE TRIGGER deny_cancel BEFORE UPDATE ON ios_xcode_builds WHEN NEW.status = 'cancel_requested' BEGIN SELECT RAISE(ABORT, 'persistence failed'); END;")
    const stopped = service.shutdown(1000)
    expect(builder.build.mock.calls[0][1]?.aborted).toBe(true)
    resolve(evidence()); expect(await stopped).toBe(false)
    expect(service.get(prepId, record.id).status).toBe('running')
    expect(service.get(prepId, record.id).productSha256).toBeUndefined()
  })
  it('shutdown aborts in-flight work, awaits confirmation and refuses new builds', async () => {
    const resolve = deferred(), record = (await post()).json(), stopped = service.shutdown(1000)
    expect(builder.build.mock.calls[0][1]?.aborted).toBe(true)
    resolve(evidence()); expect(await stopped).toBe(true)
    expect(service.get(prepId, record.id).status).toBe('cancelled')
    expect(() => service.request(prepId, input())).toThrow('正在关闭')
  })
  it('shutdown timeout retains unconfirmed cancellation and never accepts a late result', async () => {
    const resolve = deferred(), record = (await post()).json()
    expect(await service.shutdown(5)).toBe(false)
    expect(service.get(prepId, record.id).status).toBe('cancel_requested')
    resolve(evidence()); await settle()
    expect(service.get(prepId, record.id).status).toBe('cancel_requested')
  })
})
describe('platform build administrator configuration', () => {
  it('is disabled by default and does not infer authorization from CLI env or installed apps', () => {
    expect(loadConfig({ IOS_SIGNED_BUILD_APPROVAL_SHA256: 'a'.repeat(64) }).iosPlatformSignedBuild).toBeUndefined()
    expect(() => loadConfig({ IOS_PLATFORM_SIGNED_BUILD_ENABLED: 'true' })).toThrow('需要')
  })
  it('requires canonical paths, reviewed hashes and traversal-free relative files', () => {
    const env = { IOS_PLATFORM_SIGNED_BUILD_ENABLED: 'true', IOS_SIGNED_BUILD_OUTPUT_DIR: '/private/builds', IOS_SIGNED_BUILD_DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer', IOS_SIGNING_MATERIALS_DIR: '/private/materials', IOS_SIGNING_CHECK_SCRATCH_DIR: '/private/scratch', IOS_SIGNING_POLICY_RELATIVE_PATH: 'policy.json', IOS_SIGNING_POLICY_SHA256: 'a'.repeat(64), IOS_SIGNED_BUILD_APPROVAL_RELATIVE_PATH: 'approval.json', IOS_SIGNED_BUILD_APPROVAL_SHA256: 'b'.repeat(64) }
    expect(loadConfig(env).iosPlatformSignedBuild?.reviewedApprovalSha256).toBe('b'.repeat(64))
    expect(() => loadConfig({ ...env, IOS_SIGNED_BUILD_OUTPUT_DIR: '/private/../builds' })).toThrow('绝对路径')
    expect(() => loadConfig({ ...env, IOS_SIGNING_POLICY_RELATIVE_PATH: '../policy.json' })).toThrow('相对路径')
    expect(() => loadConfig({ ...env, IOS_SIGNING_POLICY_SHA256: 'not-hash' })).toThrow('SHA-256')
  })
})
