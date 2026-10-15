import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosDemoProcessTarget, IosDemoProcessObservation } from './ios-demo-process-control.js'
import { IosDemoProcessGate } from './ios-demo-process-gate.js'

const target = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' } as const
const claim: IosExecutionLeaseClaim = {
  leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: 'device-1', bundleId: target.bundleId,
  targetKey: createHash('sha256').update(target.udid).digest('hex'), ownerId: 'runner', fencingToken: 3, specificationSha256: 'b'.repeat(64), productSha256: 'c'.repeat(64), leaseDeadlineAt: '2026-10-13T02:00:00.000Z',
}
const scope = { deviceId: claim.deviceId, bundleId: claim.bundleId, attemptId: 'attempt-1', leaseId: claim.leaseId, fencingToken: claim.fencingToken } as const
const observation: IosDemoProcessObservation = { target, observedAt: '2026-10-13T01:00:00.000Z', installationUrl: 'file:///private/app/', processIds: [], demoProcessAbsent: true }
const signal = () => new AbortController().signal

function fixture(overrides: { claim?: IosExecutionLeaseClaim; processTarget?: IosDemoProcessTarget } = {}) {
  const currentClaim = overrides.claim ?? claim
  const currentScope = { ...scope, deviceId: currentClaim.deviceId, bundleId: currentClaim.bundleId, leaseId: currentClaim.leaseId, fencingToken: currentClaim.fencingToken }
  const processTarget = overrides.processTarget ?? target
  const process = { target: processTarget, stopAndObserve: vi.fn(async () => ({ ...observation, target: processTarget })) }
  let active = false
  const authority = {
    runExclusive: vi.fn(async (_claim: IosExecutionLeaseClaim, _signal: AbortSignal, operation: () => Promise<unknown>) => { active = true; try { return await operation() } finally { active = false } }),
    assertExclusive: vi.fn(() => { if (!active) throw new Error('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE') }),
  }
  const gate = new IosDemoProcessGate({ process, authority, claim: currentClaim, scope: currentScope, probe: vi.fn() as never })
  return { gate, process, authority, scope: currentScope }
}

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { resolve, promise } }

describe('iOS Demo process gate', () => {
  it('allows stop only inside the same fenced stop operation', async () => {
    const f = fixture()
    await expect(f.gate.stop(f.scope, signal())).rejects.toThrow('DEMO_STOP_REQUIRES_HELD_FENCE')
    let result!: unknown
    const controllerSignal = signal()
    await f.gate.runExclusive(f.scope, controllerSignal, async () => { result = await f.gate.stop(f.scope, controllerSignal) }, 'stop')
    expect(result).toEqual({ noActiveOperations: true })
    expect(f.authority.assertExclusive).toHaveBeenCalled()
    expect(f.process.stopAndObserve).toHaveBeenCalledTimes(1)
  })

  it('does not accept a process controller bound to another device', () => {
    const other = { ...target, udid: '00008150-000404A80E62402D' }
    expect(() => fixture({ processTarget: other })).toThrow('DEMO_PROCESS_TARGET_MISMATCH')
  })

  it('rejects a scope whose lease fencing identity changed', async () => {
    const f = fixture()
    await expect(f.gate.runExclusive({ ...f.scope, fencingToken: 4 }, signal(), async () => undefined, 'stop')).rejects.toThrow('DEMO_TRANSPORT_SCOPE_MISMATCH')
  })
})


it.each(['active', 'cleanup'] as const)('rejects stop from the %s phase without running a process command', async phase => {
  const f = fixture(), s = signal()
  await f.gate.runExclusive(f.scope, s, async () => {
    await expect(f.gate.stop(f.scope, s)).rejects.toThrow('DEMO_STOP_REQUIRES_HELD_FENCE')
  }, phase)
  expect(f.process.stopAndObserve).not.toHaveBeenCalled()
})

it('binds attempt identity even when the device and lease are identical', async () => {
  const f = fixture()
  await expect(f.gate.runExclusive({ ...f.scope, attemptId: 'attempt-2' }, signal(), async () => undefined, 'stop')).rejects.toThrow('DEMO_TRANSPORT_SCOPE_MISMATCH')
  expect(f.authority.runExclusive).not.toHaveBeenCalled()
  expect(f.process.stopAndObserve).not.toHaveBeenCalled()
})

it('does not allow an unrelated caller to stop while another callback holds the fence', async () => {
  const f = fixture(), entered = deferred(), settle = deferred(), s = signal()
  const pending = f.gate.runExclusive(f.scope, s, async () => { entered.resolve(); await settle.promise }, 'stop')
  await entered.promise
  try { await expect(f.gate.stop(f.scope, s)).rejects.toThrow('DEMO_STOP_REQUIRES_HELD_FENCE') }
  finally { settle.resolve(); await pending }
  expect(f.process.stopAndObserve).not.toHaveBeenCalled()
})

it('revokes an inherited stop context after its callback has settled', async () => {
  const f = fixture(), later = deferred(), s = signal()
  let descendant!: Promise<void>
  await f.gate.runExclusive(f.scope, s, async () => {
    descendant = (async () => { await later.promise; await expect(f.gate.stop(f.scope, s)).rejects.toThrow('DEMO_STOP_REQUIRES_HELD_FENCE') })()
  }, 'stop')
  later.resolve(); await descendant
  expect(f.process.stopAndObserve).not.toHaveBeenCalled()
})

it('fails closed if the returned process evidence belongs to a different product', async () => {
  const f = fixture(), s = signal()
  f.process.stopAndObserve.mockResolvedValue({ ...observation, target: { ...target, bundleVersion: '2' } })
  await expect(f.gate.runExclusive(f.scope, s, () => f.gate.stop(f.scope, s), 'stop')).rejects.toThrow('DEMO_PROCESS_TARGET_MISMATCH')
})

it.each([
  { demoProcessAbsent: false, processIds: [] },
  { demoProcessAbsent: true, processIds: [901] },
])('does not grant cleanup permission on inconsistent process absence: %j', async partial => {
  const f = fixture(), s = signal()
  f.process.stopAndObserve.mockResolvedValue({ ...observation, ...partial })
  await expect(f.gate.runExclusive(f.scope, s, () => f.gate.stop(f.scope, s), 'stop')).resolves.toEqual({ noActiveOperations: false })
})

it('retains the authority until an unawaited stop command actually settles', async () => {
  const f = fixture(), entered = deferred(), settle = deferred(), s = signal()
  f.process.stopAndObserve.mockImplementation(async () => { entered.resolve(); await settle.promise; return observation })
  let finished = false
  const operation = f.gate.runExclusive(f.scope, s, async () => { void f.gate.stop(f.scope, s).catch(() => undefined) }, 'stop')
    .then(() => { finished = true })
  await entered.promise
  try { expect(finished).toBe(false) } finally { settle.resolve(); await operation }
  expect(finished).toBe(true)
})

it('rejects concurrent stop calls and nested fence entry instead of issuing duplicate physical commands', async () => {
  const f = fixture(), entered = deferred(), settle = deferred(), s = signal()
  f.process.stopAndObserve.mockImplementation(async () => { entered.resolve(); await settle.promise; return observation })
  await f.gate.runExclusive(f.scope, s, async () => {
    const first = f.gate.stop(f.scope, s)
    await entered.promise
    try {
      await expect(f.gate.stop(f.scope, s)).rejects.toThrow('DEMO_STOP_BUSY')
      await expect(f.gate.runExclusive(f.scope, s, async () => undefined, 'stop')).rejects.toThrow('DEMO_TRANSPORT_NESTED_FENCE')
    } finally { settle.resolve(); await first }
  }, 'stop')
  expect(f.process.stopAndObserve).toHaveBeenCalledTimes(1)
})
