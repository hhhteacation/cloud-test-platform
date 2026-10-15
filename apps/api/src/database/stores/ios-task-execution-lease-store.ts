import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { XcodeConfigurationError } from '../../ios/xcode-catalog.js'
import type { IosXcodePreflight } from '../../ios/xcode-contract.js'
import { asNumber, asString, type Row } from './shared.js'

export const IOS_EXECUTION_PHASES = [
  'reserved', 'installing', 'transferring', 'launching', 'executing',
  'collecting', 'releasing', 'recovery_required', 'released',
] as const
export type IosExecutionPhase = typeof IOS_EXECUTION_PHASES[number]

type ActivePhase = Exclude<IosExecutionPhase, 'released'>

export const IOS_REQUIRED_EXECUTION_GATES = [
  'pairingConfirmed',
  'developerModeConfirmed',
  'deviceTunnelConfirmed',
  'ddiConfirmed',
  'screenUnlocked',
  'appInstalled',
  'developerTrustConfirmed',
  'afcAccessConfirmed',
  'applicationIdentityConfirmed',
  'exclusiveOwnershipConfirmed',
] as const

export type IosExecutionGateKey = typeof IOS_REQUIRED_EXECUTION_GATES[number]

export interface IosExecutionGateAssertion {
  checkId: string
  target: { udid: string; bundleId: string }
  specificationSha256: string
  productSha256: string
  observedAt: string
  gates: Record<IosExecutionGateKey, boolean>
}

export const IOS_REQUIRED_INSTALLATION_GATES = [
  'pairingConfirmed', 'developerModeConfirmed', 'deviceTunnelConfirmed',
  'ddiConfirmed', 'screenUnlocked', 'exclusiveOwnershipConfirmed',
] as const satisfies readonly IosExecutionGateKey[]

export interface IosInstallationGateAssertion extends Omit<IosExecutionGateAssertion, 'gates'> {
  gates: Record<typeof IOS_REQUIRED_INSTALLATION_GATES[number], boolean> & Partial<Record<IosExecutionGateKey, boolean>>
}

/** Fresh host observation made AFTER install has settled, under this lease. */
export interface IosInstalledGateAssertion extends IosExecutionGateAssertion {
  leaseId: string
  fencingToken: number
}

export interface IosExecutionIdleProof {
  leaseId: string
  fencingToken: number
  target: { udid: string; bundleId: string }
  noActiveOperations: boolean
  observedAt: string
}

export interface IosExecutionLeaseClaim {
  leaseId: string
  requestId: string
  taskId: string
  runId: string
  deviceId: string
  bundleId: string
  targetKey: string
  ownerId: string
  fencingToken: number
  specificationSha256: string
  productSha256: string
  leaseDeadlineAt: string
}

export interface IosTaskExecutionLease {
  leaseId: string
  requestId: string
  taskId: string
  runId: string
  deviceId: string
  bundleId: string
  targetKey: string
  ownerId: string
  fencingToken: number
  specificationSha256: string
  productSha256: string
  phase: IosExecutionPhase
  leaseDeadlineAt: string
  createdAt: string
  updatedAt: string
  releasedAt?: string
  recoveryRequired: boolean
  failureCode?: string
  events: Array<{ sequence: number; type: string; phase: IosExecutionPhase; createdAt: string; detail?: string }>
}

const targetKey = (udid: string) => createHash('sha256').update(udid.toUpperCase()).digest('hex')
const sha256 = /^[a-f0-9]{64}$/i
const udid = /^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/
const forwardPhase: Record<ActivePhase, ActivePhase[]> = {
  reserved: ['installing', 'recovery_required'],
  installing: ['transferring', 'recovery_required'],
  transferring: ['launching', 'recovery_required'],
  launching: ['executing', 'recovery_required'],
  executing: ['collecting', 'recovery_required'],
  collecting: ['releasing', 'recovery_required'],
  releasing: ['recovery_required'],
  recovery_required: [],
}

function fail(code: string, message: string, status = 409): never {
  throw new XcodeConfigurationError(code, message, status)
}

function iso(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function assertFresh(value: string, now: string, maxAgeMs = 5_000) {
  if (!iso(value) || !iso(now)) return false
  const age = Date.parse(now) - Date.parse(value)
  return Number.isFinite(age) && age >= 0 && age <= maxAgeMs
}

/**
 * Owns the durable execution lease only. It does not build, install, launch,
 * transfer media, or infer Developer Trust from a UI action.
 */
export class IosTaskExecutionLeaseStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => string = () => new Date().toISOString()) {}

  private transaction<T>(action: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private target(taskId: string, runId: string) {
    const row = this.db.prepare(`
      SELECT t.id AS task_id, t.status AS task_status, t.platform, t.execution_mode, t.apk_artifact_id,
        r.status AS run_status, r.device_id,
        p.specification_sha256, p.product_sha256,
        prep.specification_json, prep.status AS preparation_status,
        build.status AS build_status, product.artifact_id, product.product_sha256 AS accepted_sha256,
        artifact.package_name AS artifact_bundle_id,
        d.serial, d.platform AS device_platform, d.eligible
      FROM tasks t
      JOIN device_runs r ON r.task_id = t.id
      JOIN ios_xcode_task_promotions p ON p.task_id = t.id
      JOIN ios_xcode_preparations prep ON prep.id = p.preparation_id
      JOIN ios_xcode_builds build ON build.id = p.build_id
      JOIN ios_xcode_products product ON product.build_id = p.build_id
      JOIN artifacts artifact ON artifact.id = product.artifact_id
      JOIN devices d ON d.id = r.device_id
      WHERE t.id = ? AND r.id = ?
    `).get(taskId, runId) as Row | undefined
    if (!row) fail('IOS_EXECUTION_TASK_NOT_FOUND', '工程正式任务或设备运行记录不存在。', 404)
    if (row.platform !== 'ios' || row.execution_mode !== 'xcode_project'
      || !['queued', 'running'].includes(asString(row.task_status))
      || !['queued', 'running'].includes(asString(row.run_status))) {
      fail('IOS_EXECUTION_TASK_NOT_ACTIVE', '工程任务尚未通过正式执行门禁，不能获取执行租约。')
    }
    if (row.preparation_status !== 'awaiting_execution_gates' || row.build_status !== 'accepted'
      || row.apk_artifact_id !== row.artifact_id || row.product_sha256 !== row.accepted_sha256) {
      fail('IOS_EXECUTION_SNAPSHOT_INVALID', '工程构建或任务快照已变化，不能获取执行租约。')
    }
    const spec = JSON.parse(asString(row.specification_json)) as IosXcodePreflight['specification']
    if (asString(row.artifact_bundle_id) !== spec.build.bundleId) fail('IOS_EXECUTION_SNAPSHOT_INVALID', '已验收产物的 Bundle ID 与工程快照不一致。')
    const serial = asString(row.serial)
    if (row.device_platform !== 'ios' || !row.eligible || !udid.test(serial) || row.device_id !== spec.deviceId) {
      fail('IOS_EXECUTION_TARGET_INVALID', '正式任务的 iOS 设备身份不可用，未操作设备。')
    }
    return {
      row,
      spec,
      deviceId: asString(row.device_id),
      target: { udid: serial, bundleId: spec.build.bundleId },
      targetKey: targetKey(serial),
      specificationSha256: asString(row.specification_sha256),
      productSha256: asString(row.product_sha256),
    }
  }

  private claim(row: Row): IosExecutionLeaseClaim {
    return {
      leaseId: asString(row.lease_id), requestId: asString(row.request_id), taskId: asString(row.task_id),
      runId: asString(row.run_id), deviceId: asString(row.device_id), bundleId: asString(row.bundle_id), targetKey: asString(row.target_key),
      ownerId: asString(row.owner_id), fencingToken: asNumber(row.fencing_token),
      specificationSha256: asString(row.specification_sha256), productSha256: asString(row.product_sha256),
      leaseDeadlineAt: asString(row.lease_deadline_at),
    }
  }

  private validateAssertion(assertion: IosExecutionGateAssertion, bound: ReturnType<IosTaskExecutionLeaseStore['target']>, now: string) {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.checkId !== 'string'
      || !assertion.target || typeof assertion.target.udid !== 'string' || typeof assertion.target.bundleId !== 'string'
      || assertion.target.udid !== bound.target.udid || assertion.target.bundleId !== bound.target.bundleId
      || assertion.specificationSha256 !== bound.specificationSha256 || assertion.productSha256 !== bound.productSha256
      || !assertFresh(assertion.observedAt, now)
      || !assertion.gates || typeof assertion.gates !== 'object'
      || IOS_REQUIRED_EXECUTION_GATES.some(gate => assertion.gates[gate] !== true)) {
      fail('IOS_EXECUTION_GATES_NOT_CONFIRMED', '未收到可信适配器对全部 iOS 执行门禁的确认；不获取租约。')
    }
    const check = this.db.prepare(`
      SELECT status, task_id, device_id, observation_json
      FROM ios_task_device_checks WHERE id = ?
    `).get(assertion.checkId) as Row | undefined
    if (!check || check.task_id !== bound.row.task_id || check.device_id !== bound.deviceId || check.status !== 'observed') {
      fail('IOS_EXECUTION_CHECK_NOT_OBSERVED', '设备检查记录不存在或不是可用的观测记录。')
    }
    let observation: { appInstalled?: boolean } | undefined
    try { observation = JSON.parse(asString(check.observation_json)) as { appInstalled?: boolean } } catch { /* fail below */ }
    if (observation?.appInstalled !== true) fail('IOS_EXECUTION_APP_NOT_CONFIRMED', '设备检查没有确认目标 Demo 已安装。')
    if (this.db.prepare('SELECT 1 FROM ios_device_probe_reservations WHERE target_key = ?').get(bound.targetKey)) {
      fail('IOS_EXECUTION_PROBE_RESERVED', '设备检查预约仍在占用目标 iPhone，不能转入执行。')
    }
  }

  private admissionsConfigured() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ios_task_execution_admissions'").get()
  }

  private admissionRow(leaseId: string): Row | undefined {
    const admission = this.admissionsConfigured()
      ? this.db.prepare('SELECT * FROM ios_task_execution_admissions WHERE lease_id = ?').get(leaseId) as Row | undefined
      : undefined
    const installationLease = this.db.prepare(`SELECT 1 FROM ios_task_execution_lease_events
      WHERE lease_id = ? AND event_type = 'acquired' AND detail = 'installation_admission_required'`).get(leaseId)
    if (installationLease && !admission) fail('IOS_INSTALLATION_ADMISSION_NOT_CONFIGURED', '安装准入记录不可用，禁止继续操作设备。')
    return admission
  }

  private validateInstallationAssertion(assertion: IosInstallationGateAssertion,
    bound: ReturnType<IosTaskExecutionLeaseStore['target']>, now: string) {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.checkId !== 'string'
      || assertion.target?.udid !== bound.target.udid || assertion.target?.bundleId !== bound.target.bundleId
      || assertion.specificationSha256 !== bound.specificationSha256 || assertion.productSha256 !== bound.productSha256
      || !assertFresh(assertion.observedAt, now) || !assertion.gates
      || IOS_REQUIRED_INSTALLATION_GATES.some(gate => assertion.gates[gate] !== true)) {
      fail('IOS_INSTALLATION_GATES_NOT_CONFIRMED', '未确认新鲜、可信的安装前门禁，不获取安装租约。')
    }
    const check = this.db.prepare('SELECT * FROM ios_task_device_checks WHERE id = ?').get(assertion.checkId) as Row | undefined
    if (!check || check.task_id !== bound.row.task_id || check.device_id !== bound.deviceId
      || check.target_key !== bound.targetKey || check.specification_sha256 !== bound.specificationSha256
      || check.product_sha256 !== bound.productSha256 || check.failure_code != null
      || !assertFresh(asString(check.finished_at), now)) {
      fail('IOS_INSTALLATION_CHECK_NOT_USABLE', '安装前检查身份、快照或完成时间不匹配。')
    }
    let observation: { status?: string; observedAt?: string; appInstalled?: boolean; blockers?: unknown } | undefined
    try { observation = JSON.parse(asString(check.observation_json)) as typeof observation } catch { /* fail below */ }
    const blockers = observation?.blockers
    const installed = check.status === 'observed' && observation?.status === 'prerequisites_observed'
      && observation.appInstalled === true && Array.isArray(blockers) && blockers.length === 0
    const missingOnly = check.status === 'blocked' && observation?.status === 'app_missing'
      && observation.appInstalled === false && Array.isArray(blockers) && blockers.length === 1
      && blockers[0] === 'DEMO_APP_NOT_INSTALLED'
    if ((!installed && !missingOnly) || !assertFresh(observation?.observedAt ?? '', now)) {
      fail('IOS_INSTALLATION_CHECK_NOT_USABLE', '只允许基础前置条件已观测或仅缺少目标 Demo 的检查记录。')
    }
    if (this.db.prepare('SELECT 1 FROM ios_device_probe_reservations WHERE target_key = ?').get(bound.targetKey)) {
      fail('IOS_EXECUTION_PROBE_RESERVED', '设备检查预约尚未结束，禁止获取安装租约。')
    }
  }

  private assertAdmissionAllows(leaseId: string, phase: IosExecutionPhase) {
    const admission = this.admissionRow(leaseId)
    if (admission?.stage === 'installation' && !['reserved', 'installing', 'recovery_required', 'released'].includes(phase)) {
      fail('IOS_EXECUTION_INSTALLATION_ONLY', '安装租约尚未收到同一租约下的安装后门禁确认，禁止传视频、启动或执行 SDK。')
    }
  }

  private view(row: Row): IosTaskExecutionLease {
    const active = row.released_at == null
    const expired = active && Date.parse(this.now()) >= Date.parse(asString(row.lease_deadline_at))
    const events = (this.db.prepare(`
      SELECT sequence, event_type, phase, created_at, detail
      FROM ios_task_execution_lease_events WHERE lease_id = ? ORDER BY sequence
    `).all(asString(row.lease_id)) as Row[]).map(event => ({
      sequence: asNumber(event.sequence), type: asString(event.event_type), phase: asString(event.phase) as IosExecutionPhase,
      createdAt: asString(event.created_at), ...(event.detail ? { detail: asString(event.detail) } : {}),
    }))
    return {
      leaseId: asString(row.lease_id), requestId: asString(row.request_id), taskId: asString(row.task_id),
      runId: asString(row.run_id), deviceId: asString(row.device_id), bundleId: asString(row.bundle_id), targetKey: asString(row.target_key),
      ownerId: asString(row.owner_id), fencingToken: asNumber(row.fencing_token),
      specificationSha256: asString(row.specification_sha256), productSha256: asString(row.product_sha256),
      phase: asString(row.phase) as IosExecutionPhase, leaseDeadlineAt: asString(row.lease_deadline_at),
      createdAt: asString(row.created_at), updatedAt: asString(row.updated_at),
      ...(row.released_at ? { releasedAt: asString(row.released_at) } : {}),
      recoveryRequired: !!Number(row.recovery_required) || expired,
      ...(row.failure_code ? { failureCode: asString(row.failure_code) } : {}), events,
    }
  }

  get(leaseId: string) {
    const row = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(leaseId) as Row | undefined
    return row ? this.view(row) : undefined
  }

  latest(taskId: string) {
    const row = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(taskId) as Row | undefined
    return row ? this.view(row) : null
  }

  acquire(taskId: string, runId: string, requestId: string, ownerId: string, assertion: IosExecutionGateAssertion, durationMs = 120_000) {
    return this.acquireInternal(taskId, runId, requestId, ownerId, assertion, durationMs, false)
  }

  acquireForInstallation(taskId: string, runId: string, requestId: string, ownerId: string,
    assertion: IosInstallationGateAssertion, durationMs = 120_000) {
    if (!this.admissionsConfigured()) fail('IOS_INSTALLATION_ADMISSION_NOT_CONFIGURED', '两阶段准入迁移尚未部署，禁止获取安装租约。')
    return this.acquireInternal(taskId, runId, requestId, ownerId, assertion, durationMs, true)
  }

  private acquireInternal(taskId: string, runId: string, requestId: string, ownerId: string,
    assertion: IosInstallationGateAssertion, durationMs: number, installation: boolean) {
    if (!requestId || requestId.length > 128 || !ownerId || ownerId.length > 128) fail('INVALID_IOS_EXECUTION_LEASE_REQUEST', '执行租约请求标识无效。', 400)
    if (!Number.isSafeInteger(durationMs) || durationMs < 10_000 || durationMs > 86_400_000) fail('INVALID_IOS_EXECUTION_LEASE_DURATION', '执行租约时长超出允许范围。', 400)
    return this.transaction(() => {
      const replay = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE request_id = ?').get(requestId) as Row | undefined
      if (replay) {
        if (replay.task_id !== taskId || replay.run_id !== runId || replay.owner_id !== ownerId) fail('IOS_EXECUTION_LEASE_REQUEST_CONFLICT', '租约请求标识已绑定其他执行身份。')
        if (!!this.admissionRow(asString(replay.lease_id)) !== installation) fail('IOS_EXECUTION_LEASE_REQUEST_CONFLICT', '重放请求不能改变租约准入类型。')
        return { record: this.view(replay), claim: this.claim(replay) }
      }
      const bound = this.target(taskId, runId)
      if (installation) this.validateInstallationAssertion(assertion, bound, this.now())
      else this.validateAssertion(assertion as IosExecutionGateAssertion, bound, this.now())
      const active = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE target_key = ? AND released_at IS NULL').get(bound.targetKey) as Row | undefined
      if (active) {
        if (Date.parse(this.now()) >= Date.parse(asString(active.lease_deadline_at))) fail('IOS_EXECUTION_RECOVERY_REQUIRED', '目标 iPhone 上一次执行租约已过期，必须先完成物理回收确认，禁止自动抢占。')
        fail('IOS_EXECUTION_DEVICE_BUSY', '目标 iPhone 已被其他正式执行租约占用。')
      }
      const other = this.db.prepare(`
        SELECT r.id FROM device_runs r JOIN tasks t ON t.id = r.task_id JOIN devices d ON d.id = r.device_id
        WHERE upper(d.serial) = upper(?) AND r.id <> ?
          AND t.status IN ('queued','running') AND r.status IN ('queued','running') LIMIT 1
      `).get(bound.target.udid, runId)
      if (other) fail('IOS_EXECUTION_DEVICE_BUSY', '目标 iPhone 还有其他排队或运行任务。')
      const now = this.now()
      if (!iso(now)) fail('IOS_EXECUTION_CLOCK_INVALID', '执行租约时钟格式无效。', 500)
      const old = this.db.prepare('SELECT token FROM ios_task_execution_lease_fences WHERE target_key = ?').get(bound.targetKey)
      const fencingToken = Number(old?.token ?? 0) + 1
      if (!Number.isSafeInteger(fencingToken)) fail('IOS_EXECUTION_FENCE_EXHAUSTED', '执行租约 fencing token 已耗尽。', 500)
      const leaseId = `ios-lease-${randomUUID()}`
      const deadline = new Date(Date.parse(now) + durationMs).toISOString()
      this.db.prepare(`INSERT INTO ios_task_execution_lease_fences(target_key, token)
        VALUES (?, ?) ON CONFLICT(target_key) DO UPDATE SET token=excluded.token`).run(bound.targetKey, fencingToken)
      this.db.prepare(`INSERT INTO ios_task_execution_leases
        (lease_id, request_id, task_id, run_id, device_id, bundle_id, target_key, owner_id, fencing_token,
         specification_sha256, product_sha256, phase, lease_deadline_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`)
        .run(leaseId, requestId, taskId, runId, bound.deviceId, bound.target.bundleId, bound.targetKey, ownerId, fencingToken,
          bound.specificationSha256, bound.productSha256, deadline, now, now)
      this.db.prepare(`INSERT INTO ios_task_execution_lease_events
        (lease_id, task_id, run_id, device_id, event_type, phase, created_at, detail)
        VALUES (?, ?, ?, ?, 'acquired', 'reserved', ?, ?)`).run(leaseId, taskId, runId, bound.deviceId, now, installation ? 'installation_admission_required' : null)
      if (installation) this.db.prepare(`INSERT INTO ios_task_execution_admissions
        (lease_id, check_id, stage, created_at, installation_json) VALUES (?, ?, 'installation', ?, ?)`)
        .run(leaseId, assertion.checkId, now, JSON.stringify(assertion))
      const row = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(leaseId) as Row
      return { record: this.view(row), claim: this.claim(row) }
    })
  }

  /** Host-only settlement boundary. Install success grants no execution gates.
   * The worker records this only after the real installation promise settles. */
  recordInstallationCompleted(claim: IosExecutionLeaseClaim) {
    return this.transaction(() => {
      const row = this.executableRow(claim)
      const admission = this.admissionRow(claim.leaseId)
      if (row.phase !== 'installing' || admission?.stage !== 'installation' || admission.installation_completed_at != null) {
        fail('IOS_EXECUTION_PHASE_INVALID', '安装结束边界只能在同一安装租约中登记一次。')
      }
      const now = this.now()
      if (!iso(now) || Date.parse(now) < Date.parse(asString(row.updated_at))
        || Date.parse(now) < Date.parse(asString(admission.created_at))) {
        fail('IOS_EXECUTION_CLOCK_INVALID', '安装结束时间无效，不能确认执行门禁。')
      }
      this.db.prepare(`UPDATE ios_task_execution_admissions SET installation_completed_at = ?
        WHERE lease_id = ? AND stage = 'installation' AND installation_completed_at IS NULL`).run(now, claim.leaseId)
      return this.view(row)
    })
  }

  confirmInstalled(claim: IosExecutionLeaseClaim, proof: IosInstalledGateAssertion) {
    return this.transaction(() => {
      const row = this.executableRow(claim)
      const admission = this.admissionRow(claim.leaseId)
      if (row.phase !== 'installing' || admission?.stage !== 'installation') {
        fail('IOS_EXECUTION_PHASE_INVALID', '安装后确认只能提交一次，且必须处于同一安装阶段。')
      }
      const bound = this.target(claim.taskId, claim.runId)
      const installedAt = asString(admission.installation_completed_at)
      const now = this.now()
      if (!proof || typeof proof !== 'object' || proof.leaseId !== claim.leaseId || proof.fencingToken !== claim.fencingToken
        || proof.checkId !== admission.check_id || proof.target?.udid !== bound.target.udid || proof.target?.bundleId !== bound.target.bundleId
        || proof.specificationSha256 !== bound.specificationSha256 || proof.productSha256 !== bound.productSha256
        || !assertFresh(proof.observedAt, now) || !iso(installedAt) || Date.parse(proof.observedAt) < Date.parse(installedAt)
        || Date.parse(proof.observedAt) < Date.parse(asString(admission.created_at)) || !proof.gates
        || IOS_REQUIRED_EXECUTION_GATES.some(gate => proof.gates[gate] !== true)) {
        fail('IOS_EXECUTION_POST_INSTALL_NOT_CONFIRMED', '未收到安装结束后同一租约下的新鲜完整门禁确认；保留安装租约，禁止执行。')
      }
      this.db.prepare(`UPDATE ios_task_execution_admissions SET stage = 'execution', confirmed_at = ?, confirmation_json = ?
        WHERE lease_id = ? AND stage = 'installation'`).run(now, JSON.stringify(proof), claim.leaseId)
      return this.view(row)
    })
  }

  private identityRow(claim: IosExecutionLeaseClaim) {
    const row = this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(claim.leaseId) as Row | undefined
    if (!row || row.request_id !== claim.requestId || row.task_id !== claim.taskId || row.run_id !== claim.runId
      || row.device_id !== claim.deviceId || row.bundle_id !== claim.bundleId || row.target_key !== claim.targetKey
      || row.owner_id !== claim.ownerId || row.specification_sha256 !== claim.specificationSha256
      || row.product_sha256 !== claim.productSha256 || Number(row.fencing_token) !== claim.fencingToken) {
      fail('IOS_EXECUTION_FENCE_MISMATCH', '执行租约已失效，不操作设备或释放其他租约。')
    }
    return row
  }

  private activeRow(claim: IosExecutionLeaseClaim) {
    const row = this.identityRow(claim)
    if (row.released_at != null) fail('IOS_EXECUTION_FENCE_MISMATCH', '执行租约已释放。')
    return row
  }

  /** Result finalization is host-only and touches no phone. Recovery releases
   * prove availability, NOT successful execution, and cannot finalize results. */
  assertResultFinalizable(claim: IosExecutionLeaseClaim): void {
    const row = this.identityRow(claim)
    if (row.phase !== 'released' || row.released_at == null || row.failure_code != null || row.recovery_required) {
      fail('IOS_EXECUTION_IDLE_NOT_CONFIRMED', '结果终态需要成功执行租约的物理空闲释放证明。')
    }
    const admission = this.admissionRow(claim.leaseId)
    if (admission && admission.stage !== 'execution') fail('IOS_EXECUTION_INSTALLATION_ONLY', '仅有安装准入不能登记终态测试结果。')
    const bound = this.target(claim.taskId, claim.runId)
    if (bound.targetKey !== claim.targetKey || bound.target.bundleId !== claim.bundleId
      || bound.specificationSha256 !== claim.specificationSha256 || bound.productSha256 !== claim.productSha256) {
      fail('IOS_EXECUTION_SNAPSHOT_INVALID', '结果终态的任务快照已变化。')
    }
  }

  private executableRow(claim: IosExecutionLeaseClaim) {
    const row = this.activeRow(claim)
    if (row.phase === 'recovery_required' || row.recovery_required
      || Date.parse(this.now()) >= Date.parse(asString(row.lease_deadline_at))) {
      fail('IOS_EXECUTION_RECOVERY_REQUIRED', '执行租约已过期或待回收，禁止继续执行或静默续租。')
    }
    const bound = this.target(claim.taskId, claim.runId)
    if (bound.deviceId !== claim.deviceId || bound.targetKey !== claim.targetKey || bound.target.bundleId !== claim.bundleId
      || bound.specificationSha256 !== claim.specificationSha256 || bound.productSha256 !== claim.productSha256) {
      fail('IOS_EXECUTION_SNAPSHOT_INVALID', '当前任务或设备身份与执行租约不一致，不操作设备。')
    }
    this.assertAdmissionAllows(claim.leaseId, asString(row.phase) as IosExecutionPhase)
    return row
  }

  /** Durable per-operation guard. This is necessary but NOT physical-device
   * exclusivity; host adapters must also hold their cross-process I/O fence. */
  assertExecutable(claim: IosExecutionLeaseClaim, expectedPhase?: ActivePhase): void {
    const row = this.executableRow(claim)
    if (expectedPhase !== undefined && row.phase !== expectedPhase) {
      fail('IOS_EXECUTION_PHASE_INVALID', '设备操作与当前执行租约阶段不一致。')
    }
  }

  renew(claim: IosExecutionLeaseClaim, durationMs = 120_000) {
    if (!Number.isSafeInteger(durationMs) || durationMs < 10_000 || durationMs > 86_400_000) fail('INVALID_IOS_EXECUTION_LEASE_DURATION', '执行租约时长超出允许范围。', 400)
    return this.transaction(() => {
      const row = this.executableRow(claim)
      const now = this.now()
      if (Date.parse(now) >= Date.parse(asString(row.lease_deadline_at))) fail('IOS_EXECUTION_RECOVERY_REQUIRED', '执行租约已过期，不能静默续租；必须进入物理回收。')
      const deadline = new Date(Date.parse(now) + durationMs).toISOString()
      this.db.prepare('UPDATE ios_task_execution_leases SET lease_deadline_at = ?, updated_at = ? WHERE lease_id = ?').run(deadline, now, claim.leaseId)
      this.db.prepare(`INSERT INTO ios_task_execution_lease_events
        (lease_id, task_id, run_id, device_id, event_type, phase, created_at)
        VALUES (?, ?, ?, ?, 'renewed', ?, ?)`).run(claim.leaseId, claim.taskId, claim.runId, claim.deviceId, asString(row.phase), now)
      return this.view(this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(claim.leaseId) as Row)
    })
  }

  transition(claim: IosExecutionLeaseClaim, next: ActivePhase, detail?: string) {
    if (next === 'recovery_required') return this.markRecoveryRequired(claim, detail ?? 'IOS_EXECUTION_RECOVERY_REQUIRED')
    return this.transaction(() => {
      const row = this.executableRow(claim)
      const current = asString(row.phase) as ActivePhase
      if (!forwardPhase[current]?.includes(next)) fail('IOS_EXECUTION_PHASE_INVALID', `不允许从 ${current} 转移到 ${next}。`)
      this.assertAdmissionAllows(claim.leaseId, next)
      const now = this.now()
      this.db.prepare('UPDATE ios_task_execution_leases SET phase = ?, updated_at = ? WHERE lease_id = ?').run(next, now, claim.leaseId)
      this.db.prepare(`INSERT INTO ios_task_execution_lease_events
        (lease_id, task_id, run_id, device_id, event_type, phase, created_at, detail)
        VALUES (?, ?, ?, ?, 'phase_changed', ?, ?, ?)`).run(claim.leaseId, claim.taskId, claim.runId, claim.deviceId, next, now, detail ?? null)
      return this.view(this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(claim.leaseId) as Row)
    })
  }

  markRecoveryRequired(claim: IosExecutionLeaseClaim, failureCode: string) {
    if (!failureCode || failureCode.length > 128) fail('INVALID_IOS_EXECUTION_FAILURE', '回收原因无效。', 400)
    return this.transaction(() => {
      const row = this.activeRow(claim)
      const now = this.now()
      this.db.prepare(`UPDATE ios_task_execution_leases SET phase = 'recovery_required', recovery_required = 1,
        failure_code = ?, updated_at = ? WHERE lease_id = ?`).run(failureCode, now, claim.leaseId)
      this.db.prepare(`INSERT INTO ios_task_execution_lease_events
        (lease_id, task_id, run_id, device_id, event_type, phase, created_at, detail)
        VALUES (?, ?, ?, ?, 'recovery_required', 'recovery_required', ?, ?)`).run(claim.leaseId, claim.taskId, claim.runId, claim.deviceId, now, failureCode)
      return this.view(this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(asString(row.lease_id)) as Row)
    })
  }

  release(claim: IosExecutionLeaseClaim, proof: IosExecutionIdleProof) {
    return this.transaction(() => {
      const row = this.activeRow(claim)
      const now = this.now()
      const serial = asString((this.db.prepare('SELECT serial FROM devices WHERE id = ?').get(claim.deviceId) as Row | undefined)?.serial)
      if (!proof || typeof proof !== 'object' || !proof.target
        || typeof proof.target.udid !== 'string' || typeof proof.target.bundleId !== 'string'
        || proof.leaseId !== claim.leaseId || proof.fencingToken !== claim.fencingToken
        || proof.target.udid.toUpperCase() !== serial.toUpperCase()
        || proof.target.bundleId !== asString(row.bundle_id)
        || proof.noActiveOperations !== true || !assertFresh(proof.observedAt, now)) {
        fail('IOS_EXECUTION_IDLE_NOT_CONFIRMED', '没有收到同一租约下可信适配器的物理空闲确认，不能释放设备。')
      }
      if (!serial || proof.target.udid.toUpperCase() !== serial.toUpperCase() || proof.target.bundleId !== asString(row.bundle_id)) fail('IOS_EXECUTION_IDLE_NOT_CONFIRMED', '空闲确认的设备身份不匹配。')
      const nowValue = this.now()
      this.db.prepare(`UPDATE ios_task_execution_leases SET phase = 'released', released_at = ?, updated_at = ?, recovery_required = 0 WHERE lease_id = ?`).run(nowValue, nowValue, claim.leaseId)
      this.db.prepare(`INSERT INTO ios_task_execution_lease_events
        (lease_id, task_id, run_id, device_id, event_type, phase, created_at)
        VALUES (?, ?, ?, ?, 'released', 'released', ?)`).run(claim.leaseId, claim.taskId, claim.runId, claim.deviceId, nowValue)
      return this.view(this.db.prepare('SELECT * FROM ios_task_execution_leases WHERE lease_id = ?').get(asString(row.lease_id)) as Row)
    })
  }
}
