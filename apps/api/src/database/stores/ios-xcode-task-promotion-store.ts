import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { XcodeConfigurationError } from '../../ios/xcode-catalog.js'
import type { CreateIosXcodeTaskPromotion, IosXcodePreflight } from '../../ios/xcode-contract.js'
import type { SignedBuildEvidence } from '../../ios/signed-build.js'
import type { ArtifactStore } from './artifact-store.js'
import type { TaskStore } from './task-store.js'
import type { VideoExecutionStore } from './video-execution-store.js'
import { asString, type Row } from './shared.js'

type AcceptedProduct = NonNullable<SignedBuildEvidence['product']>

/** The single transaction seam for product registration + formal task aggregate + durable replay identity. */
export class IosXcodeTaskPromotionStore {
  constructor(private readonly db: DatabaseSync, private readonly artifacts: ArtifactStore, private readonly tasks: TaskStore, private readonly videos: VideoExecutionStore) {}

  taskId(preparationId: string) {
    const row = this.db.prepare('SELECT task_id FROM ios_xcode_task_promotions WHERE preparation_id = ?').get(preparationId) as Row | undefined
    return row ? asString(row.task_id) : undefined
  }
  replay(preparationId: string, buildId: string, command: CreateIosXcodeTaskPromotion) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_task_promotions WHERE request_id = ? OR preparation_id = ?').get(command.requestId, preparationId) as Row | undefined
    if (!row) return undefined
    if (row.preparation_id !== preparationId || row.build_id !== buildId || row.request_id !== command.requestId || row.specification_sha256 !== command.expectedSpecificationSha256 || row.product_sha256 !== command.expectedProductSha256) {
      throw new XcodeConfigurationError('IOS_PROMOTION_CONFLICT', '提交标识或准备记录已关联正式任务；请刷新核对，不重复创建。', 409)
    }
    const task = this.tasks.get(asString(row.task_id))
    if (!task) throw new XcodeConfigurationError('IOS_PROMOTED_TASK_DELETED', '正式任务已删除，保留晋级记录；不会重新创建或执行。', 409)
    return task
  }

  create(preparationId: string, buildId: string, command: CreateIosXcodeTaskPromotion, checkedProduct: AcceptedProduct) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const replay = this.replay(preparationId, buildId, command)
      if (replay) { this.db.exec('COMMIT'); return replay }
      const prep = this.db.prepare('SELECT * FROM ios_xcode_preparations WHERE id = ?').get(preparationId) as Row | undefined
      const build = this.db.prepare('SELECT * FROM ios_xcode_builds WHERE id = ?').get(buildId) as Row | undefined
      if (!prep || prep.status !== 'awaiting_execution_gates') throw new XcodeConfigurationError('IOS_PREPARATION_NOT_ACTIVE', '准备记录不存在或已取消，不创建正式任务。', 409)
      if (!build || build.preparation_id !== preparationId || build.status !== 'accepted' || build.specification_sha256 !== prep.specification_sha256 || prep.specification_sha256 !== command.expectedSpecificationSha256) throw new XcodeConfigurationError('IOS_PROMOTION_BUILD_MISMATCH', '已验收构建与准备配置不匹配。', 409)
      const evidence = JSON.parse(asString(build.private_result_json)) as { product?: AcceptedProduct }
      if (JSON.stringify(evidence.product) !== JSON.stringify(checkedProduct) || checkedProduct.sha256 !== command.expectedProductSha256) throw new XcodeConfigurationError('IOS_PROMOTION_PRODUCT_CHANGED', '验收产物登记已变化，不创建正式任务。', 409)
      const spec = JSON.parse(asString(prep.specification_json)) as IosXcodePreflight['specification']
      if (checkedProduct.bundleId !== spec.build.bundleId) throw new XcodeConfigurationError('IOS_PROMOTION_BUILD_MISMATCH', '产物应用身份与准备记录不匹配。', 409)
      const device = this.db.prepare('SELECT platform FROM devices WHERE id = ?').get(spec.deviceId) as Row | undefined
      if (!device || device.platform !== 'ios') throw new XcodeConfigurationError('IOS_PROMOTION_DEVICE_CHANGED', '准备记录的 iOS 设备已不存在或平台已变化。', 409)
      const inputVideos = this.tasks.resolveInputVideos({ videoArtifactIds: spec.videos.map(video => video.artifactId) })
      if (inputVideos.some((video, index) => video.sha256 !== spec.videos[index].sha256 || video.sizeBytes !== spec.videos[index].sizeBytes)) throw new XcodeConfigurationError('IOS_PROMOTION_VIDEO_CHANGED', '视频登记与准备快照不一致，请重新准备。', 409)
      const at = new Date().toISOString(), taskId = `task-${randomUUID()}`, runId = `run-${randomUUID()}`
      const app = this.artifacts.insert({ kind: 'ios_app', originalName: `${spec.template.id}.app`, mimeType: 'application/x-ios-app-directory', storagePath: checkedProduct.path, sizeBytes: checkedProduct.files.reduce((total, file) => total + file.sizeBytes, 0), sha256: checkedProduct.sha256, packageName: checkedProduct.bundleId })
      this.db.prepare('INSERT INTO ios_xcode_products(build_id, artifact_id, product_sha256, created_at) VALUES (?, ?, ?, ?)').run(buildId, app.id, app.sha256, at)
      // apk_artifact_id is the historical app reference column, NOT an assertion that this artifact is an IPA.
      this.db.prepare(`INSERT INTO tasks (id, name, platform, apk_artifact_id, video_artifact_id, execution_mode,
        xcode_scheme, xcode_configuration, connection_mode, timeout_seconds, status, progress, created_at, updated_at)
        VALUES (?, ?, 'ios', ?, ?, 'xcode_project', ?, ?, 'usb', 300, 'awaiting_gates', 0, ?, ?)`)
        .run(taskId, `iOS 工程测试 · ${spec.template.id}`, app.id, inputVideos[0].id, spec.build.scheme, spec.build.configuration, at, at)
      this.db.prepare("INSERT INTO device_runs(id, task_id, device_id, status, progress) VALUES (?, ?, ?, 'queued', 0)").run(runId, taskId, spec.deviceId)
      this.videos.createMatrix({ taskId, videos: inputVideos.map(video => ({ artifactId: video.id, displayName: video.originalName })), deviceRuns: [{ id: runId, deviceId: spec.deviceId }], createdAt: at })
      this.db.prepare('INSERT INTO ios_xcode_task_promotions(preparation_id, build_id, request_id, specification_sha256, product_sha256, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(preparationId, buildId, command.requestId, command.expectedSpecificationSha256, command.expectedProductSha256, taskId, at)
      const task = this.tasks.get(taskId)!
      this.db.exec('COMMIT'); return task
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
}
