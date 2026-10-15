import { createHash } from 'node:crypto'
import path from 'node:path'
import type { IosXcodeBuildStore } from '../database/stores/ios-xcode-build-store.js'
import type { IosXcodePreparationStore } from '../database/stores/ios-xcode-preparation-store.js'
import type { SignedBuildEvidence } from './signed-build.js'
import { XcodeConfigurationError } from './xcode-catalog.js'

export interface PlatformSignedBuilder { build(preparationId: string, signal?: AbortSignal): Promise<SignedBuildEvidence> }
const sha = /^[a-f0-9]{64}$/

/** HTTP -> durable build -> reviewed signer. Device queue/install/launch are intentionally not reachable. */
export class IosPlatformBuildService {
  private accepting = true
  private abandoned = false
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>()
  constructor(private readonly store: IosXcodeBuildStore, private readonly preparations: Pick<IosXcodePreparationStore, 'get'>, private readonly builder?: PlatformSignedBuilder) {}
  view(preparationId: string) { return { buildConfigured: !!this.builder, latestBuild: this.store.latest(preparationId) } }
  request(preparationId: string, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) this.invalid()
    const body = input as Record<string, unknown>
    if (Object.keys(body).length !== 2 || typeof body.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.requestId) || typeof body.expectedSpecificationSha256 !== 'string' || !sha.test(body.expectedSpecificationSha256)) this.invalid()
    const replay = this.store.replay(preparationId, body.requestId as string, body.expectedSpecificationSha256 as string)
    if (replay) return replay // Even after restart/disable/cancel: never execute a replay.
    if (!this.accepting) throw new XcodeConfigurationError('IOS_BUILD_SHUTTING_DOWN', '平台正在关闭，不接受构建。', 503)
    if (!this.builder) throw new XcodeConfigurationError('IOS_PLATFORM_BUILD_NOT_CONFIGURED', '管理员未配置平台签名构建审批，不会调用 Xcode 或访问钥匙串。', 503)
    const { record, created } = this.store.create(preparationId, body.requestId as string, body.expectedSpecificationSha256 as string)
    if (created) {
      const controller = new AbortController()
      const done = Promise.resolve().then(() => this.execute(record.id, preparationId, controller.signal)).finally(() => this.active.delete(record.id))
      this.active.set(record.id, { controller, done })
    }
    return record
  }
  get(preparationId: string, buildId: string) {
    const record = this.store.get(buildId)
    if (!record || record.preparationId !== preparationId) throw new XcodeConfigurationError('IOS_BUILD_NOT_FOUND', '构建记录不存在。', 404)
    return record
  }
  cancel(preparationId: string, buildId: string) {
    this.get(preparationId, buildId)
    try { return this.store.cancel(buildId) }
    finally { this.active.get(buildId)?.controller.abort() }
  }
  cancelPreparation(preparationId: string) {
    const record = this.store.latest(preparationId)
    if (record) this.cancel(preparationId, record.id)
  }
  async shutdown(timeoutMs = 5_000) {
    this.accepting = false
    let persistenceFailed = false
    for (const [id, job] of this.active) {
      try { this.store.cancel(id) }
      catch { persistenceFailed = true; this.abandoned = true }
      finally { job.controller.abort() }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const drained = await Promise.race([Promise.all([...this.active.values()].map(job => job.done)).then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })])
    if (timer) clearTimeout(timer)
    if (!drained) this.abandoned = true // Do not write after database close or turn an unconfirmed stop into success.
    return drained && !persistenceFailed
  }
  private invalid(): never { throw new XcodeConfigurationError('INVALID_IOS_BUILD_REQUEST', '仅接受 UUID 提交标识与配置摘要，不接受路径、签名身份或执行授权参数。') }
  private async execute(id: string, preparationId: string, signal: AbortSignal) {
    // Persistence failures retain the durable busy lane for manual reconciliation, never auto-retry.
    try {
      if (!this.store.start(id)) return
      const evidence = await this.builder!.build(preparationId, signal)
      if (this.abandoned) return
      const preparation = this.preparations.get(preparationId)
      const product = evidence.product
      const accepted = !signal.aborted && evidence.status === 'accepted' && evidence.schemaVersion === 1 && evidence.purpose === 'approved_ios_development_build'
        && evidence.preparationId === preparationId && evidence.specificationSha256 === preparation?.specificationSha256
        && evidence.executionEnabled === false && evidence.installAuthorized === false && evidence.signingPerformed && evidence.keychainAccessed
        && typeof evidence.approvalSha256 === 'string' && sha.test(evidence.approvalSha256)
        && !!product && product.bundleId === preparation?.specification.build.bundleId && path.isAbsolute(product.path)
        && sha.test(product.sha256) && sha.test(product.certificateSha256) && sha.test(product.profileSha256)
        && Array.isArray(product.files) && product.files.length > 0 && product.files.length <= 1024
        && createHash('sha256').update(JSON.stringify(product.files)).digest('hex') === product.sha256
      const failure = typeof evidence.failure?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(evidence.failure.code) ? evidence.failure.code : 'IOS_PLATFORM_BUILD_FAILED'
      this.store.finish(id, accepted ? 'accepted' : 'blocked', evidence.status === 'accepted' ? 'IOS_BUILD_EVIDENCE_MISMATCH' : failure,
        accepted ? { runDirectory: evidence.runDirectory, approvalSha256: evidence.approvalSha256, product } : undefined)
    } catch {
      if (!this.abandoned) {
        try { this.store.finish(id, 'blocked', 'IOS_PLATFORM_BUILD_FAILED') } catch { /* Retain unresolved lane; no late retry or installation. */ }
      }
    }
  }
}
