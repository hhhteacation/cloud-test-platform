import { afterEach, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { IosDemoProtocolAdapter, type IosDemoTransport, type IosDemoProtocolAdapterOptions } from './ios-demo-protocol-adapter.js'
import { initializeIosExecutionLedger, IosExecutionLedger, type IosQueuedRun, type IosAttemptSnapshot } from './ios-execution-ledger.js'
import { IosProtocolWorker } from './ios-protocol-worker.js'
import { IosResultFiles } from './ios-result-files.js'
import type { IosVideoResult } from './ios-result-contract.js'

const roots: string[] = []
const databases: DatabaseSync[] = []
afterEach(async () => {
  databases.splice(0).forEach(db => db.close())
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const initial = '2026-10-10T10:00:00.000Z'
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
function spec(): IosQueuedRun {
  return { taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone-1', deadlineAt: '2026-10-10T10:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'controlled-demo', version: '1' },
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 5, sequence: 1 }],
  }
}
async function setup(queued = spec()) {
  const root = await mkdtemp(join(tmpdir(), 'ios-demo-adapter-')); roots.push(root)
  let now = initial
  const db = new DatabaseSync(':memory:'); databases.push(db); initializeIosExecutionLedger(db)
  const ledger = new IosExecutionLedger(db, { now: () => now, protocolSupported: true }); ledger.queue(queued)
  const files = await IosResultFiles.open(root, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const remote = new Map<string, Buffer>()
  const calls: string[] = []
  const transport: IosDemoTransport = {
    probe: async () => ({ status: 'ready', deviceId: queued.deviceId, applicationSha256: queued.environment.application.sha256,
      protocol: queued.environment.protocol, observedAt: now }),
    prepareAttempt: async (_scope, path) => { calls.push(`prepare:${path}`) },
    write: async (_scope, path, bytes) => { calls.push(`write:${path}`); remote.set(path, Buffer.from(bytes)) },
    launch: async (_scope, request) => { calls.push(`launch:${request.manifestPath}`) },
    read: async (_scope, path) => { calls.push(`read:${path}`); return remote.get(path) ?? null },
    stop: async () => { calls.push('stop'); return { noActiveOperations: true } },
    cleanupAttempt: async (_scope, path) => { calls.push(`cleanup:${path}`) },
  }
  const artifacts: IosDemoProtocolAdapterOptions['artifacts'] = { read: async () => Buffer.from('input') }
  const adapter = new IosDemoProtocolAdapter({ ledger, files, transport, artifacts, runnerNodeId: 'node-1', now: () => now })
  const worker = new IosProtocolWorker({ ledger, files, adapter, runnerNodeId: 'node-1', leaseDurationMs: 60_000, operationTimeoutMs: 1_000 })
  return { root, db, ledger, files, remote, calls, transport, artifacts, adapter, worker, setNow: (value: string) => { now = value } }
}
function deviceResult(attempt: IosAttemptSnapshot, taskVideoId = 'video-1', failed = false) {
  const m = attempt.manifest.manifest; const video = m.videos.find(entry => entry.taskVideoId === taskVideoId)!
  const output = Buffer.from('test-only-output')
  const result: IosVideoResult = { schemaVersion: 'ios-video-result@1', taskId: m.taskId, deviceRunId: m.deviceRunId,
    attemptId: m.attemptId, deviceId: m.deviceId, leaseId: m.leaseId, fencingToken: m.fencingToken,
    manifestSha256: attempt.manifest.sha256, taskVideoId, inputSha256: video.inputSha256, environment: m.environment,
    startedAt: initial, completedAt: initial, sdkResult: { status: failed ? 'failed' : 'passed', errorCode: failed ? 'SDK_FAIL' : null },
    output: failed ? null : { path: video.outputPath, sha256: hash(output), sizeBytes: output.byteLength } }
  const resultBytes = Buffer.from(JSON.stringify(result))
  const completionBytes = Buffer.from(JSON.stringify({ schemaVersion: 'ios-result-complete@1', attemptId: m.attemptId,
    taskVideoId, manifestSha256: attempt.manifest.sha256, resultPath: video.resultPath, resultSha256: hash(resultBytes) }))
  return { video, resultBytes, completionBytes, output }
}
function publishRemote(s: Awaited<ReturnType<typeof setup>>, attempt: IosAttemptSnapshot, taskVideoId = 'video-1', failed = false) {
  const value = deviceResult(attempt, taskVideoId, failed)
  const prefix = 'Documents/compat-platform/'
  s.remote.set(prefix + value.video.resultPath, value.resultBytes)
  s.remote.set(prefix + value.video.resultPath + '.complete', value.completionBytes)
  if (!failed) s.remote.set(prefix + value.video.outputPath, value.output)
  return value
}
const signal = () => new AbortController().signal

it('imports only attempt inputs, explicitly launches a manifest, then collects and releases after trusted idle', async () => {
  const s = await setup(); s.remote.set('Documents/old.mp4', Buffer.from('stale'))
  const attempt = await s.worker.start('run-1')
  const m = attempt.manifest.manifest
  expect(s.remote.get(`Documents/compat-platform/attempts/${m.attemptId}/inputs/video-1.mp4`)).toEqual(Buffer.from('input'))
  expect(s.remote.get(`Documents/compat-platform/attempts/${m.attemptId}/test-manifest.json`)?.toString()).toBe(attempt.manifest.json)
  expect(s.calls.map(call => call.split(':')[0])).toEqual(['prepare', 'write', 'write', 'read', 'read', 'launch'])
  expect(await s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())).toEqual({ status: 'pending' })
  const value = publishRemote(s, attempt)
  expect(await s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())).toEqual({ status: 'imported' })
  const read = await s.files.read(attempt.manifest, 'video-1')
  if (read.status !== 'complete') throw new Error('Expected imported snapshot')
  expect(Buffer.from(read.input.completionBytes!)).toEqual(value.completionBytes)
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  await s.worker.cleanup('run-1')
  expect(s.calls.slice(-2)).toEqual(['stop', `cleanup:Documents/compat-platform/attempts/${m.attemptId}`])
  expect(s.ledger.readLease('iphone-1')).toBeNull()
  expect(s.remote.get('Documents/old.mp4')).toEqual(Buffer.from('stale'))
  expect(s.calls.some(call => call.includes('Documents/old.mp4'))).toBe(false)
})

it('does not overlap readiness probing with an unsettled device collection', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1')
  let entered!: () => void; let finish!: (value: null) => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  s.transport.read = async () => { entered(); return new Promise(resolve => { finish = resolve }) }
  const collecting = s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())
  await enteredPromise
  try {
    await expect(s.adapter.ready(s.ledger.readRun('run-1')!, signal())).rejects.toThrow('DEMO_DEVICE_BUSY')
  } finally { finish(null); await collecting }
})

it.each(['legacy-protocol', 'wrong-version', 'wrong-bundle', 'ipa'])(
  'refuses %s before probing, claiming or changing the device', async kind => {
    const queued = spec()
    if (kind === 'legacy-protocol') queued.environment.protocol.id = 'morpho-video-stabilizer-ios'
    if (kind === 'wrong-version') queued.environment.protocol.version = '2'
    if (kind === 'wrong-bundle') queued.environment.application.bundleId = 'com.example.unregistered'
    if (kind === 'ipa') { queued.environment.application.preparationMode = 'ipa'; queued.environment.template = null }
    const s = await setup(queued)
    let probes = 0; s.transport.probe = async () => { probes++; throw new Error('must not probe') }
    await expect(s.worker.start('run-1')).rejects.toThrow('DEMO_PROTOCOL_UNSUPPORTED')
    expect(probes).toBe(0); expect(s.calls).toEqual([]); expect(s.ledger.readLease('iphone-1')).toBeNull()
  })

it('refuses a project without a template before the transport probe', async () => {
  const s = await setup()
  const run = structuredClone(s.ledger.readRun('run-1')!)
  run.spec.environment.template = null
  let probes = 0; s.transport.probe = async () => { probes++; throw new Error('must not probe') }
  await expect(s.adapter.ready(run, signal())).rejects.toThrow('DEMO_PROTOCOL_UNSUPPORTED')
  expect(probes).toBe(0); expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('requires transport-observed app and protocol identity instead of assuming the old binary was updated', async () => {
  const s = await setup()
  const probe = s.transport.probe
  s.transport.probe = async (request, sig) => ({ ...await probe(request, sig), protocol: { id: 'morpho-video-stabilizer-ios', version: '1' } })
  await expect(s.worker.start('run-1')).rejects.toThrow('READINESS_NOT_CONFIRMED')
  expect(s.calls).toEqual([]); expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('models developer trust as a wait and resumes only after a fresh transport observation', async () => {
  const s = await setup(); const probe = s.transport.probe
  s.transport.probe = async (request, sig) => ({ ...await probe(request, sig), status: 'not_ready', waitingReason: 'trust' })
  await expect(s.worker.start('run-1')).rejects.toThrow('READINESS_WAITING')
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'waiting', waiting: { reason: 'trust' } })
  expect(s.ledger.readLease('iphone-1')).toBeNull(); expect(s.calls).toEqual([])
  s.setNow('2026-10-10T10:00:02.000Z'); s.transport.probe = probe
  expect((await s.worker.start('run-1')).status).toBe('running')
})

it.each(['wrong-hash', 'wrong-size', 'artifact-error'])(
  'rejects %s without preparing or launching a partially populated attempt', async kind => {
    const s = await setup()
    s.artifacts.read = async () => {
      if (kind === 'artifact-error') throw new Error('ARTIFACT_UNAVAILABLE')
      return Buffer.from(kind === 'wrong-size' ? 'long-input' : 'other')
    }
    await expect(s.worker.start('run-1')).rejects.toThrow(kind === 'artifact-error' ? 'ARTIFACT_UNAVAILABLE' : 'INPUT_IDENTITY_MISMATCH')
    expect(s.calls).toEqual([])
    expect(s.ledger.readLease('iphone-1')).not.toBeNull()
    expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'idle' }])
  })

it('validates every artifact before the first device write and sends no task-supplied host path', async () => {
  const queued = spec(); queued.videos.push({ ...queued.videos[0], taskVideoId: 'video-2', artifactId: 'input-2', sequence: 2 })
  const s = await setup(queued); const identities: unknown[] = []
  s.artifacts.read = async identity => { identities.push(identity); return Buffer.from(identity.artifactId === 'input-1' ? 'input' : 'other') }
  await expect(s.worker.start('run-1')).rejects.toThrow('INPUT_IDENTITY_MISMATCH')
  expect(identities).toEqual([
    { artifactId: 'input-1', sha256: hash('input'), sizeBytes: 5 },
    { artifactId: 'input-2', sha256: hash('input'), sizeBytes: 5 },
  ])
  expect(s.calls).toEqual([])
})

it('copies verified artifact bytes before subsequent provider mutation', async () => {
  const s = await setup(); const shared = Buffer.from('input'); s.artifacts.read = async () => shared
  s.transport.prepareAttempt = async () => { shared.fill(0) }
  const attempt = await s.worker.start('run-1')
  expect(s.remote.get('Documents/compat-platform/' + attempt.manifest.manifest.videos[0].inputPath)).toEqual(Buffer.from('input'))
})

it.each(['inputPath', 'outputPath', 'resultPath'] as const)('rejects a caller override of manifest %s before device I/O', async key => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); s.calls.length = 0
  const altered = structuredClone(attempt.manifest); altered.manifest.videos[0][key] = '../../Documents/old.mp4'
  await expect(s.adapter.start(altered, signal())).rejects.toThrow('MANIFEST_INVALID')
  expect(s.calls).toEqual([])
})

it('refuses collection of a video not frozen in this attempt', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); s.calls.length = 0
  await expect(s.adapter.collectOutputs(attempt.manifest, '../old', signal())).rejects.toThrow('VIDEO_NOT_FOUND')
  expect(s.calls).toEqual([])
})

it('imports SDK failure separately from success across two videos', async () => {
  const queued = spec(); queued.videos.push({ ...queued.videos[0], taskVideoId: 'video-2', sequence: 2 })
  const s = await setup(queued); const attempt = await s.worker.start('run-1')
  for (const [id, failed] of [['video-1', false], ['video-2', true]] as const) {
    publishRemote(s, attempt, id, failed)
    await s.adapter.collectOutputs(attempt.manifest, id, signal())
    expect(await s.worker.collect('run-1', attempt.attemptId, id)).toMatchObject({ decision: 'accepted', outcome: failed ? 'failed' : 'passed' })
  }
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'failed' })
  expect(s.ledger.readResults(attempt.attemptId)).toHaveLength(2)
  await s.worker.cleanup('run-1'); expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('does not repair a forged completion marker while importing device bytes', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); const value = publishRemote(s, attempt)
  const marker = Buffer.from(JSON.stringify({ ...JSON.parse(value.completionBytes.toString()), resultSha256: hash('different-result') }))
  s.remote.set('Documents/compat-platform/' + value.video.resultPath + '.complete', marker)
  await s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toEqual({ decision: 'reject', code: 'RESULT_HASH_MISMATCH' })
  expect(s.ledger.readResults(attempt.attemptId)).toEqual([]); expect(s.ledger.readLease('iphone-1')).not.toBeNull()
})

it('never follows result-reported paths and still applies the ledger result contract', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); const value = publishRemote(s, attempt)
  const result = JSON.parse(value.resultBytes.toString()); result.output.path = '../../outside.mp4'
  const bytes = Buffer.from(JSON.stringify(result))
  s.remote.set('Documents/compat-platform/' + value.video.resultPath, bytes)
  s.remote.set('Documents/compat-platform/' + value.video.resultPath + '.complete', Buffer.from(JSON.stringify({
    ...JSON.parse(value.completionBytes.toString()), resultSha256: hash(bytes),
  })))
  s.calls.length = 0
  await s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())
  expect(s.calls.every(call => !call.includes('outside'))).toBe(true)
  expect(await s.worker.collect('run-1', attempt.attemptId, 'video-1')).toMatchObject({ decision: 'reject' })
  expect(s.ledger.readResults(attempt.attemptId)).toEqual([])
})

it('does not confuse a present marker with missing result bytes', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); const value = publishRemote(s, attempt)
  s.remote.delete('Documents/compat-platform/' + value.video.resultPath)
  await expect(s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())).rejects.toThrow('RESULT_SNAPSHOT_INCOMPLETE')
  expect(await s.files.read(attempt.manifest, 'video-1')).toEqual({ status: 'pending' })
})

it('rejects a changing completion snapshot before local publication', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); publishRemote(s, attempt)
  const read = s.transport.read; let markerReads = 0
  s.transport.read = async (scope, path, max, sig) => {
    const bytes = await read(scope, path, max, sig)
    if (path.endsWith('.complete') && ++markerReads === 2) return Buffer.from('{}')
    return bytes
  }
  await expect(s.adapter.collectOutputs(attempt.manifest, 'video-1', signal())).rejects.toThrow('RESULT_SNAPSHOT_CHANGED')
  expect(await s.files.read(attempt.manifest, 'video-1')).toEqual({ status: 'pending' })
})

it.each(['marker', 'result', 'output'])('rejects oversized %s snapshots even when a faulty transport ignores its byte limit', async kind => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); publishRemote(s, attempt)
  const adapter = new IosDemoProtocolAdapter({ ledger: s.ledger, files: s.files, transport: s.transport, artifacts: s.artifacts,
    runnerNodeId: 'node-1', now: () => initial, maxOutputBytes: 4 })
  const read = s.transport.read
  s.transport.read = async (scope, path, max, sig) => {
    if ((kind === 'marker' && path.endsWith('.complete')) || (kind === 'result' && path.endsWith('.json'))) return Buffer.alloc(max + 1)
    return read(scope, path, max, sig)
  }
  await expect(adapter.collectOutputs(attempt.manifest, 'video-1', signal())).rejects.toThrow('FILE_TOO_LARGE')
  expect(await s.files.read(attempt.manifest, 'video-1')).toEqual({ status: 'pending' })
})

it('keeps the reservation when stop cannot prove idle and never cleans a still-active attempt', async () => {
  const s = await setup(); await s.worker.start('run-1'); s.calls.length = 0
  s.transport.stop = async () => ({ noActiveOperations: false })
  expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'reserved', code: 'DEMO_IDLE_UNPROVEN' }])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull(); expect(s.calls).toEqual([])
})

it('retains the reservation after cleanup failure, then retries a trusted scoped stop', async () => {
  const s = await setup(); await s.worker.start('run-1'); const cleanup = s.transport.cleanupAttempt
  s.transport.cleanupAttempt = async () => { throw new Error('CLEANUP_UNCONFIRMED') }
  expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'reserved', code: 'CLEANUP_UNCONFIRMED' }])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  s.transport.cleanupAttempt = cleanup; await s.worker.cleanup('run-1')
  expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('checks owner identity before any action from a resumed foreign runner', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); s.calls.length = 0
  const other = new IosDemoProtocolAdapter({ ledger: s.ledger, files: s.files, transport: s.transport, artifacts: s.artifacts,
    runnerNodeId: 'node-2', now: () => initial })
  await expect(other.start(attempt.manifest, signal())).rejects.toThrow('RUNNER_OWNER_MISMATCH')
  await expect(other.collectOutputs(attempt.manifest, 'video-1', signal())).rejects.toThrow('RUNNER_OWNER_MISMATCH')
  await expect(other.stop(attempt.manifest, signal())).rejects.toThrow('RUNNER_OWNER_MISMATCH')
  expect(s.calls).toEqual([])
})

it('rechecks lease expiry after an input provider returns, before the first remote action', async () => {
  const s = await setup(); s.artifacts.read = async () => { s.setNow('2026-10-10T10:01:00.000Z'); return Buffer.from('input') }
  await expect(s.worker.start('run-1')).rejects.toThrow('LEASE_EXPIRED')
  expect(s.calls).toEqual([]); expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'idle' }])
})

it('checks cancellation after a remote write completes, before any manifest or launch action', async () => {
  const s = await setup(); const write = s.transport.write
  s.transport.write = async (scope, path, bytes, sig) => { await write(scope, path, bytes, sig); s.ledger.cancelTask('task-1') }
  await expect(s.worker.start('run-1')).rejects.toThrow('ATTEMPT_NOT_RUNNING')
  expect(s.calls.map(call => call.split(':')[0])).toEqual(['prepare', 'write'])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull(); await s.worker.cleanup('run-1')
})

it('quarantines cancellation during an uncooperative collection until that operation actually settles', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); const value = publishRemote(s, attempt)
  let entered!: () => void; let finish!: (bytes: Uint8Array) => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  s.transport.read = async () => { entered(); return new Promise(resolve => { finish = resolve }) }
  const controller = new AbortController()
  const collecting = s.adapter.collectOutputs(attempt.manifest, 'video-1', controller.signal).catch(error => error)
  await enteredPromise; controller.abort()
  expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'reserved', code: 'DEMO_DEVICE_BUSY' }])
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  finish(value.completionBytes)
  expect((await collecting).message).toBe('DEMO_OPERATION_ABORTED')
  expect(await s.files.read(attempt.manifest, 'video-1')).toEqual({ status: 'pending' })
  await s.worker.cleanup('run-1'); expect(s.ledger.readLease('iphone-1')).toBeNull()
})

it('holds the readiness lock after abort until an uncooperative probe actually settles', async () => {
  const s = await setup(); const probe = s.transport.probe
  const ready = await probe({ deviceId: 'iphone-1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO' }, signal())
  let entered!: () => void; let finish!: (value: typeof ready) => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  s.transport.probe = async () => { entered(); return new Promise(resolve => { finish = resolve }) }
  const controller = new AbortController()
  const checking = s.adapter.ready(s.ledger.readRun('run-1')!, controller.signal).catch(error => error)
  await enteredPromise; controller.abort()
  try {
    await expect(s.adapter.ready(s.ledger.readRun('run-1')!, signal())).rejects.toThrow('DEMO_DEVICE_BUSY')
  } finally { finish(ready) }
  expect((await checking).message).toBe('DEMO_OPERATION_ABORTED')
  s.transport.probe = probe
  expect((await s.worker.start('run-1')).status).toBe('running')
})

it('rejects the aggregate input budget before reading any artifact or mutating the device', async () => {
  const queued = spec(); queued.videos.push({ ...queued.videos[0], taskVideoId: 'video-2', sequence: 2 })
  const s = await setup(queued); let reads = 0
  s.artifacts.read = async () => { reads++; return Buffer.from('input') }
  const adapter = new IosDemoProtocolAdapter({ ledger: s.ledger, files: s.files, transport: s.transport,
    artifacts: s.artifacts, runnerNodeId: 'node-1', now: () => initial, maxInputBytes: 5 })
  const worker = new IosProtocolWorker({ ledger: s.ledger, files: s.files, adapter, runnerNodeId: 'node-1',
    leaseDurationMs: 60_000, operationTimeoutMs: 1_000 })
  await expect(worker.start('run-1')).rejects.toThrow('INPUT_TOO_LARGE')
  expect(reads).toBe(0); expect(s.calls).toEqual([]); expect(s.ledger.readLease('iphone-1')).not.toBeNull()
  expect(await worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'idle' }])
})

it('does not write or launch after exclusive attempt preparation fails', async () => {
  const s = await setup()
  s.transport.prepareAttempt = async (_scope, root) => { s.calls.push(`prepare:${root}`); throw new Error('ATTEMPT_ROOT_CONFLICT') }
  await expect(s.worker.start('run-1')).rejects.toThrow('ATTEMPT_ROOT_CONFLICT')
  expect(s.calls).toHaveLength(1); expect(s.calls[0]).toMatch(/^prepare:Documents\/compat-platform\/attempts\//)
  expect(s.remote.size).toBe(0); expect(s.ledger.readLease('iphone-1')).not.toBeNull()
})

it.each(['input', 'manifest'] as const)('reads back %s with its exact frozen byte limit before launch', async kind => {
  const s = await setup(); const read = s.transport.read; const reads: { path: string; limit: number }[] = []
  s.transport.read = async (scope, path, limit, sig) => { reads.push({ path, limit }); return read(scope, path, limit, sig) }
  const attempt = await s.worker.start('run-1')
  const expected = kind === 'input' ? { path: 'Documents/compat-platform/' + attempt.manifest.manifest.videos[0].inputPath, limit: 5 }
    : { path: `Documents/compat-platform/attempts/${attempt.attemptId}/test-manifest.json`, limit: Buffer.byteLength(attempt.manifest.json) }
  expect(reads).toContainEqual(expected)
  expect(s.calls.at(-1)).toBe(`launch:Documents/compat-platform/attempts/${attempt.attemptId}/test-manifest.json`)
})

it.each((['input', 'manifest'] as const).flatMap(kind =>
  ['missing', 'same-size-corruption', 'short', 'oversize', 'invalid-bytes', 'read-error'].map(failure => ({ kind, failure }))))(
  'never launches after $kind readback fails: $failure', async ({ kind, failure }) => {
    const s = await setup(); const read = s.transport.read
    s.transport.read = async (scope, path, limit, sig) => {
      const bytes = await read(scope, path, limit, sig)
      if ((kind === 'input') !== path.includes('/inputs/')) return bytes
      if (failure === 'missing') return null
      if (failure === 'read-error') throw new Error('REMOTE_READ_FAILED')
      if (failure === 'invalid-bytes') return {} as Uint8Array
      if (failure === 'short') return Buffer.from(bytes!).subarray(1)
      if (failure === 'oversize') return Buffer.concat([Buffer.from(bytes!), Buffer.from('x')])
      const changed = Buffer.from(bytes!); changed[0] ^= 1; return changed
    }
    const code = failure === 'read-error' ? 'REMOTE_READ_FAILED'
      : `${kind.toUpperCase()}_TRANSFER_${failure === 'missing' ? 'MISSING' : 'IDENTITY_MISMATCH'}`
    await expect(s.worker.start('run-1')).rejects.toThrow(code)
    expect(s.calls.some(call => call.startsWith('launch:'))).toBe(false)
    expect(s.ledger.readResults(s.ledger.readRun('run-1')!.currentAttemptId!)).toEqual([])
    expect(s.ledger.readLease('iphone-1')).not.toBeNull()
    expect(await s.worker.cancelTask('task-1')).toEqual([{ runId: 'run-1', status: 'idle' }])
  })

it('detects a later write corrupting an earlier video because all readbacks follow all writes', async () => {
  const queued = spec(); queued.videos.push({ ...queued.videos[0], taskVideoId: 'video-2', sequence: 2 })
  const s = await setup(queued); const write = s.transport.write
  s.transport.write = async (scope, path, bytes, sig) => {
    await write(scope, path, bytes, sig)
    if (path.endsWith('test-manifest.json')) {
      const first = [...s.remote.keys()].find(key => key.endsWith('/inputs/video-1.mp4'))!
      s.remote.set(first, Buffer.from('other'))
    }
  }
  await expect(s.worker.start('run-1')).rejects.toThrow('INPUT_TRANSFER_IDENTITY_MISMATCH')
  expect(s.calls.map(call => call.split(':')[0])).toEqual(['prepare', 'write', 'write', 'write', 'read'])
})

it.each(['lease-expired', 'cancelled'])('rechecks %s after readback and refuses launch', async kind => {
  const s = await setup(); const read = s.transport.read
  s.transport.read = async (scope, path, limit, sig) => {
    const bytes = await read(scope, path, limit, sig)
    if (path.endsWith('test-manifest.json')) {
      if (kind === 'cancelled') s.ledger.cancelTask('task-1')
      else s.setNow('2026-10-10T10:01:00.000Z')
    }
    return bytes
  }
  await expect(s.worker.start('run-1')).rejects.toThrow(kind === 'cancelled' ? 'ATTEMPT_NOT_RUNNING' : 'LEASE_EXPIRED')
  expect(s.calls.some(call => call.startsWith('launch:'))).toBe(false)
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
})

it('does not launch when a readback returns after its signal was aborted', async () => {
  const s = await setup(); const attempt = await s.worker.start('run-1'); s.calls.length = 0
  const controller = new AbortController(); const read = s.transport.read
  s.transport.read = async (scope, path, limit, sig) => {
    const bytes = await read(scope, path, limit, sig); controller.abort(); return bytes
  }
  await expect(s.adapter.start(attempt.manifest, controller.signal)).rejects.toThrow('DEMO_OPERATION_ABORTED')
  expect(s.calls.some(call => call.startsWith('launch:'))).toBe(false)
})
