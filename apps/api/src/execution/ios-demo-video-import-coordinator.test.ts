import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase } from '../database.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { IosDemoVideoImportStore } from '../database/stores/ios-demo-video-import-store.js'
import type { ProcessResult, ProcessRunner, RunProcessOptions } from '../process.js'
import { IosDemoVideoImportCoordinator, type IosDemoVideoImportCoordinatorOptions } from './ios-demo-video-import-coordinator.js'
import { IosDeviceFence } from './ios-device-fence.js'

// Real DB/filesystem/fence/CLI adapters, synthetic CLI output only. No phone,
// no actual MP4 decoding, launch, stop or iMazing equivalence evidence.
const at = '2026-10-14T01:00:00.000Z'
const application = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A',
  bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const appUrl = 'file:///private/var/containers/Bundle/Application/CDF90F09-7867-4AC6-9549-14BBECB80CFD/VideoStabilizerDemo.app/'
const otherAppUrl = appUrl.replace('CDF90F09', 'ADF90F09')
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
let options: IosDemoVideoImportCoordinatorOptions, coordinator: IosDemoVideoImportCoordinator
function request() { return { requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: artifactId } }
function current() {
  const row = db.db.prepare('SELECT import_id FROM ios_demo_video_imports ORDER BY rowid DESC LIMIT 1').get() as { import_id: string }
  return store.get(row.import_id)
}
function lock() { return path.join(fenceRoot, `device-${targetKey}.lock`) }
const signal = () => new AbortController().signal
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
  coordinator = new IosDemoVideoImportCoordinator(options)
})
afterEach(async () => { vi.restoreAllMocks(); db?.close(); await rm(directory, { recursive: true, force: true }) })

describe('standalone import composed Host (no real phone)', () => {
  it('observes stopped identity, uploads only a private snapshot, persists proof and releases before completed', async () => {
    const complete = store.completeAfterFenceRelease.bind(store)
    vi.spyOn(store, 'completeAfterFenceRelease').mockImplementation(claim => {
      expect(store.get(claim.leaseId).phase).toBe('releasing')
      return complete(claim)
    })
    const release = fence.releaseAfterIdle.bind(fence)
    vi.spyOn(fence, 'releaseAfterIdle').mockImplementation(async claim => {
      expect(current()).toMatchObject({ phase: 'releasing', reservationHeld: true, fileVerified: true })
      expect(await lstat(lock())).toMatchObject({})
      await release(claim)
      await expect(lstat(lock())).rejects.toMatchObject({ code: 'ENOENT' })
      expect(current().reservationHeld).toBe(true)
    })
    const result = await coordinator.run(request(), signal())
    expect(result).toMatchObject({ phase: 'completed', reservationHeld: false, fileVerified: true, originalName: '原素材.mp4' })
    expect(result.events.map(event => event.phase)).toEqual(['reserved', 'transferring', 'verified', 'releasing', 'completed'])
    expect(calls.map(call => call.command === 'xcrun' ? call.args[3] : call.args[1])).toEqual([
      'details', 'apps', 'processes', 'apps', 'details', 'upload-demo-video', 'details', 'apps', 'processes', 'apps', 'details',
    ])
    expect(calls.every(call => !call.args.includes('launch') && !call.args.includes('terminate'))).toBe(true)
    expect(await readdir(scratchRoot)).toEqual([]); expect(await readFile(source)).toEqual(bytes)
    expect(JSON.stringify(result)).not.toContain(source); expect(JSON.stringify(result)).not.toContain(application.udid)
  })
  it('completed request replay is read-only even for a different Host owner', async () => {
    const input = request(), first = await coordinator.run(input, signal()), count = calls.length
    const other = new IosDemoVideoImportCoordinator({ ...options, ownerId: 'host-2' })
    expect(await other.run(input, signal())).toEqual(first); expect(calls).toHaveLength(count)
  })
  it('running Demo blocks upload without attempting termination or launch and retains both locks', async () => {
    processLists = [true]
    const input = request()
    await expect(coordinator.run(input, signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
    expect(uploaded).toBe(false)
    expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true, fileVerified: false, failureCode: 'IOS_DEMO_IMPORT_PROCESS_RUNNING' })
    expect(await lstat(lock())).toMatchObject({}); expect(await readdir(scratchRoot)).toHaveLength(1)
    expect(calls.some(call => call.args.includes('terminate') || call.args.includes('launch'))).toBe(false)
    const count = calls.length
    await expect(coordinator.run(input, signal())).resolves.toMatchObject({ phase: 'recovery_required' })
    expect(calls).toHaveLength(count)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_DEVICE_BUSY')
  })
  it('post-transfer restart retains a verified file receipt, not SDK success or released ownership', async () => {
    processLists = [false, true]
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RESTARTED')
    expect(current()).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
    expect(current().events.map(event => event.phase)).toEqual(['reserved', 'transferring', 'verified', 'recovery_required'])
    expect(await lstat(lock())).toMatchObject({}); expect(await readdir(scratchRoot)).toEqual([])
  })
  it('changed installation after transfer retains ownership and verified receipt', async () => {
    jsonHook = (kind, result) => { if (uploaded && kind === 'apps') (result.apps as Array<Record<string, unknown>>)[0].url = otherAppUrl }
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_APPLICATION_CHANGED')
    expect(current()).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
  })
  it.each(['udid', 'deviceIdentifier', 'version', 'developerMode', 'ddi', 'tunnel'] as const)('rejects actual observation mismatch: %s before AFC', async field => {
    jsonHook = (kind, result) => {
      if (kind === 'details') {
        if (field === 'udid') (result.hardwareProperties as Record<string, unknown>).udid = '00008150-000404A80E62401D'
        if (field === 'deviceIdentifier') result.identifier = randomUUID()
        if (field === 'developerMode') (result.deviceProperties as Record<string, unknown>).developerModeStatus = 'disabled'
        if (field === 'ddi') (result.deviceProperties as Record<string, unknown>).ddiServicesAvailable = false
        if (field === 'tunnel') (result.connectionProperties as Record<string, unknown>).tunnelState = 'disconnected'
      }
      if (kind === 'apps' && field === 'version') (result.apps as Array<Record<string, unknown>>)[0].version = '2.0'
    }
    await expect(coordinator.run(request(), signal())).rejects.toThrow(/IOS_DEMO_PROCESS_/)
    expect(uploaded).toBe(false); expect(current().reservationHeld).toBe(true)
  })
  it('slow post-query rechecks cannot refresh an old process absence sample', async () => {
    let clock = at
    coordinator = new IosDemoVideoImportCoordinator({ ...options, now: () => clock })
    jsonHook = kind => { if (kind === 'processes') clock = '2026-10-14T01:00:06.000Z' }
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_OBSERVATION_INVALID')
    expect(uploaded).toBe(false); expect(current().reservationHeld).toBe(true)
  })
  it('cancel after successful upload but before release retains verified receipt and physical fence', async () => {
    const controller = new AbortController(), begin = store.beginRelease.bind(store)
    vi.spyOn(store, 'beginRelease').mockImplementation((claim, proof) => {
      const result = begin(claim, proof); controller.abort(); return result
    })
    await expect(coordinator.run(request(), controller.signal)).rejects.toThrow('IOS_DEMO_IMPORT_ABORTED')
    expect(current()).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
    expect(await lstat(lock())).toMatchObject({})
  })
  it('SQL completion failure after physical release is recoverable, not a completed upload', async () => {
    vi.spyOn(store, 'completeAfterFenceRelease').mockImplementation(() => { throw new Error('storage unavailable') })
    await expect(coordinator.run(request(), signal())).rejects.toThrow('storage unavailable')
    expect(current()).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
    await expect(lstat(lock())).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_DEVICE_BUSY')
  })
  it('does not accept human stdout as device identity when the JSON query fails', async () => {
    queryHook = () => ({ ...ok, code: 1, stdout: 'paired, trusted and stopped' })
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_PROCESS_QUERY_FAILED')
    expect(uploaded).toBe(false); expect(current().phase).toBe('recovery_required')
  })
  it.each(['target', 'path', 'size', 'hash', 'truncated', 'nonzero', 'malformed'])('invalid AFC receipt (%s) cannot mark verified or release', async field => {
    uploadHook = async args => {
      const receipt = { target: { udid: application.udid, bundleId: application.bundleId }, remotePath: `Documents/compat-upload-${args[5]}.mp4`, byteLength: bytes.length, sha256: digest }
      if (field === 'target') receipt.target.bundleId = 'com.other.Demo'
      if (field === 'path') receipt.remotePath = 'Documents/else.mp4'
      if (field === 'size') receipt.byteLength++
      if (field === 'hash') receipt.sha256 = 'a'.repeat(64)
      return { ...ok, code: field === 'nonzero' ? 2 : 0, stdoutTruncated: field === 'truncated', stdout: field === 'malformed' ? 'not JSON' : JSON.stringify(receipt) }
    }
    await expect(coordinator.run(request(), signal())).rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    expect(current()).toMatchObject({ phase: 'recovery_required', failureCode: 'IOS_AFC_PUSH_FAILED', fileVerified: false, reservationHeld: true })
    expect(await lstat(lock())).toMatchObject({}); expect(await readdir(scratchRoot)).toHaveLength(1)
  })
  it('rejects a pre-aborted request before any durable admission or command', async () => {
    const controller = new AbortController(); controller.abort()
    await expect(coordinator.run(request(), controller.signal)).rejects.toThrow('IOS_DEMO_IMPORT_ABORTED')
    expect(calls).toEqual([]); expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_imports').get()).toMatchObject({ n: 0 })
  })
  it('waits for upload settlement on cancel and retains ownership afterwards', async () => {
    const controller = new AbortController()
    let entered!: () => void, finish!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const finishing = new Promise<void>(resolve => { finish = resolve })
    uploadHook = async () => { entered(); await finishing; return undefined }
    let settled = false
    const run = coordinator.run(request(), controller.signal).then(() => { settled = true }, error => { settled = true; return error })
    await entering; controller.abort(); await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false); expect(current().phase).toBe('transferring')
    const otherFence = new IosDeviceFence(fenceRoot)
    await expect(otherFence.runExclusive({ targetKey, leaseId: 'other', ownerId: 'other', fencingToken: 2 }, signal(), async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    finish(); expect(await run).toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true, fileVerified: false })
    expect(await lstat(lock())).toMatchObject({})
  })
  it('shares the same physical lock with another process even when SQL cannot observe its operation', async () => {
    const otherFence = new IosDeviceFence(fenceRoot)
    const otherClaim = { targetKey, leaseId: 'external-platform-execution', ownerId: 'execution-host', fencingToken: 1 }
    await otherFence.runExclusive(otherClaim, signal(), async () => undefined)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    expect(calls).toEqual([]); expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(JSON.parse(await readFile(path.join(lock(), 'owner.json'), 'utf8'))).toMatchObject(otherClaim)
  })
  it('binding device ID mismatch rejects before reserving', async () => {
    await expect(coordinator.run({ ...request(), deviceId: 'another' }, signal())).rejects.toThrow('IOS_DEMO_IMPORT_BINDING_MISMATCH')
    expect(calls).toEqual([]); expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_imports').get()).toMatchObject({ n: 0 })
  })
  it('registered physical target mismatch retains a recovery record without any phone command', async () => {
    coordinator = new IosDemoVideoImportCoordinator({ ...options, binding: { deviceId: 'iphone', application: { ...application, udid: '00008150-000404A80E62401D' } } })
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_BINDING_MISMATCH')
    expect(calls).toEqual([]); expect(current().phase).toBe('recovery_required')
  })
  it('validates actual source digest before the first device query', async () => {
    await writeFile(source, Buffer.alloc(bytes.length, 0))
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_CHANGED')
    expect(calls).toEqual([]); expect(current().phase).toBe('recovery_required')
  })
  it('refuses a source symlink before device access', async () => {
    const original = path.join(directory, 'real.mp4'); await writeFile(original, bytes)
    await rm(source); await symlink(original, source)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    expect(calls).toEqual([]); expect(current().reservationHeld).toBe(true)
  })
  it('unsafe staging permissions fail closed before device access', async () => {
    await chmod(scratchRoot, 0o755)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_UNSAFE')
    expect(calls).toEqual([]); expect(current().reservationHeld).toBe(true)
  })
  it('physical release failure retains SQL reservation and verified receipt, not completed', async () => {
    vi.spyOn(fence, 'releaseAfterIdle').mockRejectedValue(new Error('IOS_DEVICE_FENCE_LOST'))
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEVICE_FENCE_LOST')
    expect(current()).toMatchObject({ phase: 'recovery_required', fileVerified: true, reservationHeld: true })
    expect(current().events.map(event => event.phase)).toContain('releasing')
    expect(await lstat(lock())).toMatchObject({})
  })
  it('surfaced persistence failure does not release physical ownership', async () => {
    processLists = [true]
    vi.spyOn(store, 'requireRecovery').mockImplementation(() => { throw new Error('storage unavailable') })
    const error = await coordinator.run(request(), signal()).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error).toMatchObject({ message: 'IOS_DEMO_IMPORT_RECOVERY_PERSIST_FAILED', errors: [expect.objectContaining({ message: 'IOS_DEMO_IMPORT_PROCESS_RUNNING' }), expect.objectContaining({ message: 'storage unavailable' })] })
    expect(current().reservationHeld).toBe(true); expect(await lstat(lock())).toMatchObject({})
  })
})

describe('explicit same-Host import recovery (synthetic CLI; no phone)', () => {
  async function failWithRunningDemo() {
    processLists = [true]
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
    return current().id
  }
  function uploads() { return calls.filter(call => call.command !== 'xcrun').length }
  it('reobserves idle, persists recovery proof, removes the fence before SQL release, without uploading', async () => {
    const id = await failWithRunningDemo(), count = uploads()
    processLists = [false]
    const complete = store.completeRecoveryAfterFenceRelease.bind(store)
    vi.spyOn(store, 'completeRecoveryAfterFenceRelease').mockImplementation(claim => {
      expect(current()).toMatchObject({ phase: 'recovery_releasing', reservationHeld: true })
      return complete(claim)
    })
    const recoverFence = fence.recoverAfterIdle.bind(fence)
    vi.spyOn(fence, 'recoverAfterIdle').mockImplementation(async (claim, abort, action) => {
      const result = await recoverFence(claim, abort, action)
      await expect(lstat(lock())).rejects.toMatchObject({ code: 'ENOENT' })
      expect(current().reservationHeld).toBe(true)
      return result
    })
    const result = await coordinator.recover(id, signal())
    expect(result).toMatchObject({ phase: 'recovered', reservationHeld: false, recoveryRequired: false,
      fileVerified: false, failureCode: 'IOS_DEMO_IMPORT_PROCESS_RUNNING' })
    expect(result.events.map(event => event.phase)).toEqual(['reserved', 'recovery_required', 'recovery_releasing', 'recovered'])
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 1 })
    expect(uploads()).toBe(count)
    expect(calls.every(call => !call.args.includes('terminate') && !call.args.includes('launch') && !call.args.includes('delete'))).toBe(true)
    expect(await readdir(scratchRoot)).toHaveLength(1) // no implicit cleanup
    expect(JSON.stringify(result)).not.toContain(application.udid)
    await expect(coordinator.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SETTLEMENT_UNPROVEN')
    // A NEW explicitly requested import may now acquire the device.
    await expect(coordinator.run(request(), signal())).resolves.toMatchObject({ phase: 'completed' })
  })
  it('retains a verified receipt but does not call interrupted upload completed', async () => {
    processLists = [false, true]
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RESTARTED')
    const id = current().id, count = uploads()
    processLists = [false]
    expect(await coordinator.recover(id, signal())).toMatchObject({ phase: 'recovered', fileVerified: true, reservationHeld: false })
    expect(uploads()).toBe(count)
  })
  it('blocks recovery while the real upload Promise has not settled', async () => {
    let entered!: () => void, finish!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const finishing = new Promise<void>(resolve => { finish = resolve })
    uploadHook = async () => { entered(); await finishing; return { code: 1, stdout: '', stderr: 'fixture interrupted' } }
    const run = coordinator.run(request(), signal()).catch((error: unknown) => error)
    await entering
    const id = current().id
    try {
      await expect(coordinator.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SETTLEMENT_UNPROVEN')
      expect(current().phase).toBe('transferring')
    } finally { finish(); await run }
    expect(await coordinator.recover(id, signal())).toMatchObject({ phase: 'recovered', fileVerified: false })
  })
  it('refuses restarted/same-owner coordinator takeover despite an identical disk identity', async () => {
    const id = await failWithRunningDemo(), count = calls.length
    const restarted = new IosDemoVideoImportCoordinator({ ...options, fence: new IosDeviceFence(fenceRoot) })
    await expect(restarted.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SETTLEMENT_UNPROVEN')
    expect(calls).toHaveLength(count)
    expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(await lstat(lock())).toMatchObject({})
  })
  it('never adopts or deletes another Host fence after a failed acquisition', async () => {
    const other = new IosDeviceFence(fenceRoot)
    const identity = { targetKey, leaseId: 'other-import', ownerId: 'other-host', fencingToken: 3 }
    await other.runExclusive(identity, signal(), async () => undefined)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    await expect(coordinator.recover(current().id, signal())).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    expect(calls).toEqual([])
    expect(JSON.parse(await readFile(path.join(lock(), 'owner.json'), 'utf8'))).toMatchObject(identity)
  })
  it('refuses a changed installation and retains both locks without transfer or process termination', async () => {
    const id = await failWithRunningDemo()
    processLists = [false]
    jsonHook = (kind, result) => { if (kind === 'apps') (result.apps as Array<Record<string, unknown>>)[0].url = otherAppUrl }
    await expect(coordinator.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_APPLICATION_CHANGED')
    expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    expect(await lstat(lock())).toMatchObject({})
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 0 })
  })
  it('failed idle probe closes normal admission, but an explicit fresh retry can recover', async () => {
    const id = await failWithRunningDemo()
    await expect(coordinator.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
    expect(current().reservationHeld).toBe(true)
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_DEVICE_BUSY')
    processLists = [false]
    expect(await coordinator.recover(id, signal())).toMatchObject({ phase: 'recovered', reservationHeld: false })
  })
  it('aborted recovery does not probe or remove the retained physical lock', async () => {
    const id = await failWithRunningDemo(), count = calls.length
    const abort = new AbortController(); abort.abort()
    await expect(coordinator.recover(id, abort.signal)).rejects.toThrow('IOS_DEMO_IMPORT_ABORTED')
    expect(calls).toHaveLength(count); expect(await lstat(lock())).toMatchObject({})
    expect(current().reservationHeld).toBe(true)
  })
  it('recovery proof write failure retains locks and reports storage failures', async () => {
    const id = await failWithRunningDemo()
    processLists = [false]
    vi.spyOn(store, 'beginRecoveryRelease').mockImplementation(() => { throw new Error('storage failure') })
    await expect(coordinator.recover(id, signal())).rejects.toThrow('storage failure')
    expect(current().reservationHeld).toBe(true); expect(await lstat(lock())).toMatchObject({})
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 0 })
  })
  it('can safely re-acquire an absent fence if SQL finalization failed AFTER physical release', async () => {
    const id = await failWithRunningDemo()
    processLists = [false]
    vi.spyOn(store, 'completeRecoveryAfterFenceRelease').mockImplementationOnce(() => { throw new Error('storage failure') })
    await expect(coordinator.recover(id, signal())).rejects.toThrow('storage failure')
    expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
    await expect(lstat(lock())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await coordinator.recover(id, signal())).toMatchObject({ phase: 'recovered', reservationHeld: false })
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 2 })
  })
  it('never reuses an original immutable release proof when recovering a failed normal release', async () => {
    vi.spyOn(fence, 'releaseAfterIdle').mockRejectedValueOnce(new Error('IOS_DEVICE_FENCE_LOST'))
    await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEVICE_FENCE_LOST')
    const id = current().id, previous = db.db.prepare('SELECT idle_proof_json FROM ios_demo_video_imports').get()?.idle_proof_json
    const result = await coordinator.recover(id, signal())
    expect(result).toMatchObject({ phase: 'recovered', fileVerified: true })
    expect(db.db.prepare('SELECT idle_proof_json FROM ios_demo_video_imports').get()?.idle_proof_json).toBe(previous)
    expect(db.db.prepare('SELECT count(*) AS n FROM ios_demo_video_import_recovery_proofs').get()).toMatchObject({ n: 1 })
  })
})

it('rejects concurrent recovery requests before a second idle probe', async () => {
  processLists = [true]
  await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
  const id = current().id
  processLists = [false]
  const underlying = options.runner.run.bind(options.runner)
  let enter!: () => void, finish!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const finishing = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(options.runner, 'run').mockImplementation(async (command, args, runOptions) => {
    if (command === 'xcrun' && args[3] === 'details') { enter(); await finishing }
    return underlying(command, args, runOptions)
  })
  const recovery = coordinator.recover(id, signal())
  await entered
  try { await expect(coordinator.recover(id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_RECOVERY_BUSY') }
  finally { finish() }
  expect(await recovery).toMatchObject({ phase: 'recovered' })
})

it('uncertain device readiness prevents recovery release', async () => {
  processLists = [true]
  await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
  processLists = [false]
  jsonHook = (kind, result) => { if (kind === 'details') (result.connectionProperties as Record<string, unknown>).pairingState = 'unpaired' }
  await expect(coordinator.recover(current().id, signal())).rejects.toThrow('IOS_DEMO_PROCESS_DEVICE_NOT_READY')
  expect(current()).toMatchObject({ phase: 'recovery_required', reservationHeld: true })
  expect(await lstat(lock())).toMatchObject({})
})

it('a slow recovery observation cannot refresh an old process-absence sample', async () => {
  let clock = at
  const timedStore = new IosDemoVideoImportStore(db.db, application.bundleId, () => clock)
  coordinator = new IosDemoVideoImportCoordinator({ ...options, store: timedStore, now: () => clock })
  processLists = [true]
  await expect(coordinator.run(request(), signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_RUNNING')
  processLists = [false]
  jsonHook = (kind) => { if (kind === 'processes') clock = '2026-10-14T01:00:06.000Z' }
  await expect(coordinator.recover(current().id, signal())).rejects.toThrow('IOS_DEMO_IMPORT_PROCESS_OBSERVATION_INVALID')
  expect(current().reservationHeld).toBe(true)
  expect(await lstat(lock())).toMatchObject({})
})
