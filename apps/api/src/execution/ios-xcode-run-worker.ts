import type { PlatformDatabase } from '../database.js'
import type { DeviceRunExecution, DeviceRunJob } from '../database/contracts.js'
import type {
  IosInstallationGateAssertion,
  IosInstalledGateAssertion,
  IosExecutionIdleProof,
  IosExecutionLeaseClaim,
  IosTaskExecutionLeaseStore,
} from '../database/stores/ios-task-execution-lease-store.js'

export interface IosXcodeExecutionAdapter {
  /** Must be a trusted host-side observation; Demo/UI output cannot implement this. */
  prepare(execution: DeviceRunExecution, signal: AbortSignal): Promise<IosInstallationGateAssertion>
  install(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  /** Independent post-install observation. Never reuse prepare's evidence. */
  verifyInstalled(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosInstalledGateAssertion>
  transferVideos(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  launch(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  executeSdk(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  collectResults(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  /** Host-only terminal transaction after durable physical-idle release. */
  finalizeResults(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<void>
  /** Must stop all child operations and return same-lease physical idle proof. */
  stopAndProveIdle(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosExecutionIdleProof>
  /** Optional physical-fence release, invoked only after durable release. */
  releasePhysicalFence?(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution): Promise<void>
}

type LeasePort = Pick<IosTaskExecutionLeaseStore, 'acquireForInstallation' | 'recordInstallationCompleted' | 'confirmInstalled' | 'renew' | 'transition' | 'markRecoveryRequired' | 'release'>

export interface IosXcodeRunWorkerOptions {
  leaseDurationMs?: number
  leaseRenewalIntervalMs?: number
  operationTimeoutMs?: number
  now?: () => string
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('IOS_XCODE_EXECUTION_ABORTED')
}

/**
 * Formal iOS Xcode execution orchestration seam.
 * The adapter alone touches xcrun/AFC/app protocol. An interrupted operation
 * can still be physically active: abort/timeout NEVER releases its lease.
 */
export class IosXcodeRunWorker {
  private readonly active = new Map<string, { taskId: string; controller: AbortController }>()
  private readonly leaseDurationMs: number
  private readonly leaseRenewalIntervalMs: number
  private readonly operationTimeoutMs: number
  private readonly now: () => string

  constructor(
    private readonly database: Pick<PlatformDatabase, 'getDeviceRunExecution' | 'isCancelled' | 'failDeviceRun' | 'addLog'>,
    private readonly leases: LeasePort,
    private readonly adapter: IosXcodeExecutionAdapter,
    options: IosXcodeRunWorkerOptions = {},
  ) {
    this.leaseDurationMs = options.leaseDurationMs ?? 120_000
    this.leaseRenewalIntervalMs = options.leaseRenewalIntervalMs ?? Math.floor(this.leaseDurationMs / 3)
    this.operationTimeoutMs = options.operationTimeoutMs ?? 180_000
    this.now = options.now ?? (() => new Date().toISOString())
    if (!Number.isSafeInteger(this.leaseDurationMs) || this.leaseDurationMs < 10_000 || this.leaseDurationMs > 86_400_000
      || !Number.isSafeInteger(this.leaseRenewalIntervalMs) || this.leaseRenewalIntervalMs < 1_000 || this.leaseRenewalIntervalMs >= this.leaseDurationMs
      || !Number.isSafeInteger(this.operationTimeoutMs) || this.operationTimeoutMs < 1_000) {
      throw new Error('INVALID_IOS_XCODE_WORKER_POLICY')
    }
  }

  cancelTask(taskId: string) {
    for (const active of this.active.values()) {
      if (active.taskId === taskId) active.controller.abort(new Error('IOS_XCODE_EXECUTION_ABORTED'))
    }
  }

  private check(taskId: string, signal: AbortSignal) {
    if (signal.aborted) throw abortError(signal)
    if (this.database.isCancelled(taskId)) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
  }

  private async bounded<T>(action: () => Promise<T>, controller: AbortController): Promise<T> {
    if (controller.signal.aborted) throw abortError(controller.signal)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      const interrupted = new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError(controller.signal))
        controller.signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => controller.abort(new Error('IOS_XCODE_OPERATION_TIMEOUT')), this.operationTimeoutMs)
      })
      // Racing cancellation only bounds the caller. The adapter must retain
      // physical fencing until the underlying operation ACTUALLY settles.
      return await Promise.race([interrupted, Promise.resolve().then(() => {
        if (controller.signal.aborted) throw abortError(controller.signal)
        return action()
      })])
    } finally {
      if (timer) clearTimeout(timer)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
    }
  }

  async execute(job: DeviceRunJob) {
    if (this.active.has(job.runId)) return
    const execution = this.database.getDeviceRunExecution(job.taskId, job.runId)
    if (!execution || execution.platform !== 'ios' || execution.taskStatus === 'cancelled' || execution.runStatus !== 'queued') return
    if (execution.taskId !== job.taskId || execution.runId !== job.runId || execution.deviceId !== job.deviceId) {
      this.database.failDeviceRun(job, 'IOS_XCODE_EXECUTION_IDENTITY_MISMATCH', '任务与设备运行身份不一致，未操作设备。')
      return
    }

    const controller = new AbortController()
    this.active.set(job.runId, { taskId: job.taskId, controller })
    let claim: IosExecutionLeaseClaim | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let stopController: AbortController | undefined
    let released = false
    try {
      this.check(job.taskId, controller.signal)
      const assertion = await this.bounded(() => this.adapter.prepare(execution, controller.signal), controller)
      this.check(job.taskId, controller.signal)
      claim = this.leases.acquireForInstallation(job.taskId, job.runId, `ios-xcode-${job.runId}-${this.now()}`,
        'ios-xcode-runner', assertion, this.leaseDurationMs).claim
      const admittedClaim = claim
      heartbeat = setInterval(() => {
        try {
          this.check(job.taskId, controller.signal)
          this.leases.renew(admittedClaim, this.leaseDurationMs)
        } catch (error) {
          const failure = new Error('IOS_XCODE_LEASE_RENEWAL_FAILED', { cause: error })
          controller.abort(failure)
          stopController?.abort(failure)
        }
      }, this.leaseRenewalIntervalMs)

      this.leases.transition(admittedClaim, 'installing')
      await this.bounded(() => this.adapter.install(admittedClaim, execution, controller.signal), controller)
      this.check(job.taskId, controller.signal)
      this.leases.recordInstallationCompleted(admittedClaim)
      const installed = await this.bounded(() => this.adapter.verifyInstalled(admittedClaim, execution, controller.signal), controller)
      this.check(job.taskId, controller.signal)
      // Both admissions are durable and tied to the same lease/fence. Install
      // success alone cannot authorize AFC, launch or SDK execution.
      this.leases.confirmInstalled(admittedClaim, installed)
      const stages = [
        ['transferring', this.adapter.transferVideos],
        ['launching', this.adapter.launch], ['executing', this.adapter.executeSdk], ['collecting', this.adapter.collectResults],
      ] as const
      for (const [phase, action] of stages) {
        this.check(job.taskId, controller.signal)
        this.leases.transition(admittedClaim, phase)
        await this.bounded(() => action.call(this.adapter, admittedClaim, execution, controller.signal), controller)
        this.check(job.taskId, controller.signal)
      }
      this.leases.transition(admittedClaim, 'releasing')
      stopController = new AbortController()
      const proof = await this.bounded(() => this.adapter.stopAndProveIdle(admittedClaim, execution, stopController!.signal), stopController)
      this.check(job.taskId, controller.signal)
      this.leases.release(admittedClaim, proof)
      released = true
      // A filesystem/host fence must outlive the physical idle proof and the
      // SQL release transaction. It is released only now, never on abort.
      await this.adapter.releasePhysicalFence?.(admittedClaim, execution)
      // Terminal result writes cannot invalidate the active lease while cleanup
      // still needs it. Stop renewal after release; finalization touches no phone.
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      this.check(job.taskId, controller.signal)
      await this.bounded(() => this.adapter.finalizeResults(admittedClaim, execution, controller.signal), controller)
      this.check(job.taskId, controller.signal)
      this.database.addLog(job.taskId, job.runId, 'iOS Xcode 工程结果已登记，已收到同一租约下的设备空闲证明（最终通过/失败以视频结果为准）。')
    } catch (error) {
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      const message = error instanceof Error ? error.message : String(error)
      if (claim && !released) {
        try {
          // The durable failure code is bounded, not arbitrary CLI stderr.
          this.leases.markRecoveryRequired(claim, /^IOS_XCODE_[A-Z_]+$/.test(message) && message.length <= 128 ? message : 'IOS_XCODE_RUN_FAILED')
        } catch (recoveryError) {
          this.database.addLog(job.taskId, job.runId, `iOS 执行失败且无法写入 recovery_required：${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`, 'error')
        }
      }
      if (!this.database.isCancelled(job.taskId)) {
        const code = ['IOS_XCODE_OPERATION_TIMEOUT', 'IOS_XCODE_LEASE_RENEWAL_FAILED', 'IOS_XCODE_EXECUTION_ABORTED'].includes(message) ? message : 'IOS_XCODE_RUN_FAILED'
        this.database.failDeviceRun(job, code, message)
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      this.active.delete(job.runId)
    }
  }
}
