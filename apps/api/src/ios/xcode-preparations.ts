import type { IosPlatformTaskPromotionService } from './platform-task-promotion.js'
import { createHash } from 'node:crypto'
import type { IosXcodePreparationStore } from '../database/stores/ios-xcode-preparation-store.js'
import { IosXcodeCatalogService, XcodeConfigurationError } from './xcode-catalog.js'
import type { IosPlatformBuildService } from './platform-build.js'
import type { CreateIosXcodePreparation } from './xcode-contract.js'

/** Main application admission: pinned, rechecked input -> durable awaiting-gates record. No executor. */
export class IosXcodePreparationService {
  constructor(private readonly catalog: IosXcodeCatalogService, private readonly store: IosXcodePreparationStore, private readonly builds?: IosPlatformBuildService, private readonly promotions?: IosPlatformTaskPromotionService) {}

  async create(input: unknown) {
    const invalid = () => new XcodeConfigurationError('INVALID_IOS_PREPARATION', '仅接受校验过的模板、视频、设备 ID、配置摘要及 UUID 提交标识，不接受授权开关或签名参数。')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
    const body = input as Record<string, unknown>
    const fields = ['templateId', 'templateVersion', 'videoArtifactIds', 'deviceId', 'requestId', 'expectedSpecificationSha256']
    if (Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) throw invalid()
    if (typeof body.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.requestId) || typeof body.expectedSpecificationSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedSpecificationSha256)) throw invalid()
    for (const field of ['templateId', 'templateVersion', 'deviceId']) if (typeof body[field] !== 'string' || !(body[field] as string).trim() || (body[field] as string).length > 128) throw invalid()
    if (!Array.isArray(body.videoArtifactIds) || !body.videoArtifactIds.length || body.videoArtifactIds.length > 32 || body.videoArtifactIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 128) || new Set(body.videoArtifactIds).size !== body.videoArtifactIds.length) throw invalid()
    const command = body as unknown as CreateIosXcodePreparation
    const configuration = { templateId: command.templateId, templateVersion: command.templateVersion, videoArtifactIds: command.videoArtifactIds, deviceId: command.deviceId }
    const requestSha256 = createHash('sha256').update(JSON.stringify({ ...configuration, expectedSpecificationSha256: command.expectedSpecificationSha256 })).digest('hex')
    const replay = this.store.replay(command.requestId, requestSha256)
    if (replay) return this.enrich(replay) // Includes terminal cancellation; retry never revives the record.
    const checked = await this.catalog.preflight(configuration)
    if (checked.specificationSha256 !== command.expectedSpecificationSha256) throw new XcodeConfigurationError('IOS_PREPARATION_CONFIGURATION_CHANGED', '配置已变化，请重新校验；未创建准备记录。', 409)
    return this.enrich(this.store.create(command.requestId, requestSha256, checked))
  }

  list() { return this.store.list().map(record => this.enrich(record)) }
  get(id: string) {
    const result = this.store.get(id)
    if (!result) throw new XcodeConfigurationError('IOS_PREPARATION_NOT_FOUND', 'iOS 工程准备记录不存在。', 404)
    return this.enrich(result)
  }
  cancel(id: string) {
    const record = this.store.cancel(id)
    this.builds?.cancelPreparation(id)
    return this.enrich(record)
  }
  private enrich(record: ReturnType<IosXcodePreparationStore['create']>) {
    return { ...record, ...(this.builds?.view(record.id) ?? {}), ...(this.promotions?.view(record.id) ?? {}) }
  }
}
