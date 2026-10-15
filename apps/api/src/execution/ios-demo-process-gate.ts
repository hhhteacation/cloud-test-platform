import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosDemoDeviceGate } from './ios-afc-demo-transport.js'
import type { IosDemoScope } from './ios-demo-protocol-adapter.js'
import type { IosXcodePhysicalAuthority } from './ios-xcode-physical-authority.js'
import type { IosDemoProcessControl, IosDemoProcessObservation, IosDemoProcessTarget } from './ios-demo-process-control.js'

export interface IosDemoProcessGateOptions {
  /** Bound from the registry device and reverified signed product, not UI input. */
  process: Pick<IosDemoProcessControl, 'target' | 'stopAndObserve'>
  /** Trusted Demo protocol probe; never comes from task payload or Demo output. */
  probe: IosDemoDeviceGate['probe']
  /** The one authority shared by install, AFC and the final Host idle query. */
  authority: Pick<IosXcodePhysicalAuthority, 'runExclusive' | 'assertExclusive'>
  claim: IosExecutionLeaseClaim
  /** Frozen from the Host's accepted manifest; binds attempt as well as lease. */
  scope: IosDemoScope
}

type Phase = Parameters<IosDemoDeviceGate['runExclusive']>[3]
interface StopResult { noActiveOperations: boolean }
interface OperationContext {
  phase: Phase
  signal: AbortSignal
  active: boolean
  stopping: boolean
  stopPromise?: Promise<StopResult>
}

/** Stop/cleanup admission for one accepted attempt, NOT a final Host idle proof.
 * The transport's busy guard waits for its AFC work to settle, and the shared
 * authority serializes all fenced operations. Stop is admitted only from the
 * exact stop-phase callback and returns only after a fresh process observation.
 * Host.proveIdle must still independently observe AFTER cleanup, before SQL
 * lease release. Do not also wrap this transport in bindIosTransportToAuthority.
 */
export class IosDemoProcessGate implements IosDemoDeviceGate {
  private readonly claim: Readonly<IosExecutionLeaseClaim>
  private readonly scope: Readonly<IosDemoScope>
  private readonly target: Readonly<IosDemoProcessTarget>
  private readonly exclusive = new AsyncLocalStorage<OperationContext>()

  constructor(private readonly options: IosDemoProcessGateOptions) {
    this.claim = Object.freeze(structuredClone(options.claim))
    this.scope = Object.freeze(structuredClone(options.scope))
    this.target = Object.freeze(structuredClone(options.process.target))
    if (this.scope.deviceId !== this.claim.deviceId || this.scope.bundleId !== this.claim.bundleId
      || this.scope.leaseId !== this.claim.leaseId || this.scope.fencingToken !== this.claim.fencingToken
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(this.scope.attemptId)) throw new Error('DEMO_TRANSPORT_SCOPE_MISMATCH')
    if (this.target.bundleId !== this.claim.bundleId
      || createHash('sha256').update(this.target.udid.toUpperCase()).digest('hex') !== this.claim.targetKey) {
      throw new Error('DEMO_PROCESS_TARGET_MISMATCH')
    }
  }

  private guard(scope: IosDemoScope, signal: AbortSignal) {
    if (!isDeepStrictEqual(scope, this.scope)) throw new Error('DEMO_TRANSPORT_SCOPE_MISMATCH')
    if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
  }

  async probe(request: Parameters<IosDemoDeviceGate['probe']>[0], signal: AbortSignal) {
    if (request.deviceId !== this.scope.deviceId || request.bundleId !== this.scope.bundleId) throw new Error('DEMO_TRANSPORT_SCOPE_MISMATCH')
    this.guard(this.scope, signal)
    return this.options.authority.runExclusive(this.claim, signal, () => this.options.probe(Object.freeze({ ...request }), signal))
  }

  async runExclusive<T>(scope: IosDemoScope, signal: AbortSignal, operation: () => Promise<T>, phase: Phase) {
    this.guard(scope, signal)
    if (!['active', 'stop', 'cleanup'].includes(phase)) throw new Error('DEMO_TRANSPORT_PHASE_INVALID')
    if (this.exclusive.getStore()?.active) throw new Error('DEMO_TRANSPORT_NESTED_FENCE')
    return this.options.authority.runExclusive(this.claim, signal, () => {
      this.guard(scope, signal)
      this.options.authority.assertExclusive(this.claim, phase === 'active' ? undefined : 'releasing')
      const context: OperationContext = { phase, signal, active: true, stopping: false }
      return this.exclusive.run(context, async () => {
        try { return await operation() } finally {
          // Even a caller that forgets to await stop cannot let the authority
          // callback settle while its process command is still running.
          try { await context.stopPromise } finally { context.active = false }
        }
      })
    })
  }

  async stop(scope: IosDemoScope, signal: AbortSignal): Promise<{ noActiveOperations: boolean }> {
    this.guard(scope, signal)
    const context = this.exclusive.getStore()
    if (!context?.active || context.phase !== 'stop' || context.signal !== signal) throw new Error('DEMO_STOP_REQUIRES_HELD_FENCE')
    this.options.authority.assertExclusive(this.claim, 'releasing')
    if (context.stopping) throw new Error('DEMO_STOP_BUSY')
    context.stopping = true
    context.stopPromise = this.stopObserved(scope, signal, context)
    return context.stopPromise
  }

  private async stopObserved(scope: IosDemoScope, signal: AbortSignal, context: OperationContext): Promise<StopResult> {
    try {
      if (!isDeepStrictEqual(this.options.process.target, this.target)) throw new Error('DEMO_PROCESS_TARGET_MISMATCH')
      const observation = await this.options.process.stopAndObserve(signal)
      this.guard(scope, signal)
      if (!context.active) throw new Error('DEMO_STOP_REQUIRES_HELD_FENCE')
      this.options.authority.assertExclusive(this.claim, 'releasing')
      if (!isDeepStrictEqual(observation.target, this.target)) throw new Error('DEMO_PROCESS_TARGET_MISMATCH')
      // This is only the serialized transport stop/cleanup permission. It must
      // NEVER be forwarded as the final SQL lease-release proof.
      return { noActiveOperations: observation.demoProcessAbsent === true && observation.processIds.length === 0 }
    } finally { context.stopping = false }
  }
}

export type IosDemoIdleObservation = IosDemoProcessObservation
