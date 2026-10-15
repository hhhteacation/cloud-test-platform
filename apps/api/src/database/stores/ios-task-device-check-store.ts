import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { XcodeConfigurationError } from '../../ios/xcode-catalog.js'
import { IOS_DEVICE_UNKNOWN_CHECKS, type IosTaskDeviceCheck } from '../../ios/platform-device-check-contract.js'
import type { IosDeviceReadinessObservation } from '../../ios/device-readiness.js'
import type { IosXcodePreflight } from '../../ios/xcode-contract.js'
import { asString, type Row } from './shared.js'

export interface IosDeviceCheckClaim {
  id: string; taskId: string; deviceId: string; ownerId: string; fencingToken: number
  specificationSha256: string; productSha256: string; targetKey: string
  target: { udid: string; bundleId: string }; deadlineAt: string
}
const key = (udid: string) => createHash('sha256').update(udid.toUpperCase()).digest('hex')
const knownBlockers = new Set(['PAIRING_NOT_CONFIRMED', 'DEVELOPER_MODE_NOT_CONFIRMED', 'WIRED_CONNECTION_NOT_CONFIRMED',
  'DEVICE_TUNNEL_NOT_CONFIRMED', 'DDI_NOT_CONFIRMED', 'DEVICE_BOOT_NOT_CONFIRMED', 'DEMO_APP_NOT_INSTALLED',
  'DEVICE_IDENTITY_MISMATCH', 'DEVICE_CHANGED_DURING_OBSERVATION', 'DEVICE_OBSERVATION_FAILED',
  'STAGE_DEVICE_BEFORE', 'STAGE_APPLICATION', 'STAGE_DEVICE_AFTER'])
function validObservation(value: IosDeviceReadinessObservation, claim: IosDeviceCheckClaim, now: string) {
  // Types are not runtime validation. Reject malformed/oversized/private data before persisting a public DTO.
  if (!value || typeof value !== 'object' || !value.target || typeof value.target !== 'object'
    || value.target.udid !== claim.target.udid || value.target.bundleId !== claim.target.bundleId
    || value.executionEnabled !== false || value.installAuthorized !== false
    || typeof value.observedAt !== 'string'
    || !['observation_failed', 'device_blocked', 'app_missing', 'prerequisites_observed'].includes(value.status)
    || !Array.isArray(value.blockers) || value.blockers.length > 10
    || value.blockers.some(code => typeof code !== 'string' || !knownBlockers.has(code))
    || (value.device !== undefined && (!value.device || typeof value.device !== 'object'
      || ['identifier', 'name', 'model', 'osVersion', 'pairing', 'developerMode', 'transport', 'tunnel']
        .some(key => typeof value.device?.[key as keyof NonNullable<typeof value.device>] !== 'string'
          || (value.device?.[key as keyof NonNullable<typeof value.device>] as string).length < 1
          || (value.device?.[key as keyof NonNullable<typeof value.device>] as string).length > 512)
      || typeof value.device.ddiAvailable !== 'boolean'))
    || (value.app !== undefined && (!value.app || typeof value.app.installed !== 'boolean'
      || (value.app.version !== undefined && (typeof value.app.version !== 'string' || value.app.version.length > 128))
      || (value.app.bundleVersion !== undefined && (typeof value.app.bundleVersion !== 'string' || value.app.bundleVersion.length > 128))))) return false
  const age = Date.parse(now) - Date.parse(value.observedAt)
  if (!Number.isFinite(age) || age < 0 || age > 5_000 || new Date(value.observedAt).toISOString() !== value.observedAt) return false
  if (value.status === 'prerequisites_observed') return value.blockers.length === 0 && value.app?.installed === true
  if (value.status === 'app_missing') return value.app?.installed === false && value.blockers.includes('DEMO_APP_NOT_INSTALLED')
  return value.blockers.length > 0
}
function error(code: string, message: string, status = 409): never { throw new XcodeConfigurationError(code, message, status) }

/** SQL-owned probe fencing. Expiry/restart is never proof of physical idle; no automatic takeover. */
export class IosTaskDeviceCheckStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => string = () => new Date().toISOString()) {}
  private transaction<T>(action: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = action(); this.db.exec('COMMIT'); return value }
    catch (err) { this.db.exec('ROLLBACK'); throw err }
  }
  private target(taskId: string) {
    const row = this.db.prepare(`SELECT t.status, t.platform, t.execution_mode, t.apk_artifact_id,
      p.specification_sha256, p.product_sha256, p.preparation_id, p.build_id,
      prep.specification_json, prep.status AS preparation_status,
      build.status AS build_status, product.artifact_id, product.product_sha256 AS accepted_sha256
      FROM tasks t JOIN ios_xcode_task_promotions p ON p.task_id = t.id
      JOIN ios_xcode_preparations prep ON prep.id = p.preparation_id
      JOIN ios_xcode_builds build ON build.id = p.build_id
      JOIN ios_xcode_products product ON product.build_id = p.build_id WHERE t.id = ?`).get(taskId) as Row | undefined
    if (!row) error('IOS_CHECK_TASK_NOT_FOUND', '工程正式任务不存在或尚未登记。', 404)
    if (row.platform !== 'ios' || row.execution_mode !== 'xcode_project' || row.status !== 'awaiting_gates'
      || row.preparation_status !== 'awaiting_execution_gates' || row.build_status !== 'accepted'
      || row.apk_artifact_id !== row.artifact_id || row.product_sha256 !== row.accepted_sha256) error('IOS_CHECK_TASK_NOT_ACTIVE', '只能检查已登记且等待门禁的工程任务。')
    const spec = JSON.parse(asString(row.specification_json)) as IosXcodePreflight['specification']
    const device = this.db.prepare('SELECT serial, platform, eligible FROM devices WHERE id = ?').get(spec.deviceId) as Row | undefined
    if (!device || device.platform !== 'ios' || !device.eligible
      || !/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(asString(device.serial))) error('IOS_CHECK_TARGET_UNAVAILABLE', '目标 iPhone 身份无效或不可用，不查询设备。')
    const runs = this.db.prepare('SELECT device_id FROM device_runs WHERE task_id = ?').all(taskId)
    if (runs.length !== 1 || runs[0]?.device_id !== spec.deviceId) error('IOS_CHECK_TARGET_CHANGED', '任务设备矩阵与准备快照不一致。')
    return { row, deviceId: spec.deviceId, target: { udid: asString(device.serial), bundleId: spec.build.bundleId }, targetKey: key(asString(device.serial)) }
  }
  latest(taskId: string): IosTaskDeviceCheck | null {
    const task = this.db.prepare('SELECT platform, execution_mode FROM tasks WHERE id = ?').get(taskId)
    if (!task || task.platform !== 'ios' || task.execution_mode !== 'xcode_project') error('IOS_CHECK_TASK_NOT_FOUND', '工程正式任务不存在。', 404)
    const row = this.db.prepare('SELECT * FROM ios_task_device_checks WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(taskId) as Row | undefined
    return row ? this.view(row) : null
  }
  private view(row: Row): IosTaskDeviceCheck {
    const reservation = this.db.prepare('SELECT check_id FROM ios_device_probe_reservations WHERE check_id = ?').get(asString(row.id))
    return { id: asString(row.id), taskId: asString(row.task_id), deviceId: asString(row.device_id), status: asString(row.status) as IosTaskDeviceCheck['status'],
      createdAt: asString(row.created_at), ...(row.finished_at ? { finishedAt: asString(row.finished_at) } : {}),
      reservationHeld: !!reservation, recoveryRequired: !!reservation && Date.parse(this.now()) >= Date.parse(asString(row.deadline_at)),
      ...(row.failure_code ? { failureCode: asString(row.failure_code) } : {}),
      ...(row.observation_json ? { observation: (() => {
        const stored = JSON.parse(asString(row.observation_json)) as Record<string, unknown>
        const device = stored.device && typeof stored.device === 'object' ? { ...(stored.device as Record<string, unknown>) } : undefined
        // The persisted evidence retains the host-observed identifier for
        // server-side binding, but the browser DTO never leaks a raw UDID.
        if (device) delete device.identifier
        return { ...stored, ...(device ? { device } : {}) } as IosTaskDeviceCheck['observation']
      })() } : {}),
      unknownChecks: [...IOS_DEVICE_UNKNOWN_CHECKS], executionEnabled: false, installAuthorized: false }
  }
  begin(taskId: string, requestId: string, ownerId: string): { record: IosTaskDeviceCheck; claim?: IosDeviceCheckClaim } {
    return this.transaction(() => {
      const replay = this.db.prepare('SELECT * FROM ios_task_device_checks WHERE request_id = ?').get(requestId) as Row | undefined
      if (replay) {
        if (replay.task_id !== taskId) error('IOS_CHECK_REQUEST_CONFLICT', '提交标识已用于其他任务。')
        this.latest(taskId) // Deleted tasks must never resurrect a probe.
        return { record: this.view(replay) }
      }
      const bound = this.target(taskId)
      if (this.db.prepare('SELECT check_id FROM ios_device_probe_reservations WHERE target_key = ?').get(bound.targetKey)) error('IOS_DEVICE_PROBE_RESERVED', '该 iPhone 检查仍占用预约；超时或服务重启不能自动视为空闲。')
      if (this.db.prepare(`SELECT r.id FROM device_runs r JOIN tasks t ON t.id = r.task_id
        JOIN devices d ON d.id = r.device_id WHERE upper(d.serial) = upper(?)
        AND t.status IN ('queued','running') AND r.status IN ('queued','running') LIMIT 1`).get(bound.target.udid)) error('IOS_DEVICE_TASK_BUSY', '目标设备已有排队或运行任务，暂不检查。')
      const now = this.now(), deadlineAt = new Date(Date.parse(now) + 90_000).toISOString(), id = `ios-check-${randomUUID()}`
      const old = this.db.prepare('SELECT token FROM ios_device_probe_fences WHERE target_key = ?').get(bound.targetKey)
      const fencingToken = Number(old?.token ?? 0) + 1
      if (!Number.isSafeInteger(fencingToken)) error('IOS_CHECK_FENCE_EXHAUSTED', '检查预约序号不可用。')
      this.db.prepare('INSERT INTO ios_device_probe_fences(target_key,token) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET token=excluded.token').run(bound.targetKey, fencingToken)
      this.db.prepare(`INSERT INTO ios_task_device_checks(id,request_id,task_id,device_id,target_key,owner_id,fencing_token,
        specification_sha256,product_sha256,status,created_at,deadline_at) VALUES (?,?,?,?,?,?,?,?,?,'checking',?,?)`)
        .run(id, requestId, taskId, bound.deviceId, bound.targetKey, ownerId, fencingToken, asString(bound.row.specification_sha256), asString(bound.row.product_sha256), now, deadlineAt)
      this.db.prepare('INSERT INTO ios_device_probe_reservations(target_key,check_id,owner_id,fencing_token,deadline_at) VALUES (?,?,?,?,?)').run(bound.targetKey, id, ownerId, fencingToken, deadlineAt)
      const claim = { id, taskId, deviceId: bound.deviceId, target: bound.target, targetKey: bound.targetKey, ownerId, fencingToken,
        specificationSha256: asString(bound.row.specification_sha256), productSha256: asString(bound.row.product_sha256), deadlineAt }
      return { record: this.latest(taskId)!, claim }
    })
  }
  /** Called only after the observer promise (including all child processes) actually settles. */
  settle(claim: IosDeviceCheckClaim, observation?: IosDeviceReadinessObservation, failureCode?: string) {
    return this.transaction(() => {
      const lease = this.db.prepare('SELECT * FROM ios_device_probe_reservations WHERE target_key = ?').get(claim.targetKey) as Row | undefined
      if (!lease || lease.check_id !== claim.id || lease.owner_id !== claim.ownerId || Number(lease.fencing_token) !== claim.fencingToken) error('IOS_CHECK_FENCE_MISMATCH', '检查预约已失效，不保存结果或释放其他预约。')
      let status: IosTaskDeviceCheck['status'] = 'blocked'
      const now = this.now()
      const task = this.db.prepare('SELECT status FROM tasks WHERE id = ?').get(claim.taskId)
      if (!task || task.status === 'cancelled') { status = 'cancelled'; failureCode = 'IOS_CHECK_TASK_CANCELLED' }
      else {
        try {
          const current = this.target(claim.taskId)
          if (current.targetKey !== claim.targetKey || current.target.udid !== claim.target.udid || current.target.bundleId !== claim.target.bundleId
            || current.row.specification_sha256 !== claim.specificationSha256 || current.row.product_sha256 !== claim.productSha256) failureCode = 'IOS_CHECK_TARGET_CHANGED'
        } catch { failureCode = 'IOS_CHECK_TARGET_CHANGED' }
        if (Date.parse(now) >= Date.parse(claim.deadlineAt)) failureCode = 'IOS_CHECK_DEADLINE_EXCEEDED'
        if (!failureCode && observation) {
          if (!validObservation(observation, claim, now)) failureCode = 'IOS_CHECK_OBSERVATION_INVALID'
          else status = observation.status === 'prerequisites_observed' ? 'observed' : 'blocked'
        }
      }
      // Persist only the bounded fields emitted by our host observer. This is
      // evidence of what was observed, not an execution/trust authorization.
      const publicObservation = !failureCode && observation ? { status: observation.status, observedAt: observation.observedAt,
        blockers: observation.blockers,
        ...(observation.device ? { device: structuredClone(observation.device) } : {}),
        ...(observation.app ? { appInstalled: observation.app.installed,
          ...(observation.app.version ? { app: { version: observation.app.version,
            ...(observation.app.bundleVersion ? { bundleVersion: observation.app.bundleVersion } : {}) } } : {}) } : {}) } : undefined
      this.db.prepare('UPDATE ios_task_device_checks SET status=?,finished_at=?,failure_code=?,observation_json=? WHERE id=? AND status=\'checking\'')
        .run(status, now, failureCode ?? null, publicObservation ? JSON.stringify(publicObservation) : null, claim.id)
      this.db.prepare('DELETE FROM ios_device_probe_reservations WHERE target_key=? AND check_id=? AND owner_id=? AND fencing_token=?').run(claim.targetKey, claim.id, claim.ownerId, claim.fencingToken)
      return this.view(this.db.prepare('SELECT * FROM ios_task_device_checks WHERE id=?').get(claim.id) as Row) // Deleted tasks retain audit; physical settlement must still release the probe.
    })
  }
}
