import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { IosDeviceFence } from './ios-device-fence.js'
import { IosXcodePhysicalAuthority } from './ios-xcode-physical-authority.js'

const claim: IosExecutionLeaseClaim = {
  leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'device-1', bundleId: 'com.example.demo',
  targetKey: 'a'.repeat(64), ownerId: 'runner', fencingToken: 3, specificationSha256: 'b'.repeat(64), productSha256: 'c'.repeat(64), leaseDeadlineAt: '2026-10-13T02:00:00.000Z',
}
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
const signal = () => new AbortController().signal
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { resolve, promise } }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ios-authority-')); roots.push(root)
  const leases = { assertExecutable: vi.fn() }
  const verifier = { withVerifiedProduct: vi.fn() }
  const fence = new IosDeviceFence(root)
  return { root, leases, fence, verifier, authority: new IosXcodePhysicalAuthority(leases, fence, verifier) }
}

describe('formal iOS physical authority', () => {
  it('requires the active serialized callback, not just a persistent device fence', async () => {
    const f = await fixture()
    await f.authority.runExclusive(claim, signal(), async () => {
      expect(() => f.authority.assertExclusive(structuredClone(claim), 'releasing')).not.toThrow()
      expect(() => f.authority.assertExclusive({ ...claim, runId: 'other-run' })).toThrow('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE')
    })
    f.fence.assertHeld(claim)
    expect(() => f.authority.assertExclusive(claim)).toThrow('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE')
    expect(f.leases.assertExecutable).toHaveBeenCalledWith(claim, 'releasing')
  })

  it('rejects nested acquisition instead of deadlocking on its own queue', async () => {
    const f = await fixture()
    await f.authority.runExclusive(claim, signal(), async () => {
      await expect(f.authority.runExclusive(claim, signal(), async () => undefined)).rejects.toThrow('IOS_DEVICE_NESTED_EXCLUSIVE_OPERATION')
      expect(() => f.authority.releaseAfterIdle(claim)).toThrow('IOS_DEVICE_NESTED_EXCLUSIVE_OPERATION')
    })
  })

  it('does not give an unrelated async caller the current operation privilege', async () => {
    const f = await fixture(), entered = deferred(), settle = deferred()
    const pending = f.authority.runExclusive(claim, signal(), async () => { entered.resolve(); await settle.promise })
    await entered.promise
    try { expect(() => f.authority.assertExclusive(claim)).toThrow('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE') }
    finally { settle.resolve(); await pending }
  })

  it('revokes inherited async context after the owning callback has settled', async () => {
    const f = await fixture(), later = deferred()
    let descendant!: Promise<void>
    await f.authority.runExclusive(claim, signal(), async () => {
      descendant = (async () => {
        await later.promise
        expect(() => f.authority.assertExclusive(claim)).toThrow('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE')
      })()
    })
    later.resolve(); await descendant
  })

  it('retains physical exclusion until an ignored-abort operation actually settles', async () => {
    const f = await fixture(), entered = deferred(), settle = deferred(), controller = new AbortController()
    const pending = f.authority.runExclusive(claim, controller.signal, async () => { entered.resolve(); await settle.promise })
    await entered.promise; controller.abort()
    const other = new IosDeviceFence(f.root)
    try { await expect(other.runExclusive(claim, signal(), async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_BUSY') }
    finally { settle.resolve(); await pending }
    await f.authority.releaseAfterIdle(claim)
    await other.runExclusive(claim, signal(), async () => undefined)
  })

  it('rechecks SQL lease authority after waiting behind another operation', async () => {
    const f = await fixture(), entered = deferred(), settle = deferred()
    const first = f.authority.runExclusive(claim, signal(), async () => { entered.resolve(); await settle.promise })
    await entered.promise
    const action = vi.fn(async () => undefined)
    const second = f.authority.runExclusive(claim, signal(), action)
    const failed = expect(second).rejects.toThrow('lease no longer executable')
    f.leases.assertExecutable.mockImplementation(() => { throw new Error('lease no longer executable') })
    settle.resolve(); await first; await failed
    expect(action).not.toHaveBeenCalled()
  })
})
