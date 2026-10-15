import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface IosDeviceFenceIdentity {
  readonly targetKey: string
  readonly leaseId: string
  readonly fencingToken: number
  readonly ownerId: string
}

const safeKey = /^[a-f0-9]{64}$/i

/**
 * Server-owned physical-device fence.
 *
 * The directory is acquired with atomic mkdir, so two independent Node
 * processes cannot enter the same iPhone at the same time. A fence is never
 * reclaimed because its owner process disappeared: recovery must explicitly
 * prove physical idle and remove the lock. The fence is intentionally held
 * across install, AFC transfer, launch, stop, cleanup and idle proof.
 * Standalone Documents imports use the same identity and directory protocol;
 * they do not need to fabricate a full SDK execution claim.
 */
export class IosDeviceFence {
  private readonly held = new Map<string, { identity: IosDeviceFenceIdentity; queue: Promise<void>; releasing: boolean; releaseInProgress: boolean }>()
  private readonly root: string

  constructor(root: string, private readonly now: () => string = () => new Date().toISOString()) {
    if (!path.isAbsolute(root) || path.resolve(root) !== root) throw new Error('IOS_DEVICE_FENCE_ROOT_INVALID')
    this.root = root
  }

  private lockPath(targetKey: string) {
    if (!safeKey.test(targetKey)) throw new Error('IOS_DEVICE_FENCE_TARGET_INVALID')
    return path.join(this.root, `device-${targetKey.toLowerCase()}.lock`)
  }

  private identity(claim: IosDeviceFenceIdentity): IosDeviceFenceIdentity {
    if (!safeKey.test(claim.targetKey) || claim.targetKey !== claim.targetKey.toLowerCase()
      || typeof claim.leaseId !== 'string' || !claim.leaseId || claim.leaseId.length > 128
      || typeof claim.ownerId !== 'string' || !claim.ownerId || claim.ownerId.length > 128
      || !Number.isSafeInteger(claim.fencingToken) || claim.fencingToken < 1) {
      throw new Error('IOS_DEVICE_FENCE_IDENTITY_INVALID')
    }
    return { targetKey: claim.targetKey, leaseId: claim.leaseId, fencingToken: claim.fencingToken, ownerId: claim.ownerId }
  }

  private same(a: IosDeviceFenceIdentity, b: IosDeviceFenceIdentity) {
    return a.targetKey === b.targetKey && a.leaseId === b.leaseId
      && a.fencingToken === b.fencingToken && a.ownerId === b.ownerId
  }

  private async ensureRoot() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const stat = await lstat(this.root)
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('IOS_DEVICE_FENCE_ROOT_UNSAFE')
    }
  }

  private async readIdentity(targetKey: string): Promise<IosDeviceFenceIdentity> {
    const file = path.join(this.lockPath(targetKey), 'owner.json')
    let value: unknown
    try { value = JSON.parse(await readFile(file, 'utf8')) } catch { throw new Error('IOS_DEVICE_FENCE_LOST') }
    if (!value || typeof value !== 'object') throw new Error('IOS_DEVICE_FENCE_LOST')
    const row = value as Record<string, unknown>
    const token = row.fencingToken
    if (typeof row.targetKey !== 'string' || typeof row.leaseId !== 'string' || typeof row.ownerId !== 'string'
      || typeof token !== 'number' || !Number.isSafeInteger(token) || token < 1) throw new Error('IOS_DEVICE_FENCE_LOST')
    return { targetKey: row.targetKey, leaseId: row.leaseId, ownerId: row.ownerId, fencingToken: token }
  }

  private async assertOwned(identity: IosDeviceFenceIdentity) {
    const observed = await this.readIdentity(identity.targetKey)
    if (!this.same(observed, identity)) throw new Error('IOS_DEVICE_FENCE_MISMATCH')
  }

  /** Synchronous guard used before an operation starts; async ownership is
   * checked again inside runExclusive immediately before the callback. */
  assertHeld(claim: IosDeviceFenceIdentity) {
    const identity = this.identity(claim)
    const current = this.held.get(identity.targetKey)
    if (!current || !this.same(current.identity, identity)) throw new Error('IOS_DEVICE_FENCE_NOT_HELD')
  }

  async runExclusive<T>(claim: IosDeviceFenceIdentity, signal: AbortSignal, action: () => Promise<T>) {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
    const identity = this.identity(claim)
    let current = this.held.get(identity.targetKey)
    if (!current) {
      await this.ensureRoot()
      const lock = this.lockPath(identity.targetKey)
      try {
        await mkdir(lock, { mode: 0o700 })
        await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...identity, acquiredAt: this.now() }) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch (error) {
        // A partially-created lock is never silently removed. A recovery
        // operator must inspect and clear it after proving physical idle.
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error('IOS_DEVICE_FENCE_BUSY')
        throw error
      }
      current = { identity, queue: Promise.resolve(), releasing: false, releaseInProgress: false }
      this.held.set(identity.targetKey, current)
    } else if (!this.same(current.identity, identity)) {
      throw new Error('IOS_DEVICE_FENCE_MISMATCH')
    }

    if (current.releasing) throw new Error('IOS_DEVICE_FENCE_RELEASING')
    const run = current.queue.then(async () => {
      if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
      await this.assertOwned(identity)
      return action()
    })
    // Keep the queue usable after a failed operation, but never release the
    // fence: a failed physical operation requires recovery/idle confirmation.
    current.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Trusted caller must first persist fresh idle proof and close admission.
   * Full execution callers release their SQL lease first; standalone imports
   * retain SQL admission in `releasing` until physical removal has succeeded.
   * This low-level method does not itself authenticate an idle observation. */
  async releaseAfterIdle(claim: IosDeviceFenceIdentity) {
    const identity = this.identity(claim)
    const current = this.held.get(identity.targetKey)
    if (!current || !this.same(current.identity, identity)) throw new Error('IOS_DEVICE_FENCE_NOT_HELD')
    if (current.releasing) throw new Error('IOS_DEVICE_FENCE_RELEASING')
    // Close admission synchronously before capturing the tail. Otherwise a new
    // callback could enqueue while release awaits the old tail and run on a
    // lock directory that release is about to delete. Failure retains this
    // closed fence for explicit recovery, never opportunistic reacquisition.
    current.releasing = true
    current.releaseInProgress = true
    try {
      await current.queue
      await this.assertOwned(identity)
      await rm(this.lockPath(identity.targetKey), { recursive: true, force: false })
      this.held.delete(identity.targetKey)
    } finally { current.releaseInProgress = false }
  }

  /** Explicit same-instance recovery, NEVER adoption of an on-disk orphan.
   * Close normal admission, await the actual operation tail, then independently
   * observe and persist NEW idle evidence. A prior failed release may be retried
   * only through this path; its old idle proof is not reused. The callback must
   * be read-only on the phone and its caller must hold durable SQL admission. */
  async recoverAfterIdle<T>(claim: IosDeviceFenceIdentity, signal: AbortSignal, proveIdle: () => Promise<T>): Promise<T> {
    const identity = this.identity(claim)
    const current = this.held.get(identity.targetKey)
    if (!current || !this.same(current.identity, identity)) throw new Error('IOS_DEVICE_FENCE_NOT_HELD')
    if (current.releaseInProgress) throw new Error('IOS_DEVICE_FENCE_RELEASING')
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
    current.releasing = true
    current.releaseInProgress = true
    try {
      await current.queue
      if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
      await this.assertOwned(identity)
      const result = await proveIdle()
      if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
      await this.assertOwned(identity)
      await rm(this.lockPath(identity.targetKey), { recursive: true, force: false })
      this.held.delete(identity.targetKey)
      return result
    } finally { current.releaseInProgress = false }
  }

}
