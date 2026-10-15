import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IosDeviceFence } from './ios-device-fence.js'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'

const claim = (overrides: Partial<IosExecutionLeaseClaim> = {}): IosExecutionLeaseClaim => ({
  leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'device-1',
  bundleId: 'com.example.demo', targetKey: 'a'.repeat(64), ownerId: 'owner-1', fencingToken: 7,
  specificationSha256: 'b'.repeat(64), productSha256: 'c'.repeat(64), leaseDeadlineAt: '2026-10-13T01:10:00.000Z', ...overrides,
})

let roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

describe('iOS physical device fence', () => {
  it('serializes independent authority instances and retains ownership across operations', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const a = new IosDeviceFence(root), b = new IosDeviceFence(root), c = claim()
    const entered: string[] = []
    await a.runExclusive(c, new AbortController().signal, async () => { entered.push('a') })
    await expect(b.runExclusive(c, new AbortController().signal, async () => { entered.push('b') })).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    expect(entered).toEqual(['a'])
    await expect(readFile(path.join(root, `device-${c.targetKey}.lock`, 'owner.json'), 'utf8')).resolves.toContain('lease-1')
    await a.releaseAfterIdle(c)
    await b.runExclusive(c, new AbortController().signal, async () => { entered.push('b') })
    expect(entered).toEqual(['a', 'b'])
    await b.releaseAfterIdle(c)
  })

  it('does not release or reclaim a fence after abort/failure', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const a = new IosDeviceFence(root), b = new IosDeviceFence(root), c = claim()
    await expect(a.runExclusive(c, new AbortController().signal, async () => { throw new Error('device operation failed') })).rejects.toThrow('device operation failed')
    await expect(b.runExclusive(c, new AbortController().signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
    await expect(a.releaseAfterIdle(c)).resolves.toBeUndefined()
  })

  it('rejects a different fencing identity and detects a replaced owner record', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const a = new IosDeviceFence(root), c = claim()
    await a.runExclusive(c, new AbortController().signal, async () => undefined)
    expect(() => a.assertHeld({ ...c, fencingToken: 8 })).toThrow('IOS_DEVICE_FENCE_NOT_HELD')
    await expect(a.runExclusive({ ...c, fencingToken: 8 }, new AbortController().signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_MISMATCH')
    await a.releaseAfterIdle(c)
  })
})

it('refuses late work as soon as release starts, without deleting a busy fence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
  const fence = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
  let enter!: () => void, settle!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const pending = new Promise<void>(resolve => { settle = resolve })
  const running = fence.runExclusive(c, signal, async () => { enter(); await pending })
  await entered
  const releasing = fence.releaseAfterIdle(c)
  try {
    await expect(fence.runExclusive(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
    await expect(readFile(path.join(root, `device-${c.targetKey}.lock`, 'owner.json'), 'utf8')).resolves.toContain('lease-1')
  } finally { settle(); await running; await releasing }
})

it('shares one physical lock between minimal standalone import identity and full execution claim', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
  const importer = new IosDeviceFence(root), executor = new IosDeviceFence(root), execution = claim()
  const upload = { targetKey: execution.targetKey, leaseId: 'import-1', ownerId: 'import-host', fencingToken: 1 }
  const signal = new AbortController().signal
  await importer.runExclusive(upload, signal, async () => undefined)
  await expect(executor.runExclusive(execution, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
  await importer.releaseAfterIdle(upload)
  await executor.runExclusive(execution, signal, async () => undefined)
  await expect(importer.runExclusive(upload, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_BUSY')
  await executor.releaseAfterIdle(execution)
})

it.each([
  { fencingToken: 0 }, { fencingToken: 1.5 }, { fencingToken: NaN }, { ownerId: '' }, { leaseId: '' }, { targetKey: 'A'.repeat(64) },
])('rejects malformed shared identity before creating a physical lock: %j', async change => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
  const fence = new IosDeviceFence(root)
  await expect(fence.runExclusive({ ...claim(), ...change }, new AbortController().signal, async () => undefined)).rejects.toThrow('IDENTITY_INVALID')
  const healthy = claim()
  await fence.runExclusive(healthy, new AbortController().signal, async () => undefined)
  await fence.releaseAfterIdle(healthy)
})

it('snapshots caller identity before asynchronous acquisition instead of locking a changed target', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
  const fence = new IosDeviceFence(root), c = claim(), original = { ...c }, signal = new AbortController().signal
  const acquiring = fence.runExclusive(c, signal, async () => undefined)
  c.targetKey = 'b'.repeat(64)
  c.ownerId = 'mutated'
  await acquiring
  await expect(readFile(path.join(root, `device-${original.targetKey}.lock`, 'owner.json'), 'utf8')).resolves.toContain(original.ownerId)
  await expect(readFile(path.join(root, `device-${c.targetKey}.lock`, 'owner.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await fence.releaseAfterIdle(original)
})

describe('explicit same-instance recovery fence', () => {
  it('waits actual work settlement and closes admission before fresh proof/removal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const fence = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
    let enter!: () => void, finish!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const finishing = new Promise<void>(resolve => { finish = resolve })
    const run = fence.runExclusive(c, signal, async () => { enter(); await finishing })
    await entered
    let probed = false
    const recovery = fence.recoverAfterIdle(c, signal, async () => { probed = true; return 'fresh-proof' })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(probed).toBe(false)
      await expect(fence.runExclusive(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
      await expect(fence.recoverAfterIdle(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
    } finally { finish(); await run }
    expect(await recovery).toBe('fresh-proof')
    await expect(readFile(path.join(root, `device-${c.targetKey}.lock`, 'owner.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('failed probe retains closed fence and requires an explicit fresh retry', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const fence = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
    await fence.runExclusive(c, signal, async () => undefined)
    await expect(fence.recoverAfterIdle(c, signal, async () => { throw new Error('not idle') })).rejects.toThrow('not idle')
    await expect(fence.runExclusive(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
    await expect(fence.releaseAfterIdle(c)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
    await expect(fence.recoverAfterIdle(c, signal, async () => 'fresh')).resolves.toBe('fresh')
  })
  it('a new instance cannot adopt a disk lock with the same identity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const original = new IosDeviceFence(root), restarted = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
    await original.runExclusive(c, signal, async () => undefined)
    await expect(restarted.recoverAfterIdle(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_NOT_HELD')
    await expect(readFile(path.join(root, `device-${c.targetKey}.lock`, 'owner.json'), 'utf8')).resolves.toContain('lease-1')
  })
  it('rechecks disk ownership AFTER idle probe and refuses to remove a replaced lock', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
    const fence = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
    await fence.runExclusive(c, signal, async () => undefined)
    const ownerFile = path.join(root, `device-${c.targetKey}.lock`, 'owner.json')
    await expect(fence.recoverAfterIdle(c, signal, async () => { await writeFile(ownerFile, JSON.stringify({ ...c, ownerId: 'replacement' })) })).rejects.toThrow('IOS_DEVICE_FENCE_MISMATCH')
    await expect(readFile(ownerFile, 'utf8')).resolves.toContain('replacement')
  })
})

it('explicit fresh recovery can retry a closed fence after normal removal failed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ios-device-fence-')); roots.push(root)
  const fence = new IosDeviceFence(root), c = claim(), signal = new AbortController().signal
  await fence.runExclusive(c, signal, async () => undefined)
  const ownerFile = path.join(root, `device-${c.targetKey}.lock`, 'owner.json')
  // Model ownership-check failure BEFORE physical deletion, not an orphan takeover.
  await writeFile(ownerFile, JSON.stringify({ ...c, ownerId: 'replacement' }))
  await expect(fence.releaseAfterIdle(c)).rejects.toThrow('IOS_DEVICE_FENCE_MISMATCH')
  await writeFile(ownerFile, JSON.stringify(c))
  await expect(fence.runExclusive(c, signal, async () => undefined)).rejects.toThrow('IOS_DEVICE_FENCE_RELEASING')
  let observed = false
  await fence.recoverAfterIdle(c, signal, async () => { observed = true })
  expect(observed).toBe(true)
  await expect(readFile(ownerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})
