import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DeviceRunExecution } from '../contracts.js'
import type { IosExecutionLeaseClaim } from './ios-task-execution-lease-store.js'
import type { IosXcodePreflight } from '../../ios/xcode-contract.js'
import type { SignedBuildEvidence } from '../../ios/signed-build.js'
import type { IosXcodeBuild } from '../../ios/xcode-contract.js'
import { XcodeConfigurationError } from '../../ios/xcode-catalog.js'
import { asString, asNumber, type Row } from './shared.js'

type PrivateResult = Pick<SignedBuildEvidence, 'runDirectory' | 'approvalSha256' | 'product'>

/** Owns build admission, fencing, terminal outcomes and public redaction in one transaction seam. */
export class IosXcodeBuildStore {
  constructor(private readonly db: DatabaseSync) {}
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = operation(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private event(id: string, type: string, at: string) {
    this.db.prepare('INSERT INTO ios_xcode_build_events(build_id, event_type, created_at) VALUES (?, ?, ?)').run(id, type, at)
  }
  replay(preparationId: string, requestId: string, specificationSha256: string) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_builds WHERE request_id = ?').get(requestId) as Row | undefined
    if (!row) return undefined
    if (row.preparation_id !== preparationId || row.specification_sha256 !== specificationSha256) throw new XcodeConfigurationError('IOS_BUILD_REQUEST_CONFLICT', '提交标识已用于其他准备记录或配置。', 409)
    return this.view(row)
  }
  create(preparationId: string, requestId: string, specificationSha256: string) {
    return this.transaction(() => {
      const replay = this.replay(preparationId, requestId, specificationSha256)
      if (replay) return { record: replay, created: false }
      const prep = this.db.prepare('SELECT status, specification_sha256 FROM ios_xcode_preparations WHERE id = ?').get(preparationId) as Row | undefined
      if (!prep) throw new XcodeConfigurationError('IOS_PREPARATION_NOT_FOUND', '准备记录不存在。', 404)
      if (prep.status !== 'awaiting_execution_gates') throw new XcodeConfigurationError('IOS_PREPARATION_NOT_ACTIVE', '准备记录已取消，不允许构建。', 409)
      if (prep.specification_sha256 !== specificationSha256) throw new XcodeConfigurationError('IOS_BUILD_CONFIGURATION_CHANGED', '配置摘要不匹配，请刷新准备记录。', 409)
      if (this.db.prepare("SELECT id FROM ios_xcode_builds WHERE status IN ('queued', 'running', 'cancel_requested') LIMIT 1").get()) throw new XcodeConfigurationError('IOS_BUILD_BUSY', '已有构建或未确认停止的遗留构建；禁止并发或自动重跑。', 409)
      if (this.db.prepare("SELECT id FROM ios_xcode_builds WHERE preparation_id = ? AND status = 'accepted'").get(preparationId)) throw new XcodeConfigurationError('IOS_BUILD_ALREADY_ACCEPTED', '本准备记录已存在验收产物，不重复构建。', 409)
      const id = `ios-build-${randomUUID()}`, at = new Date().toISOString()
      this.db.prepare("INSERT INTO ios_xcode_builds(id, preparation_id, request_id, specification_sha256, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)").run(id, preparationId, requestId, specificationSha256, at, at)
      this.event(id, 'build_requested', at)
      return { record: this.get(id)!, created: true }
    })
  }
  get(id: string) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_builds WHERE id = ?').get(id) as Row | undefined
    return row ? this.view(row) : undefined
  }
  latest(preparationId: string) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_builds WHERE preparation_id = ? ORDER BY rowid DESC LIMIT 1').get(preparationId) as Row | undefined
    return row ? this.view(row) : undefined
  }
  start(id: string) {
    return this.transaction(() => {
      const record = this.get(id)
      if (!record || record.status !== 'queued') return false
      const at = new Date().toISOString()
      const prep = this.db.prepare('SELECT status FROM ios_xcode_preparations WHERE id = ?').get(record.preparationId) as Row | undefined
      const cancelled = prep?.status !== 'awaiting_execution_gates'
      this.db.prepare('UPDATE ios_xcode_builds SET status = ?, updated_at = ? WHERE id = ?').run(cancelled ? 'cancelled' : 'running', at, id)
      this.event(id, cancelled ? 'build_cancelled' : 'build_started', at)
      return !cancelled
    })
  }
  cancel(id: string) {
    return this.transaction(() => {
      const record = this.get(id)
      if (!record) throw new XcodeConfigurationError('IOS_BUILD_NOT_FOUND', '构建记录不存在。', 404)
      if (record.status !== 'queued' && record.status !== 'running') return record
      const at = new Date().toISOString(), status = record.status === 'queued' ? 'cancelled' : 'cancel_requested'
      this.db.prepare('UPDATE ios_xcode_builds SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id)
      this.event(id, status === 'cancelled' ? 'build_cancelled' : 'build_cancel_requested', at)
      return this.get(id)!
    })
  }
  finish(id: string, outcome: 'accepted' | 'blocked', failureCode?: string, result?: PrivateResult) {
    return this.transaction(() => {
      const record = this.get(id)
      if (!record || (record.status !== 'running' && record.status !== 'cancel_requested')) return record
      const prep = this.db.prepare('SELECT status FROM ios_xcode_preparations WHERE id = ?').get(record.preparationId) as Row | undefined
      const status = record.status === 'cancel_requested' || prep?.status !== 'awaiting_execution_gates' ? 'cancelled' : outcome
      const at = new Date().toISOString()
      this.db.prepare('UPDATE ios_xcode_builds SET status = ?, updated_at = ?, failure_code = ?, private_result_json = ? WHERE id = ?')
        .run(status, at, status === 'blocked' ? failureCode ?? 'IOS_PLATFORM_BUILD_FAILED' : null, status === 'accepted' && result ? JSON.stringify(result) : null, id)
      this.event(id, `build_${status}`, at)
      return this.get(id)!
    })
  }
  /** Server-only evidence access; never included in public build/preparation DTOs. */
  acceptedProduct(id: string): PrivateResult | undefined {
    const row = this.db.prepare("SELECT private_result_json FROM ios_xcode_builds WHERE id = ? AND status = 'accepted'").get(id) as Row | undefined
    return row?.private_result_json ? JSON.parse(asString(row.private_result_json)) as PrivateResult : undefined
  }
  /** Private installation source: resolve the SAME formal task/run/lease all the
   * way back to its accepted build. This is identity validation, NOT a lease,
   * filesystem/signature check, or permission to touch a device. */
  acceptedExecutionProduct(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution) {
    const fail = (): never => { throw new XcodeConfigurationError('IOS_SIGNED_PRODUCT_SOURCE_MISMATCH', '正式任务、租约、验收构建或产物登记不匹配。', 409) }
    const row = this.db.prepare(`SELECT l.*, t.platform, t.execution_mode, t.apk_artifact_id,
      r.device_id AS run_device_id, d.serial, d.platform AS device_platform,
      p.specification_sha256 AS promotion_spec, p.product_sha256 AS promotion_product,
      prep.specification_json, prep.specification_sha256 AS preparation_spec, prep.status AS preparation_status,
      b.status AS build_status, b.specification_sha256 AS build_spec, b.private_result_json,
      product.artifact_id, product.product_sha256 AS accepted_sha,
      a.storage_path, a.sha256 AS artifact_sha, a.package_name, a.kind
      FROM ios_task_execution_leases l
      JOIN tasks t ON t.id = l.task_id
      JOIN device_runs r ON r.id = l.run_id AND r.task_id = t.id
      JOIN devices d ON d.id = r.device_id
      JOIN ios_xcode_task_promotions p ON p.task_id = t.id
      JOIN ios_xcode_preparations prep ON prep.id = p.preparation_id
      JOIN ios_xcode_builds b ON b.id = p.build_id AND b.preparation_id = prep.id
      JOIN ios_xcode_products product ON product.build_id = b.id
      JOIN artifacts a ON a.id = product.artifact_id
      WHERE l.lease_id = ?`).get(claim.leaseId) as Row | undefined
    if (!row) return fail()
    const values = { request_id: claim.requestId, task_id: claim.taskId, run_id: claim.runId, device_id: claim.deviceId,
      bundle_id: claim.bundleId, target_key: claim.targetKey, owner_id: claim.ownerId, fencing_token: claim.fencingToken,
      specification_sha256: claim.specificationSha256, product_sha256: claim.productSha256 }
    if (Object.entries(values).some(([key, value]) => row[key] !== value)
      || row.platform !== 'ios' || row.device_platform !== 'ios' || row.execution_mode !== 'xcode_project'
      || row.run_device_id !== claim.deviceId || row.apk_artifact_id !== row.artifact_id || row.kind !== 'ios_app'
      || row.preparation_status !== 'awaiting_execution_gates' || row.build_status !== 'accepted'
      || ['promotion_spec', 'preparation_spec', 'build_spec'].some(key => row[key] !== claim.specificationSha256)
      || ['promotion_product', 'accepted_sha', 'artifact_sha'].some(key => row[key] !== claim.productSha256)
      || execution.taskId !== claim.taskId || execution.runId !== claim.runId || execution.deviceId !== claim.deviceId
      || execution.platform !== 'ios' || execution.apkPath !== row.storage_path || execution.apkPackageName !== claim.bundleId
      || execution.deviceSerial.toUpperCase() !== asString(row.serial).toUpperCase()
      || createHash('sha256').update(asString(row.serial).toUpperCase()).digest('hex') !== claim.targetKey) return fail()
    const specification = JSON.parse(asString(row.specification_json)) as IosXcodePreflight['specification']
    const evidence = JSON.parse(asString(row.private_result_json)) as PrivateResult
    if (!evidence.product || !evidence.runDirectory || !evidence.approvalSha256
      || evidence.product.path !== row.storage_path || evidence.product.sha256 !== claim.productSha256
      || evidence.product.bundleId !== claim.bundleId || row.package_name !== claim.bundleId
      || specification.deviceId !== claim.deviceId || specification.build.bundleId !== claim.bundleId
      || createHash('sha256').update(JSON.stringify(specification)).digest('hex') !== claim.specificationSha256) return fail()
    return { ...evidence, product: evidence.product, runDirectory: evidence.runDirectory,
      approvalSha256: evidence.approvalSha256, specification, applicationArtifactId: asString(row.artifact_id), deviceSerial: asString(row.serial) }
  }
  private view(row: Row): IosXcodeBuild {
    const id = asString(row.id), result = row.private_result_json ? JSON.parse(asString(row.private_result_json)) as PrivateResult : undefined
    return {
      id, preparationId: asString(row.preparation_id), requestId: asString(row.request_id), specificationSha256: asString(row.specification_sha256),
      status: asString(row.status) as IosXcodeBuild['status'], createdAt: asString(row.created_at), updatedAt: asString(row.updated_at),
      ...(row.failure_code ? { failureCode: asString(row.failure_code) } : {}),
      ...(result?.product ? { productSha256: result.product.sha256, bundleId: result.product.bundleId } : {}),
      executionEnabled: false, installAuthorized: false,
      events: (this.db.prepare('SELECT sequence, event_type, created_at FROM ios_xcode_build_events WHERE build_id = ? ORDER BY sequence').all(id) as Row[])
        .map(event => ({ sequence: asNumber(event.sequence), type: asString(event.event_type), createdAt: asString(event.created_at) })),
    }
  }
}
