import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { IosPlatformDemoVideoImportService, parseIosDemoVideoImport } from '../ios/platform-demo-video-import.js'
import { registerIosDemoVideoImportRoutes } from '../routes/ios-demo-video-import-routes.js'
import { registerLocalAccessGuard } from '../local-access.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { IosDemoVideoImportStore } from '../database/stores/ios-demo-video-import-store.js'
import type { ProcessResult, ProcessRunner, RunProcessOptions } from '../process.js'
import { type IosDemoVideoImportCoordinatorOptions } from './ios-demo-video-import-coordinator.js'
import { IosDeviceFence } from './ios-device-fence.js'

// Real DB/filesystem/fence/CLI adapters, synthetic CLI output only. No phone,
// no actual MP4 decoding, launch, stop or iMazing equivalence evidence.
const at = '2026-10-14T01:00:00.000Z'
const application = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A',
  bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const appUrl = 'file:///private/var/containers/Bundle/Application/CDF90F09-7867-4AC6-9549-14BBECB80CFD/VideoStabilizerDemo.app/'
const targetKey = createHash('sha256').update(application.udid.toUpperCase()).digest('hex')
const bytes = Buffer.from('synthetic file integrity fixture; not an encoded video')
const digest = createHash('sha256').update(bytes).digest('hex')
const ok: ProcessResult = { code: 0, stdout: '', stderr: '' }
let directory: string, artifactsRoot: string, scratchRoot: string, fenceRoot: string, source: string
let db: PlatformDatabase, store: IosDemoVideoImportStore, fence: IosDeviceFence, artifactId: string
let calls: Array<{ command: string; args: string[]; options?: RunProcessOptions }>
let processLists: boolean[], observation: number, uploaded: boolean
let uploadHook: ((args: string[], options?: RunProcessOptions) => Promise<ProcessResult | undefined>) | undefined
let jsonHook: ((kind: string, result: Record<string, unknown>) => void) | undefined
let queryHook: ((kind: string) => ProcessResult | undefined) | undefined
let options: IosDemoVideoImportCoordinatorOptions
let service: IosPlatformDemoVideoImportService, app: FastifyInstance
const failures = vi.fn()
function request() { return { requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId } }
function current() {
  const row = db.db.prepare('SELECT import_id FROM ios_demo_video_imports ORDER BY rowid DESC LIMIT 1').get() as { import_id: string }
  return store.get(row.import_id)
}
function lock() { return path.join(fenceRoot, `device-${targetKey}.lock`) }
beforeEach(async () => {
  directory = await mkdtemp(path.join(await realpath(tmpdir()), 'ios-import-host-'))
  artifactsRoot = path.join(directory, 'artifacts'); scratchRoot = path.join(directory, 'staging'); fenceRoot = path.join(directory, 'fences')
  await mkdir(artifactsRoot, { mode: 0o700 }); await mkdir(scratchRoot, { mode: 0o700 })
  source = path.join(artifactsRoot, 'source.mp4'); await writeFile(source, bytes)
  db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.exec(iosDemoVideoImportsMigration)
  db.db.prepare(`INSERT INTO devices
    (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'iPhone 17 Pro', 'Apple', '26', 0, 'arm64', 'xctest', 1, ?, 'ios')`).run(application.udid)
  artifactId = db.artifacts.insert({ kind: 'video', originalName: '原素材.mp4', mimeType: 'video/mp4', storagePath: source,
    sizeBytes: bytes.length, sha256: digest }).id
  store = new IosDemoVideoImportStore(db.db, application.bundleId, () => at)
  fence = new IosDeviceFence(fenceRoot, () => at)
  calls = []; processLists = [false, false]; observation = 0; uploaded = false; uploadHook = undefined; jsonHook = undefined; queryHook = undefined
  const runner: ProcessRunner = { run: vi.fn(async (command, args, commandOptions) => {
    calls.push({ command, args: [...args], options: commandOptions })
    if (command === '/trusted/python') {
      expect(args.slice(0, 4)).toEqual(['/trusted/ios_afc.py', 'upload-demo-video', application.udid, application.bundleId])
      expect(current().phase).toBe('transferring')
      const stat = await lstat(args[4]); expect(stat.mode & 0o777).toBe(0o600)
      expect(args[4]).not.toBe(source); expect(await readFile(args[4])).toEqual(bytes)
      expect(args.slice(6)).toEqual([digest, String(bytes.length)])
      uploaded = true
      const override = await uploadHook?.(args, commandOptions)
      return override ?? { ...ok, stdout: JSON.stringify({ target: { udid: args[2], bundleId: args[3] },
        remotePath: `Documents/compat-upload-${args[5]}.mp4`, byteLength: Number(args[7]), sha256: args[6] }) }
    }
    expect(command).toBe('xcrun'); expect(args.slice(0, 3)).toEqual(['devicectl', 'device', 'info'])
    const kind = args[3]
    const override = queryHook?.(kind); if (override) return override
    let result: Record<string, unknown>
    if (kind === 'details') result = { identifier: application.deviceIdentifier,
      hardwareProperties: { udid: application.udid, platform: 'iOS', deviceType: 'iPhone', reality: 'physical' },
      connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' },
      deviceProperties: { developerModeStatus: 'enabled', ddiServicesAvailable: true, bootState: 'booted' } }
    else if (kind === 'apps') result = { deviceIdentifier: application.deviceIdentifier, matchingBundleIdentifier: application.bundleId,
      apps: [{ bundleIdentifier: application.bundleId, version: application.version, bundleVersion: application.bundleVersion, url: appUrl }] }
    else {
      expect(kind).toBe('processes')
      const running = processLists[Math.min(observation++, processLists.length - 1)]
      result = { deviceIdentifier: application.deviceIdentifier, runningProcesses: [
        { executable: 'file:///sbin/launchd', processIdentifier: 1 },
        ...(running ? [{ executable: appUrl + application.executableName, processIdentifier: 900 }] : []),
      ] }
    }
    jsonHook?.(kind, result)
    await writeFile(args[args.indexOf('--json-output') + 1], JSON.stringify({
      info: { jsonVersion: 3, outcome: 'success', commandType: `devicectl.device.info.${kind}` }, result,
    }))
    return { ...ok, stdout: 'untrusted human text is ignored' }
  }) }
  options = { store, fence, runner, binding: { deviceId: 'iphone', application: { ...application } },
    afc: { afcPythonPath: '/trusted/python', afcToolPath: '/trusted/ios_afc.py' }, artifactsRoot, scratchRoot, ownerId: 'host-1', now: () => at }
  failures.mockReset()
  service = new IosPlatformDemoVideoImportService({ ...options, db: db.db, onFailure: failures })
  app = Fastify()
  registerLocalAccessGuard(app)
  registerIosDemoVideoImportRoutes(app, service)
})
afterEach(async () => { await service?.close(); await app?.close(); vi.restoreAllMocks(); db?.close(); await rm(directory, { recursive: true, force: true }) })


const url = '/api/ios/demo-video-imports'
const post = (payload: unknown) => app.inject({ method: 'POST', url, payload: payload as Record<string, unknown> })
async function finished(id: string) {
  await vi.waitFor(() => expect(service.get(id).phase).toMatch(/^(completed|recovery_required)$/))
  return service.get(id)
}
function redacted(value: unknown) {
  const json = JSON.stringify(value)
  for (const privateValue of [application.udid, application.deviceIdentifier, application.bundleId, source, scratchRoot, 'host-1', 'ownerId', 'fencingToken', 'storagePath']) {
    expect(json).not.toContain(privateValue)
  }
}
describe('standalone file import HTTP + real Host composition (synthetic CLI only)', () => {
  it('catalog and history are bounded metadata reads, never phone probes or admission', async () => {
    const catalog = await app.inject(`${url}/catalog`)
    expect(catalog.headers['cache-control']).toBe('no-store')
    expect(catalog.json()).toEqual({ enabled: true, maxBytes: 268435456, targets: [{ deviceId: 'iphone' }], videos: [{ id: artifactId, name: '原素材.mp4', byteLength: bytes.length }] })
    expect((await app.inject(url)).json()).toEqual([])
    redacted(catalog.json()); expect(calls).toEqual([])
  })
  it('returns a durable record with 202, polls to file-only completion and replays without phone I/O', async () => {
    const input = request(), response = await post(input)
    expect(response.statusCode).toBe(202); expect(response.json()).toMatchObject({ requestId: input.requestId, phase: 'reserved', fileVerified: false, reservationHeld: true })
    const id = response.json<{ id: string }>().id
    expect(service.get(id).id).toBe(id)
    const record = await finished(id)
    expect(record).toMatchObject({ phase: 'completed', fileVerified: true, reservationHeld: false })
    expect(uploaded).toBe(true)
    expect(calls.filter(call => call.command === '/trusted/python')).toHaveLength(1)
    const n = calls.length
    expect((await post(input)).json()).toEqual(record)
    expect(calls).toHaveLength(n)
    const get = await app.inject(`${url}/${id}`)
    expect(get.json()).toEqual(record); expect(get.headers['cache-control']).toBe('no-store')
    expect((await app.inject(url)).json()).toEqual([record]); redacted(record)
    expect(db.db.prepare('SELECT count(*) AS n FROM tasks').get()).toMatchObject({ n: 0 })
  })
  it('replays an in-flight UUID without replacing the original operation and rejects device contention', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    uploadHook = async () => { await held; return undefined }
    const input = request()
    try {
      const first = await post(input), id = first.json<{ id: string }>().id
      await vi.waitFor(() => expect(uploaded).toBe(true))
      expect((await post(input)).json()).toMatchObject({ id, phase: 'transferring' })
      expect((await post(request())).statusCode).toBe(409)
      expect((await post({ ...input, videoArtifactId: 'different' })).statusCode).toBe(409)
      expect(calls.filter(call => call.command === '/trusted/python')).toHaveLength(1)
      release(); expect((await finished(id)).phase).toBe('completed')
    } finally { release() }
  })
  it.each([{ udid: 'anything' }, { path: '/private/video.mp4' }, { trusted: true }, { stopDemo: true }])('rejects caller authority fields %o before admission', async extra => {
    expect((await post({ ...request(), ...extra })).statusCode).toBe(400)
    expect(calls).toEqual([]); expect(service.list()).toEqual([])
  })
  it('rejects malformed IDs and unexpected/missing fields, normalizes a UUID', () => {
    const valid = request()
    expect(parseIosDemoVideoImport({ ...valid, requestId: valid.requestId.toUpperCase() })).toEqual(valid)
    for (const value of [null, [], {}, { ...valid, requestId: 'uuid' }, { ...valid, deviceId: '' }, { ...valid, videoArtifactId: 'x'.repeat(129) }]) {
      expect(() => parseIosDemoVideoImport(value)).toThrow('只接受')
    }
  })
  it('keeps remote host/origin and oversized bodies outside the operation boundary', async () => {
    for (const headers of [{ host: '192.168.1.20:3001' }, { origin: 'https://evil.example' }]) {
      expect((await app.inject({ method: 'POST', url, headers, payload: request() })).statusCode).toBe(403)
    }
    expect((await post({ ...request(), padding: 'x'.repeat(1500) })).statusCode).toBe(413)
    expect(calls).toEqual([]); expect(service.list()).toEqual([])
  })
  it('sanitizes failures, persists recovery and retains fences; query does not retry', async () => {
    uploadHook = async () => ({ ...ok, code: 1, stderr: `SECRET ${source} ${application.udid}` })
    const response = await post(request()), id = response.json<{ id: string }>().id
    expect(await finished(id)).toMatchObject({ phase: 'recovery_required', fileVerified: false, reservationHeld: true, failureCode: 'IOS_AFC_PUSH_FAILED' })
    await vi.waitFor(() => expect(failures).toHaveBeenCalledOnce())
    expect(await lstat(lock())).toMatchObject({})
    const n = calls.length, record = (await app.inject(`${url}/${id}`)).json()
    redacted(record); expect(JSON.stringify(record)).not.toContain('SECRET'); expect(calls).toHaveLength(n)
    expect((await post(request())).statusCode).toBe(409)
  })
  it('blocks a running Demo without stopping it or transferring any video', async () => {
    processLists = [true]
    const response = await post(request()), id = response.json<{ id: string }>().id
    expect(await finished(id)).toMatchObject({ phase: 'recovery_required', failureCode: 'IOS_DEMO_IMPORT_PROCESS_RUNNING' })
    expect(uploaded).toBe(false)
    expect(calls.every(call => call.command === 'xcrun' && call.args[2] === 'info')).toBe(true)
  })
  it('close aborts but waits for actual subprocess settlement, retaining occupation on failure', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    uploadHook = async () => { await held; return undefined }
    try {
      const response = await post(request()), id = response.json<{ id: string }>().id
      await vi.waitFor(() => expect(uploaded).toBe(true))
      // Replaying the active request must not discard the original abort controller.
      await post({ requestId: response.json<{ requestId: string }>().requestId, deviceId: 'iphone', videoArtifactId: artifactId })
      let closed = false
      const closing = service.close().then(() => { closed = true })
      await Promise.resolve(); expect(closed).toBe(false)
      expect(calls.find(call => call.command === '/trusted/python')?.options?.signal?.aborted).toBe(true)
      expect(service.catalog().enabled).toBe(false)
      expect((await post(request())).statusCode).toBe(503)
      expect(service.get(id).reservationHeld).toBe(true)
      release(); await closing
      expect(service.get(id).phase).toBe('recovery_required')
      expect(await lstat(lock())).toMatchObject({})
    } finally { release() }
  })
  it('uses 404 for unknown records and safe machine errors for unknown resources/bindings', async () => {
    expect((await app.inject(`${url}/not-a-uuid`)).statusCode).toBe(404)
    expect((await app.inject(`${url}/${randomUUID()}`)).statusCode).toBe(404)
    expect((await post({ ...request(), deviceId: 'other' })).statusCode).toBe(409)
    expect((await post({ ...request(), videoArtifactId: 'missing' })).statusCode).toBe(400)
    expect(calls).toEqual([])
  })
  it('does not install schema implicitly; rejects unregistered trusted bindings', () => {
    const empty = new PlatformDatabase({ databasePath: path.join(directory, 'unprovisioned.sqlite'), seedDevice: false })
    try {
      expect(() => new IosPlatformDemoVideoImportService({ ...options, db: empty.db })).toThrow('IOS_DEMO_IMPORT_SCHEMA_NOT_PROVISIONED')
      expect(empty.db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined()
    } finally { empty.close() }
    expect(() => new IosPlatformDemoVideoImportService({ ...options, db: db.db, binding: { ...options.binding, deviceId: 'missing' } })).toThrow('IOS_DEMO_IMPORT_BINDING_INVALID')
  })
  it('disabled routes remain queryable and cannot admit any operation', async () => {
    const disabled = Fastify(); registerLocalAccessGuard(disabled); registerIosDemoVideoImportRoutes(disabled)
    try {
      expect((await disabled.inject(`${url}/catalog`)).json()).toMatchObject({ enabled: false, reason: 'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', targets: [], videos: [] })
      expect((await disabled.inject(url)).json()).toEqual([])
      expect((await disabled.inject(`${url}/${randomUUID()}`)).statusCode).toBe(503)
      expect((await disabled.inject({ method: 'POST', url, payload: request() })).statusCode).toBe(503)
      expect((await disabled.inject({ method: 'POST', url, payload: { ...request(), path: source } })).statusCode).toBe(400)
      expect(calls).toEqual([]); expect(service.list()).toEqual([])
    } finally { await disabled.close() }
  })
  it('logs recovery persistence failure instead of silently hiding the AggregateError', async () => {
    db.db.exec(`CREATE TRIGGER simulate_recovery_storage_failure BEFORE UPDATE OF phase ON ios_demo_video_imports
      WHEN NEW.phase = 'recovery_required' BEGIN SELECT RAISE(ABORT, 'recovery audit unavailable'); END;`)
    uploadHook = async () => ({ ...ok, code: 1, stderr: 'PRIVATE diagnostics' })
    const response = await post(request()), id = response.json<{ id: string }>().id
    await vi.waitFor(() => expect(failures).toHaveBeenCalledOnce())
    expect(failures.mock.calls[0][0]).toBeInstanceOf(AggregateError)
    expect(failures.mock.calls[0][1]).toBe(id)
    expect(service.get(id)).toMatchObject({ phase: 'transferring', reservationHeld: true, fileVerified: false })
    expect(await lstat(lock())).toMatchObject({})
    redacted((await app.inject(`${url}/${id}`)).json())
    expect((await post(request())).statusCode).toBe(409)
  })
  it('caps history at 20 records, newest first, without starting work from queries', async () => {
    for (let n = 0; n < 22; n++) {
      const response = await post(request())
      expect(response.statusCode).toBe(202)
      await finished(response.json<{ id: string }>().id)
    }
    const expected = db.db.prepare('SELECT import_id FROM ios_demo_video_imports ORDER BY created_at DESC, rowid DESC LIMIT 20').all().map(row => row.import_id)
    const count = calls.length
    expect(service.list().map(item => item.id)).toEqual(expected)
    expect(service.list()).toHaveLength(20)
    expect(calls).toHaveLength(count)
    redacted(service.list())
  })
  it('caps catalog videos at 100 and excludes incompatible declared metadata', () => {
    const add = (name: string, mimeType: string, sizeBytes: number) => db.artifacts.insert({ kind: 'video', originalName: name, mimeType, sizeBytes, sha256: digest, storagePath: path.join(artifactsRoot, randomUUID() + '.mp4') })
    for (let n = 0; n < 105; n++) add(`clip-${n}.MP4`, 'video/mp4', bytes.length)
    for (const [name, mime, size] of [['x.mov', 'video/mp4', 10], ['x.mp4', 'video/quicktime', 10], ['empty.mp4', 'video/mp4', 0], ['huge.mp4', 'video/mp4', 268435457]] as const) add(name, mime, size)
    const videos = service.catalog().videos
    expect(videos).toHaveLength(100)
    expect(videos[0].name).toBe('clip-104.MP4')
    redacted(videos); expect(calls).toEqual([])
  })
})

describe('trusted Host recovery is NOT a browser unlock API', () => {
  it('explicit Host action is tracked; HTTP queries reflect recovered, not completed', async () => {
    processLists = [true]
    const response = await post(request()), id = response.json<{ id: string }>().id
    await finished(id)
    await vi.waitFor(() => expect(failures).toHaveBeenCalledOnce())
    processLists = [false]
    const count = calls.filter(call => call.command === '/trusted/python').length
    expect(await service.recover(id)).toMatchObject({ phase: 'recovered', reservationHeld: false, fileVerified: false })
    expect((await app.inject(`${url}/${id}`)).json()).toMatchObject({ phase: 'recovered', reservationHeld: false })
    expect(calls.filter(call => call.command === '/trusted/python')).toHaveLength(count)
    redacted(service.get(id))
    const callCount = calls.length
    expect((await app.inject({ method: 'POST', url: `${url}/${id}/recover`, payload: {} })).statusCode).toBe(404)
    expect(calls).toHaveLength(callCount)
  })
  it('rejects active import recovery before any second device operation', async () => {
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    uploadHook = async () => { enter(); await pending; return undefined }
    const response = await post(request()), id = response.json<{ id: string }>().id
    await entered
    try { await expect(service.recover(id)).rejects.toThrow('IOS_DEMO_IMPORT_RECOVERY_BUSY') }
    finally { release(); await finished(id) }
  })
  it('service close aborts recovery but awaits its actual pending query before DB close', async () => {
    processLists = [true]
    const response = await post(request()), id = response.json<{ id: string }>().id
    await finished(id); await vi.waitFor(() => expect(failures).toHaveBeenCalledOnce())
    processLists = [false]
    const underlying = options.runner.run.bind(options.runner)
    let entered!: () => void, release!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(options.runner, 'run').mockImplementation(async (command, args, runOptions) => {
      if (command === 'xcrun') { entered(); await pending }
      return underlying(command, args, runOptions)
    })
    const recovering = service.recover(id).catch((error: unknown) => error)
    await entering
    let closed = false
    const closing = service.close().then(() => { closed = true })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(closed).toBe(false)
      await expect(service.recover(id)).rejects.toThrow('IOS_DEMO_IMPORT_SERVICE_CLOSING')
      expect(service.get(id).reservationHeld).toBe(true)
    } finally { release(); await recovering; await closing }
    expect(service.get(id)).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(await lstat(lock())).toMatchObject({})
  })
})
