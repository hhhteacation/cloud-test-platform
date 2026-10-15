import { createHash } from 'node:crypto'
import path from 'node:path'
import type { IosXcodeBuildStore } from '../database/stores/ios-xcode-build-store.js'
import type { IosXcodeTaskPromotionStore } from '../database/stores/ios-xcode-task-promotion-store.js'
import { TaskStoreError } from '../database/stores/task-store.js'
import { XcodeConfigurationError } from './xcode-catalog.js'
import type { CreateIosXcodeTaskPromotion } from './xcode-contract.js'
import { checkedRoot } from './xcode-inputs.js'
import { inventoryBuildProduct } from './unsigned-build.js'

function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('outside root')
}
const sha = /^[a-f0-9]{64}$/
/** Server-owned root + accepted evidence only. No HTTP paths, device authorization, queue dispatch or re-signing. */
export class IosPlatformTaskPromotionService {
  constructor(private readonly promotions: IosXcodeTaskPromotionStore, private readonly builds: IosXcodeBuildStore, private readonly productsRoot?: string) {}
  view(preparationId: string) { return { promotionAvailable: !!this.productsRoot, promotedTaskId: this.promotions.taskId(preparationId) } }
  async request(preparationId: string, buildId: string, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) this.invalid()
    const body = input as Record<string, unknown>
    if (Object.keys(body).length !== 3 || typeof body.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.requestId) || typeof body.expectedSpecificationSha256 !== 'string' || !sha.test(body.expectedSpecificationSha256) || typeof body.expectedProductSha256 !== 'string' || !sha.test(body.expectedProductSha256)) this.invalid()
    const command = body as unknown as CreateIosXcodeTaskPromotion
    const replay = this.promotions.replay(preparationId, buildId, command)
    if (replay) return replay // Lost response/restart/disable/cancel never becomes a second task or install.
    if (!this.productsRoot) throw new XcodeConfigurationError('IOS_PROMOTION_NOT_CONFIGURED', '管理员尚未配置受控构建产物根目录。', 409)
    const build = this.builds.get(buildId), evidence = this.builds.acceptedProduct(buildId), product = evidence?.product
    if (!build || build.preparationId !== preparationId || build.status !== 'accepted' || build.specificationSha256 !== command.expectedSpecificationSha256 || !product || product.sha256 !== command.expectedProductSha256) throw new XcodeConfigurationError('IOS_PROMOTION_BUILD_MISMATCH', '必须使用本准备记录已验收且摘要匹配的签名构建。', 409)
    try {
      if (!evidence.runDirectory || !path.isAbsolute(this.productsRoot) || !path.isAbsolute(product.path) || !product.path.endsWith('.app')) throw new Error('invalid product root')
      await checkedRoot(this.productsRoot); within(this.productsRoot, evidence.runDirectory); await checkedRoot(evidence.runDirectory)
      within(evidence.runDirectory, product.path); await checkedRoot(product.path)
      // Re-read every signed file with bounded no-follow reads, including embedded profile/signature resources.
      const actual = await inventoryBuildProduct(product.path)
      if (!actual.length || JSON.stringify(actual) !== JSON.stringify(product.files) || createHash('sha256').update(JSON.stringify(actual)).digest('hex') !== product.sha256) throw new Error('product changed')
    } catch {
      throw new XcodeConfigurationError('IOS_PROMOTION_PRODUCT_CHANGED', '验收产物缺失、变化或目录不安全；未登记正式任务。', 409)
    }
    try { return this.promotions.create(preparationId, buildId, command, product) }
    catch (error) { if (error instanceof TaskStoreError) throw new XcodeConfigurationError(error.code, error.message, 409); throw error }
  }
  private invalid(): never { throw new XcodeConfigurationError('INVALID_IOS_PROMOTION_REQUEST', '仅接受 UUID 提交标识、配置和产物摘要；不接受路径、签名或执行授权。') }
}
