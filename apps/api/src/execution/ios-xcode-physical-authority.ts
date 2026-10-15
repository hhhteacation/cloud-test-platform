import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosTaskExecutionLeaseStore, IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosSignedProductVerifier, VerifiedIosInstallProduct } from '../ios/signed-product-verifier.js'
import type { IosXcodeAppAuthority } from './ios-xcode-app-operations.js'
import type { IosDemoScope, IosDemoTransport } from './ios-demo-protocol-adapter.js'
import { IosDeviceFence } from './ios-device-fence.js'

/**
 * Production authority composition for one formal iOS Xcode run.
 *
 * This class deliberately contains no fallback gates and no automatic trust
 * or Developer Mode handling. It joins the durable SQL lease, the filesystem
 * fence and the signed-product verifier; the host must still supply a
 * registry-bound device client and AFC transport.
 */
export class IosXcodePhysicalAuthority implements IosXcodeAppAuthority {
  private readonly exclusive = new AsyncLocalStorage<{ claim: IosExecutionLeaseClaim; active: boolean }>()
  constructor(
    private readonly leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable'>,
    private readonly fence: IosDeviceFence,
    private readonly verifier: Pick<IosSignedProductVerifier, 'withVerifiedProduct'>,
  ) {}

  assertActive(claim: IosExecutionLeaseClaim) {
    this.leases.assertExecutable(claim)
  }

  /** Holding a persistent fence between operations is NOT enough: callers of
   * stop/verify must be inside the current, serialized authority callback. */
  assertExclusive(claim: IosExecutionLeaseClaim, phase?: Parameters<IosTaskExecutionLeaseStore['assertExecutable']>[1]) {
    const context = this.exclusive.getStore()
    if (!context?.active || !isDeepStrictEqual(context.claim, claim)) throw new Error('IOS_DEVICE_OPERATION_NOT_EXCLUSIVE')
    this.leases.assertExecutable(claim, phase)
    this.fence.assertHeld(claim)
  }

  async runExclusive<T>(claim: IosExecutionLeaseClaim, signal: AbortSignal, action: () => Promise<T>) {
    // Nested queue acquisition would wait on its own unfinished callback.
    if (this.exclusive.getStore()?.active) throw new Error('IOS_DEVICE_NESTED_EXCLUSIVE_OPERATION')
    const bound = Object.freeze(structuredClone(claim))
    this.leases.assertExecutable(bound)
    return this.fence.runExclusive(bound, signal, async () => {
      this.leases.assertExecutable(bound)
      const context = { claim: bound, active: true }
      return this.exclusive.run(context, async () => {
        try { return await action() } finally { context.active = false }
      })
    })
  }

  withVerifiedProduct<T>(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal,
    install: (product: Readonly<VerifiedIosInstallProduct>) => Promise<T>) {
    this.leases.assertExecutable(claim, 'installing')
    // Called from inside runExclusive by IosXcodeAppOperations. Do not nest
    // another queue operation here; only verify the same fence is still held.
    this.assertExclusive(claim)
    return this.verifier.withVerifiedProduct(claim, execution, signal, install)
  }

  /** Called only after SQL release accepted a same-lease idle proof. */
  releaseAfterIdle(claim: IosExecutionLeaseClaim) {
    if (this.exclusive.getStore()?.active) throw new Error('IOS_DEVICE_NESTED_EXCLUSIVE_OPERATION')
    return this.fence.releaseAfterIdle(claim)
  }
}

/**
 * Wrap every transport operation with the same authority used by install.
 * Without this adapter, an AFC implementation could accidentally bypass the
 * cross-process fence even though installation was fenced correctly.
 */
export function bindIosTransportToAuthority(
  base: Pick<IosDemoTransport, 'prepareAttempt' | 'write' | 'read' | 'launch' | 'stop' | 'cleanupAttempt'>,
  authority: Pick<IosXcodePhysicalAuthority, 'runExclusive'>,
  claim: IosExecutionLeaseClaim,
): Pick<IosDemoTransport, 'prepareAttempt' | 'write' | 'read' | 'launch' | 'stop' | 'cleanupAttempt'> {
  return {
    prepareAttempt: (scope, remoteRoot, signal) => authority.runExclusive(claim, signal, () => base.prepareAttempt(scope, remoteRoot, signal)),
    write: (scope, remotePath, bytes, signal) => authority.runExclusive(claim, signal, () => base.write(scope, remotePath, bytes, signal)),
    read: (scope, remotePath, maxBytes, signal) => authority.runExclusive(claim, signal, () => base.read(scope, remotePath, maxBytes, signal)),
    launch: (scope, request, signal) => authority.runExclusive(claim, signal, () => base.launch(scope, request, signal)),
    stop: (scope, signal) => authority.runExclusive(claim, signal, () => base.stop(scope, signal)),
    cleanupAttempt: (scope, remoteRoot, signal) => authority.runExclusive(claim, signal, () => base.cleanupAttempt(scope, remoteRoot, signal)),
  }
}
