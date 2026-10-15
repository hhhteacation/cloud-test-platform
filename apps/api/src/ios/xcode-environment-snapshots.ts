import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosXcodeHostEnvironmentSnapshot } from './xcode-environment-registry.js'

export interface IosXcodeHostObservation {
  udid: string
  deviceIdentifier: string
  observedAt: string
}
interface SnapshotRecord {
  schemaVersion: 1
  snapshot: IosXcodeHostEnvironmentSnapshot
  observation: IosXcodeHostObservation
}
const maxBytes = 64 * 1024
const bindingKeys = ['leaseId', 'requestId', 'taskId', 'runId', 'deviceId', 'bundleId', 'targetKey',
  'ownerId', 'fencingToken', 'specificationSha256', 'productSha256'] as const
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
const iso = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false
  const date = Date.parse(value)
  return Number.isFinite(date) && new Date(date).toISOString() === value
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function object(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
  }
}
function binding(claim: IosExecutionLeaseClaim): IosXcodeHostEnvironmentSnapshot['binding'] {
  return Object.fromEntries(bindingKeys.map(key => [key, claim[key]])) as IosXcodeHostEnvironmentSnapshot['binding']
}
function validateClaim(claim: IosExecutionLeaseClaim) {
  if (!['leaseId', 'requestId', 'taskId', 'runId', 'deviceId', 'ownerId'].every(key => id(claim[key as keyof IosExecutionLeaseClaim]))
    || typeof claim.bundleId !== 'string' || claim.bundleId.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(claim.bundleId)
    || !sha(claim.targetKey) || !sha(claim.specificationSha256) || !sha(claim.productSha256)
    || !Number.isSafeInteger(claim.fencingToken) || claim.fencingToken < 1 || !iso(claim.leaseDeadlineAt)) {
    throw new Error('IOS_XCODE_SNAPSHOT_CLAIM_INVALID')
  }
}
function validateRecord(value: unknown, claim: IosExecutionLeaseClaim): asserts value is SnapshotRecord {
  object(value, ['schemaVersion', 'snapshot', 'observation'])
  if (value.schemaVersion !== 1) throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
  object(value.snapshot, ['binding', 'application', 'actualConnection'])
  object(value.snapshot.binding, bindingKeys)
  if (!isDeepStrictEqual(value.snapshot.binding, binding(claim))) throw new Error('IOS_XCODE_SNAPSHOT_BINDING_MISMATCH')
  const app = value.snapshot.application
  object(app, ['artifactId', 'bundleId', 'sha256', 'version', 'preparationMode'])
  if (!id(app.artifactId) || app.bundleId !== claim.bundleId || app.sha256 !== claim.productSha256 || app.preparationMode !== 'xcode_project'
    || typeof app.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(app.version)) throw new Error('IOS_XCODE_SNAPSHOT_APPLICATION_MISMATCH')
  if (value.snapshot.actualConnection !== 'wired' && value.snapshot.actualConnection !== 'network') throw new Error('IOS_XCODE_SNAPSHOT_CONNECTION_INVALID')
  const observed = value.observation
  object(observed, ['udid', 'deviceIdentifier', 'observedAt'])
  if (typeof observed.udid !== 'string' || !/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(observed.udid)
    || hash(observed.udid.toUpperCase()) !== claim.targetKey
    || typeof observed.deviceIdentifier !== 'string' || !/^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/.test(observed.deviceIdentifier)) {
    throw new Error('IOS_XCODE_SNAPSHOT_DEVICE_MISMATCH')
  }
  if (!iso(observed.observedAt)) throw new Error('IOS_XCODE_SNAPSHOT_OBSERVATION_INVALID')
}

/** Host-owned identity storage, not a readiness/signing authority or hostile
 * local-user sandbox. Only the trusted Host may capture, after real signature
 * and connection checks. Shape/freshness validation does NOT establish those
 * facts. No routes are registered and no default observations are manufactured.
 *
 * Explicit hydrate does disk I/O before SQL result transactions; snapshotFor is
 * memory-only. Historical identity survives finalization/restart, but must never
 * be reused as a fresh readiness/idle proof or as permission to resume a phone.
 */
export class IosXcodeEnvironmentSnapshots {
  private readonly root: string
  private readonly rootIdentity: { dev: bigint; ino: bigint }
  private readonly memory = new Map<string, SnapshotRecord>()
  private readonly now: () => string

  constructor(root: string, options: { now?: () => string } = {}) {
    if (!path.isAbsolute(root) || path.resolve(root) !== root) throw new Error('IOS_XCODE_SNAPSHOT_ROOT_INVALID')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (!lstatSync(root).isDirectory()) throw new Error('IOS_XCODE_SNAPSHOT_ROOT_INVALID')
    this.root = realpathSync(root)
    this.rootIdentity = lstatSync(this.root, { bigint: true })
    this.assertRoot()
    this.now = options.now ?? (() => new Date().toISOString())
  }
  private assertRoot() {
    const current = lstatSync(this.root, { bigint: true })
    if (!current.isDirectory() || current.dev !== this.rootIdentity.dev || current.ino !== this.rootIdentity.ino
      || (current.mode & 0o077n) !== 0n || (process.getuid && current.uid !== BigInt(process.getuid()))) {
      throw new Error('IOS_XCODE_SNAPSHOT_ROOT_CHANGED')
    }
  }
  private file(claim: IosExecutionLeaseClaim) { return path.join(this.root, `lease-${hash(claim.leaseId)}`, 'snapshot.json') }
  private assertDirectory(directory: string) {
    this.assertRoot()
    const stat = lstatSync(directory)
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('IOS_XCODE_SNAPSHOT_DIRECTORY_INVALID')
  }
  private syncDirectory(directory: string) {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  private read(claim: IosExecutionLeaseClaim): SnapshotRecord {
    const file = this.file(claim)
    this.assertDirectory(path.dirname(file))
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = fstatSync(fd, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maxBytes)
        || (before.mode & 0o077n) !== 0n) throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
      // Bounded fixed allocation: a concurrent file growth cannot cause an
      // unbounded readFile allocation. Re-stat rejects truncation/growth/rewrite.
      const bytes = Buffer.alloc(Number(before.size) + 1)
      let total = 0
      while (total < bytes.length) {
        const n = readSync(fd, bytes, total, bytes.length - total, null)
        if (!n) break
        total += n
      }
      const after = fstatSync(fd, { bigint: true })
      if (total !== Number(before.size) || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.nlink !== after.nlink) throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
      const envelope: unknown = JSON.parse(bytes.subarray(0, total).toString('utf8'))
      object(envelope, ['record', 'sha256'])
      if (!sha(envelope.sha256) || hash(JSON.stringify(envelope.record)) !== envelope.sha256) throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
      validateRecord(envelope.record, claim)
      this.assertDirectory(path.dirname(file))
      return structuredClone(envelope.record)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('IOS_XCODE_SNAPSHOT_')) throw error
      throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    } finally { closeSync(fd) }
  }
  private acceptExisting(claim: IosExecutionLeaseClaim, record: SnapshotRecord) {
    const existing = this.read(claim)
    // A repeated fresh observation may have a later timestamp. Preserve the
    // ORIGINAL record, never silently switch App/connection/device identity.
    if (!isDeepStrictEqual(existing.snapshot, record.snapshot) || existing.observation.udid !== record.observation.udid
      || existing.observation.deviceIdentifier !== record.observation.deviceIdentifier) throw new Error('IOS_XCODE_SNAPSHOT_CONFLICT')
    this.syncDirectory(path.dirname(this.file(claim))); this.syncDirectory(this.root)
    this.memory.set(claim.leaseId, existing)
  }
  capture(claim: IosExecutionLeaseClaim, snapshot: IosXcodeHostEnvironmentSnapshot, observation: IosXcodeHostObservation): void {
    const c = structuredClone(claim)
    validateClaim(c)
    const record: SnapshotRecord = { schemaVersion: 1, snapshot: structuredClone(snapshot), observation: structuredClone(observation) }
    validateRecord(record, c)
    const now = this.now(), age = Date.parse(now) - Date.parse(record.observation.observedAt)
    if (!iso(now) || age < 0 || age > 5_000) throw new Error('IOS_XCODE_SNAPSHOT_OBSERVATION_INVALID')
    const bytes = Buffer.from(JSON.stringify({ record, sha256: hash(JSON.stringify(record)) }))
    if (bytes.length > maxBytes) throw new Error('IOS_XCODE_SNAPSHOT_FILE_INVALID')
    this.assertRoot()
    const file = this.file(c), directory = path.dirname(file)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    this.assertDirectory(directory)
    const temporary = path.join(directory, `.snapshot-${randomUUID()}.tmp`)
    try {
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try { writeFileSync(fd, bytes); fchmodSync(fd, 0o400); fsyncSync(fd) } finally { closeSync(fd) }
      this.assertDirectory(directory)
      // Atomic no-replace publication: rename would allow two processes to
      // overwrite one immutable lease snapshot after an exists-check race.
      try { linkSync(temporary, file) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        this.acceptExisting(c, record)
        return
      }
      unlinkSync(temporary)
      this.syncDirectory(directory); this.syncDirectory(this.root)
      this.memory.set(c.leaseId, this.read(c))
    } finally {
      try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
  hydrate(claim: IosExecutionLeaseClaim): void {
    validateClaim(claim)
    this.memory.delete(claim.leaseId)
    this.memory.set(claim.leaseId, this.read(claim))
  }
  /** Safe for synchronous SQL environmentFor callbacks: NO disk/device I/O. */
  readonly snapshotFor = (claim: IosExecutionLeaseClaim): IosXcodeHostEnvironmentSnapshot | undefined => {
    validateClaim(claim)
    const record = this.memory.get(claim.leaseId)
    if (!record) return undefined
    if (!isDeepStrictEqual(record.snapshot.binding, binding(claim))) throw new Error('IOS_XCODE_SNAPSHOT_BINDING_MISMATCH')
    return structuredClone(record.snapshot)
  }
}
