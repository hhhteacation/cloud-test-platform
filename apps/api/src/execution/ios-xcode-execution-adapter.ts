import { isDeepStrictEqual } from 'node:util'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosInstallationGateAssertion, IosInstalledGateAssertion, IosExecutionIdleProof, IosExecutionLeaseClaim, IosTaskExecutionLeaseStore } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosDemoScope, IosDemoTransport } from './ios-demo-protocol-adapter.js'
import { IosXcodeAppOperations, type IosXcodeAppOperationsOptions } from './ios-xcode-app-operations.js'
import { IosXcodeResultCollection, type IosXcodeResultCollectionOptions } from './ios-xcode-result-collection.js'
import type { IosXcodeExecutionAdapter } from './ios-xcode-run-worker.js'

export interface IosXcodeExecutionContext {
  manifest: IosXcodeAppOperationsOptions['manifest']
  device: IosXcodeAppOperationsOptions['device']
  authority: IosXcodeAppOperationsOptions['authority']
  artifacts: IosXcodeAppOperationsOptions['artifacts']
  /** Installation authority and transport must share the SAME cross-process
   * physical fence and registry-bound device, including the stop/cleanup path. */
  transport: Pick<IosDemoTransport, 'prepareAttempt' | 'write' | 'read' | 'launch' | 'stop' | 'cleanupAttempt'>
  files: IosXcodeResultCollectionOptions['files']
}

export interface IosXcodeExecutionHost {
  /** Operator-owned readiness/signature/connection observations. Never UI gates. */
  prepare(execution: DeviceRunExecution, signal: AbortSignal): Promise<IosInstallationGateAssertion>
  /** Host-only frozen specification/resource resolution and snapshot directory
   * creation. Must not install, launch, or otherwise operate the phone here. */
  open(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosXcodeExecutionContext>
  /** Called only after install settles, inside the session's physical-exclusive
   * callback. Must freshly verify target App identity, trust and AFC access;
   * no reuse of pre-install observations, UI booleans or Demo self-attestation. */
  verifyInstalled(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosInstalledGateAssertion>
  /** Fresh independent observation AFTER stop and scoped cleanup have settled.
   * CLI success or Demo completion markers are not physical idle evidence. */
  proveIdle(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosExecutionIdleProof>
}

export interface IosXcodeExecutionAdapterOptions {
  host: IosXcodeExecutionHost
  leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable'>
  results: IosXcodeResultCollectionOptions['results']
  now?: () => string
  maxInputBytes?: number
  maxOutputBytes?: number
  pollIntervalMs?: number
}

type Stage = 'opening' | 'installing' | 'installed' | 'verifying' | 'ready' | 'transferring' | 'transferred' | 'launching' | 'launched'
  | 'executing' | 'executed' | 'collecting' | 'collected' | 'stopping' | 'stopped' | 'finalizing' | 'failed'
interface Session {
  claim: IosExecutionLeaseClaim
  execution: DeviceRunExecution
  stage: Stage
  context?: IosXcodeExecutionContext
  app?: IosXcodeAppOperations
  collection?: IosXcodeResultCollection
  scope?: IosDemoScope
}

/** Formal worker composition, NOT a production host implementation. No default
 * always-true gates/validators/fence exist. Server queue remains closed until a
 * real host supplies these authorities and passes physical-device acceptance. */
export class ComposedIosXcodeExecutionAdapter implements IosXcodeExecutionAdapter {
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly options: IosXcodeExecutionAdapterOptions) {}

  private check(signal: AbortSignal) {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
  }
  async prepare(execution: DeviceRunExecution, signal: AbortSignal) {
    this.check(signal)
    if (execution.platform !== 'ios') throw new Error('IOS_XCODE_EXECUTION_IDENTITY_MISMATCH')
    const assertion = await this.options.host.prepare(structuredClone(execution), signal)
    this.check(signal)
    return structuredClone(assertion)
  }

  async install(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal) {
    this.check(signal)
    this.options.leases.assertExecutable(claim, 'installing')
    if (this.sessions.has(claim.leaseId)) throw new Error('IOS_XCODE_ADAPTER_STAGE_INVALID')
    const session: Session = { claim: structuredClone(claim), execution: structuredClone(execution), stage: 'opening' }
    // Reserve before awaiting so concurrent/replayed install cannot open two roots.
    this.sessions.set(claim.leaseId, session)
    try {
      const opened = await this.options.host.open(structuredClone(claim), structuredClone(execution), signal)
      this.check(signal)
      this.options.leases.assertExecutable(claim, 'installing')
      const context = { ...opened, manifest: structuredClone(opened.manifest) }
      const common = { claim: session.claim, manifest: context.manifest, transport: context.transport, now: this.options.now }
      session.app = new IosXcodeAppOperations({ ...common, execution: session.execution, device: context.device,
        authority: context.authority, artifacts: context.artifacts, maxInputBytes: this.options.maxInputBytes })
      session.collection = new IosXcodeResultCollection({ ...common, leases: this.options.leases, results: this.options.results,
        files: context.files, maxOutputBytes: this.options.maxOutputBytes, pollIntervalMs: this.options.pollIntervalMs })
      session.context = context
      session.scope = Object.freeze({ deviceId: claim.deviceId, bundleId: claim.bundleId,
        attemptId: context.manifest.manifest.attemptId, leaseId: claim.leaseId, fencingToken: claim.fencingToken })
      session.stage = 'installing'
      await session.app.install(signal)
      this.check(signal)
      this.options.leases.assertExecutable(claim, 'installing')
      session.stage = 'installed'
    } catch (error) { session.stage = 'failed'; throw error }
  }

  private session(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, expected: Stage): Session {
    const session = this.sessions.get(claim.leaseId)
    if (!session || !isDeepStrictEqual(session.claim, claim) || !isDeepStrictEqual(session.execution, execution)) {
      throw new Error('IOS_XCODE_ADAPTER_IDENTITY_MISMATCH')
    }
    if (session.stage !== expected) throw new Error('IOS_XCODE_ADAPTER_STAGE_INVALID')
    return session
  }
  private async advance(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal,
    expected: Stage, running: Stage, completed: Stage,
    phase: NonNullable<Parameters<IosTaskExecutionLeaseStore['assertExecutable']>[1]>, action: (s: Session) => Promise<void>) {
    this.check(signal)
    const session = this.session(claim, execution, expected)
    this.options.leases.assertExecutable(claim, phase)
    session.stage = running
    try {
      await action(session)
      this.check(signal)
      this.options.leases.assertExecutable(claim, phase)
      session.stage = completed
    } catch (error) { session.stage = 'failed'; throw error }
  }
  async verifyInstalled(c: IosExecutionLeaseClaim, e: DeviceRunExecution, s: AbortSignal) {
    let proof: IosInstalledGateAssertion | undefined
    await this.advance(c, e, s, 'installed', 'verifying', 'ready', 'installing', async session => {
      proof = await session.context!.authority.runExclusive(c, s, () =>
        this.options.host.verifyInstalled(structuredClone(c), structuredClone(e), s))
      proof = structuredClone(proof)
    })
    return proof!
  }
  transferVideos(c: IosExecutionLeaseClaim, e: DeviceRunExecution, s: AbortSignal) {
    return this.advance(c, e, s, 'ready', 'transferring', 'transferred', 'transferring', v => v.app!.transferVideos(s))
  }
  launch(c: IosExecutionLeaseClaim, e: DeviceRunExecution, s: AbortSignal) {
    return this.advance(c, e, s, 'transferred', 'launching', 'launched', 'launching', v => v.app!.launch(s))
  }
  executeSdk(c: IosExecutionLeaseClaim, e: DeviceRunExecution, s: AbortSignal) {
    return this.advance(c, e, s, 'launched', 'executing', 'executed', 'executing', v => v.collection!.waitForSdk(s))
  }
  collectResults(c: IosExecutionLeaseClaim, e: DeviceRunExecution, s: AbortSignal) {
    return this.advance(c, e, s, 'executed', 'collecting', 'collected', 'collecting', v => v.collection!.collect(s))
  }
  async stopAndProveIdle(c: IosExecutionLeaseClaim, e: DeviceRunExecution, signal: AbortSignal) {
    let proof: IosExecutionIdleProof | undefined
    await this.advance(c, e, signal, 'collected', 'stopping', 'stopped', 'releasing', async session => {
      const transport = session.context!.transport, scope = session.scope!
      const stopped = await transport.stop(scope, signal)
      this.check(signal)
      this.options.leases.assertExecutable(c, 'releasing')
      if (stopped.noActiveOperations !== true) throw new Error('IOS_XCODE_IDLE_NOT_CONFIRMED')
      await transport.cleanupAttempt(scope, `Documents/compat-platform/attempts/${scope.attemptId}`, signal)
      this.check(signal)
      this.options.leases.assertExecutable(c, 'releasing')
      proof = await this.options.host.proveIdle(structuredClone(c), structuredClone(e), signal)
      if (proof.noActiveOperations !== true || proof.leaseId !== c.leaseId || proof.fencingToken !== c.fencingToken
        || proof.target.bundleId !== c.bundleId || proof.target.udid.toUpperCase() !== e.deviceSerial.toUpperCase()) {
        throw new Error('IOS_XCODE_IDLE_PROOF_MISMATCH')
      }
      proof = structuredClone(proof)
    })
    return proof!
  }
  async releasePhysicalFence(c: IosExecutionLeaseClaim, e: DeviceRunExecution) {
    const session = this.session(c, e, 'stopped')
    await session.context!.authority.releaseAfterIdle?.(c)
  }

  async finalizeResults(c: IosExecutionLeaseClaim, e: DeviceRunExecution, signal: AbortSignal) {
    this.check(signal)
    const session = this.session(c, e, 'stopped')
    session.stage = 'finalizing'
    try {
      // Store checks durable successful release; this stage performs NO phone I/O.
      session.collection!.finalize(signal)
      this.sessions.delete(c.leaseId)
    } catch (error) { session.stage = 'failed'; throw error }
  }
}
