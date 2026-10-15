import { randomUUID } from 'node:crypto'
import type { IosTaskDeviceCheckStore } from '../database/stores/ios-task-device-check-store.js'
import type { IosDeviceReadinessObservation } from './device-readiness.js'
import { XcodeConfigurationError } from './xcode-catalog.js'

export type IosTaskObserver = (target: { readonly udid: string; readonly bundleId: string }, signal: AbortSignal) => Promise<IosDeviceReadinessObservation>
/** Explicit page-driven observation only; no install, launch, activation, queue dispatch or trust bypass. */
export class IosPlatformDeviceCheckService {
  private readonly ownerId = randomUUID()
  private readonly active = new Map<string, { controller: AbortController; operation: Promise<void> }>()
  private closing = false
  private writesAllowed = true
  constructor(private readonly store: IosTaskDeviceCheckStore, private readonly observer: IosTaskObserver) {}
  latest(taskId: string) { return this.store.latest(taskId) }
  request(taskId: string, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) this.invalid()
    const body = input as Record<string, unknown>
    if (Object.keys(body).length !== 1 || typeof body.requestId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.requestId)) this.invalid()
    if (this.closing) throw new XcodeConfigurationError('IOS_CHECK_SERVICE_CLOSING', '服务正在关闭，暂不接受设备检查。', 503)
    const { record, claim } = this.store.begin(taskId, (body.requestId as string).toLowerCase(), this.ownerId)
    if (!claim) return record // UUID replay never calls an observer again.
    Object.freeze(claim.target); Object.freeze(claim)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 90_000)
    timer.unref()
    const operation = Promise.resolve().then(async () => {
      let observation: IosDeviceReadinessObservation | undefined, failureCode: string | undefined
      try {
        if (controller.signal.aborted) throw new Error('aborted')
        observation = await this.observer(claim.target, controller.signal)
        if (controller.signal.aborted) failureCode = 'IOS_CHECK_ABORTED'
      } catch { failureCode = controller.signal.aborted ? 'IOS_CHECK_ABORTED' : 'IOS_CHECK_OBSERVATION_FAILED' }
      // Never use a timeout race to pretend a hanging command is idle. Retain reservation on lost ownership/storage.
      if (this.writesAllowed) this.store.settle(claim, observation, failureCode)
    }).catch(() => { /* Fail closed: persisted checking + reservation exposes recoveryRequired after deadline. */ })
      .finally(() => { clearTimeout(timer); this.active.delete(claim.id) })
    this.active.set(claim.id, { controller, operation })
    return record
  }
  async close(budgetMs = 3_000) {
    this.closing = true
    for (const entry of this.active.values()) entry.controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([Promise.all([...this.active.values()].map(entry => entry.operation)), new Promise<void>(resolve => { timer = setTimeout(resolve, budgetMs) })])
    } finally { if (timer) clearTimeout(timer); this.writesAllowed = false }
    // Unsettled observers retain durable reservations across restart. No late writes into a closed database.
    return this.active.size === 0
  }
  private invalid(): never { throw new XcodeConfigurationError('INVALID_IOS_DEVICE_CHECK', '仅接受 UUID 提交标识；设备、App 与权限不能由浏览器指定。') }
}
