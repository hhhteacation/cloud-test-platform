import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { IosXcodeEnvironmentSnapshots } from './xcode-environment-snapshots.js'
import { IosXcodeEnvironmentRegistry, type IosXcodeHostEnvironmentSnapshot } from './xcode-environment-registry.js'
import { videoStabilizerExecutionEnvironmentPolicy } from './templates/video-stabilizer-execution-policy.js'
import { describeXcodeTemplate } from './xcode-catalog.js'
import type { IosXcodePreflight } from './xcode-contract.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const now = '2026-10-13T08:00:00.000Z'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ios-host-snapshot-')); directories.push(directory)
  const udid = '00008150-000404A80E62401C'
  const claim: IosExecutionLeaseClaim = {
    leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'iphone',
    bundleId: 'com.example.demo', targetKey: hash(udid), ownerId: 'runner-1', fencingToken: 1,
    specificationSha256: 'a'.repeat(64), productSha256: 'b'.repeat(64), leaseDeadlineAt: '2026-10-13T08:05:00.000Z',
  }
  const { leaseDeadlineAt: _deadline, ...binding } = claim
  const snapshot: IosXcodeHostEnvironmentSnapshot = {
    binding, application: { artifactId: 'app-1', bundleId: claim.bundleId, sha256: claim.productSha256,
      version: '1.0', preparationMode: 'xcode_project' }, actualConnection: 'wired',
  }
  const observation = { udid, deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A', observedAt: now }
  const root = path.join(directory, 'snapshots')
  const store = new IosXcodeEnvironmentSnapshots(root, { now: () => now })
  const file = path.join(root, `lease-${hash(claim.leaseId)}`, 'snapshot.json')
  return { directory, root, store, claim, snapshot, observation, file }
}

describe('host-owned durable Xcode environment snapshots', () => {
  it('persists one immutable same-lease snapshot and explicitly hydrates after restart', () => {
    const f = fixture()
    expect(f.store.snapshotFor(f.claim)).toBeUndefined()
    f.store.capture(f.claim, f.snapshot, f.observation)
    expect(f.store.snapshotFor(f.claim)).toEqual(f.snapshot)
    const restarted = new IosXcodeEnvironmentSnapshots(f.root, { now: () => '2026-10-14T08:00:00.000Z' })
    expect(restarted.snapshotFor(f.claim)).toBeUndefined()
    restarted.hydrate(f.claim)
    // Durable historical identity is usable for finalization, NOT fresh readiness.
    expect(restarted.snapshotFor(f.claim)).toEqual(f.snapshot)
  })

  it('isolates callers from both captured and returned mutable values, and permits deadline renewal', () => {
    const f = fixture(); const expected = structuredClone(f.snapshot)
    f.store.capture(f.claim, f.snapshot, f.observation)
    f.snapshot.application.version = 'changed'
    const returned = f.store.snapshotFor(f.claim)!
    returned.binding.ownerId = 'changed'
    expect(f.store.snapshotFor({ ...f.claim, leaseDeadlineAt: '2026-10-13T08:06:00.000Z' })).toEqual(expected)
  })

  it.each(['leaseId', 'requestId', 'taskId', 'runId', 'deviceId', 'bundleId', 'targetKey', 'ownerId',
    'fencingToken', 'specificationSha256', 'productSha256'] as const)('rejects a different %s', key => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    const replacement = key === 'fencingToken' ? 2 : key === 'bundleId' ? 'com.example.other'
      : ['targetKey', 'specificationSha256', 'productSha256'].includes(key) ? 'c'.repeat(64) : 'different'
    const changed = { ...f.claim, [key]: replacement }
    // Different lease lookup may be missing; it must NEVER resolve the old snapshot.
    if (key === 'leaseId') expect(f.store.snapshotFor(changed)).toBeUndefined()
    else expect(() => f.store.snapshotFor(changed)).toThrow()
    expect(() => f.store.hydrate(changed)).toThrow()
    // Failed hydration evicts rather than retaining a stale memory authority.
    if (key !== 'leaseId') expect(f.store.snapshotFor(f.claim)).toBeUndefined()
  })

  it.each(['2026-10-13T07:59:54.999Z', '2026-10-13T08:00:00.001Z', 'invalid'])('rejects stale/future/malformed capture time %s', observedAt => {
    const f = fixture()
    expect(() => f.store.capture(f.claim, f.snapshot, { ...f.observation, observedAt })).toThrow('IOS_XCODE_SNAPSHOT_OBSERVATION_INVALID')
    expect(existsSync(f.file)).toBe(false)
  })

  it('requires exact device, App, and lease identity without guessing a connection', () => {
    const f = fixture()
    expect(() => f.store.capture(f.claim, f.snapshot, { ...f.observation, udid: '00008150-000404A80E62401D' })).toThrow()
    expect(() => f.store.capture(f.claim, { ...f.snapshot, binding: { ...f.snapshot.binding, ownerId: 'other' } }, f.observation)).toThrow()
    expect(() => f.store.capture(f.claim, { ...f.snapshot, application: { ...f.snapshot.application, sha256: 'c'.repeat(64) } }, f.observation)).toThrow()
    expect(existsSync(f.file)).toBe(false)
  })

  it('repeated capture is idempotent but never overwrites different application or connection data', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    const before = readFileSync(f.file)
    f.store.capture(f.claim, f.snapshot, f.observation)
    expect(readFileSync(f.file)).toEqual(before)
    expect(() => f.store.capture(f.claim, { ...f.snapshot, actualConnection: 'network' }, f.observation)).toThrow('IOS_XCODE_SNAPSHOT_CONFLICT')
    expect(readFileSync(f.file)).toEqual(before)
  })

  it('rejects corrupt files after restart instead of using defaults', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    rmSync(f.file); writeFileSync(f.file, '{"schemaVersion":1}', { mode: 0o600 })
    const restarted = new IosXcodeEnvironmentSnapshots(f.root, { now: () => now })
    expect(() => restarted.hydrate(f.claim)).toThrow('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    expect(restarted.snapshotFor(f.claim)).toBeUndefined()
  })

  it('does not follow symlinked snapshot files or lease directories', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    const outside = path.join(f.directory, 'outside.json'); writeFileSync(outside, readFileSync(f.file))
    rmSync(f.file); symlinkSync(outside, f.file)
    const restarted = new IosXcodeEnvironmentSnapshots(f.root, { now: () => now })
    expect(() => restarted.hydrate(f.claim)).toThrow()
    rmSync(path.dirname(f.file), { recursive: true }); symlinkSync(f.directory, path.dirname(f.file))
    expect(() => restarted.hydrate(f.claim)).toThrow()
  })
})


describe('durable snapshot safety and registry composition', () => {
  it('uses a memory-only registry callback after explicit hydration, without inventing physical readiness', () => {
    const f = fixture(), policy = videoStabilizerExecutionEnvironmentPolicy
    const registered = describeXcodeTemplate(policy.template)
    const spec: IosXcodePreflight['specification'] = {
      schemaVersion: 1, preparationMode: 'xcode_project',
      template: { id: registered.id, version: registered.version, snapshotSha256: registered.snapshotSha256 },
      build: { scheme: registered.scheme, configuration: registered.configuration, bundleId: registered.bundleId },
      sdk: registered.sdk, resources: registered.resources, protocolId: registered.protocolId, deviceId: f.claim.deviceId,
      videos: [{ artifactId: 'video-1', sha256: 'a'.repeat(64), sizeBytes: 4 }],
    }
    const claim = { ...f.claim, bundleId: registered.bundleId, specificationSha256: hash(JSON.stringify(spec)) }
    const { leaseDeadlineAt: _deadline, ...binding } = claim
    const snapshot: IosXcodeHostEnvironmentSnapshot = { ...f.snapshot, binding,
      application: { ...f.snapshot.application, bundleId: registered.bundleId } }
    f.store.capture(claim, snapshot, f.observation)
    const restarted = new IosXcodeEnvironmentSnapshots(f.root, { now: () => '2026-10-14T08:00:00.000Z' })
    const registry = new IosXcodeEnvironmentRegistry([policy], restarted.snapshotFor)
    expect(() => registry.environmentFor(spec, 'app-1', claim)).toThrow('IOS_XCODE_HOST_ENVIRONMENT_MISSING')
    restarted.hydrate(claim)
    // Removing storage after hydration demonstrates the SQL callback performs no
    // disk read, not that physical execution can resume without a new gate.
    rmSync(f.root, { recursive: true })
    expect(registry.environmentFor(spec, 'app-1', claim)).toMatchObject({
      actualConnection: 'wired', application: snapshot.application,
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' },
    })
  })

  it('rejects checksum changes, oversized files and hardlinks on explicit hydration', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    const original = readFileSync(f.file)
    const envelope = JSON.parse(original.toString())
    envelope.record.snapshot.application.version = '2.0'
    rmSync(f.file); writeFileSync(f.file, JSON.stringify(envelope), { mode: 0o600 })
    expect(() => f.store.hydrate(f.claim)).toThrow('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    rmSync(f.file); writeFileSync(f.file, Buffer.alloc(64 * 1024 + 1), { mode: 0o600 })
    expect(() => f.store.hydrate(f.claim)).toThrow('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    rmSync(f.file); writeFileSync(f.file, original, { mode: 0o600 })
    linkSync(f.file, path.join(f.directory, 'hardlink.json'))
    expect(() => f.store.hydrate(f.claim)).toThrow('IOS_XCODE_SNAPSHOT_FILE_INVALID')
  })

  it('rejects replaced roots and invalid connection/extra authority fields', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    expect(() => f.store.capture(f.claim, { ...f.snapshot, actualConnection: 'unknown' } as unknown as IosXcodeHostEnvironmentSnapshot, f.observation)).toThrow('IOS_XCODE_SNAPSHOT_CONNECTION_INVALID')
    expect(() => f.store.capture(f.claim, { ...f.snapshot, ready: true } as unknown as IosXcodeHostEnvironmentSnapshot, f.observation)).toThrow('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    renameSync(f.root, `${f.root}-old`)
    symlinkSync(`${f.root}-old`, f.root)
    expect(() => f.store.hydrate(f.claim)).toThrow('IOS_XCODE_SNAPSHOT_ROOT_CHANGED')
  })

  it('preserves the first durable observation on a later fresh idempotent capture', () => {
    const f = fixture(); f.store.capture(f.claim, f.snapshot, f.observation)
    const before = readFileSync(f.file)
    const later = new IosXcodeEnvironmentSnapshots(f.root, { now: () => '2026-10-13T08:00:03.000Z' })
    later.capture(f.claim, f.snapshot, { ...f.observation, observedAt: '2026-10-13T08:00:03.000Z' })
    expect(readFileSync(f.file)).toEqual(before)
    expect(later.snapshotFor(f.claim)).toEqual(f.snapshot)
  })
})


describe('cross-process immutable snapshot publication', () => {
  it('allows only one of two competing App snapshots and never overwrites the winner', async () => {
    const f = fixture()
    const moduleUrl = new URL('./xcode-environment-snapshots.ts', import.meta.url).href
    const run = promisify(execFile)
    const child = (version: string) => {
      const payload = JSON.stringify({ root: f.root, claim: f.claim,
        snapshot: { ...f.snapshot, application: { ...f.snapshot.application, version } }, observation: f.observation })
      const script = `import { IosXcodeEnvironmentSnapshots } from ${JSON.stringify(moduleUrl)};
        const p = ${payload};
        const store = new IosXcodeEnvironmentSnapshots(p.root, { now: () => ${JSON.stringify(now)} });
        try { store.capture(p.claim, p.snapshot, p.observation); console.log('published'); }
        catch (error) { console.log('rejected:' + error.message); }`
      return run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 10_000 })
    }
    const outputs = await Promise.all([child('1.0'), child('2.0')])
    expect(outputs.filter(output => output.stdout.trim() === 'published')).toHaveLength(1)
    expect(outputs.filter(output => output.stdout.startsWith('rejected:IOS_XCODE_SNAPSHOT_'))).toHaveLength(1)
    f.store.hydrate(f.claim)
    const winner = f.store.snapshotFor(f.claim)!.application.version
    expect(['1.0', '2.0']).toContain(winner)
    const before = readFileSync(f.file)
    expect(() => f.store.capture(f.claim, { ...f.snapshot,
      application: { ...f.snapshot.application, version: winner === '1.0' ? '2.0' : '1.0' } }, f.observation)).toThrow('IOS_XCODE_SNAPSHOT_CONFLICT')
    expect(readFileSync(f.file)).toEqual(before)
  }, 15_000)
})
