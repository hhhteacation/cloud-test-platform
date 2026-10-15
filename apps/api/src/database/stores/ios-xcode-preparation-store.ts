import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { IosXcodePreparation, IosXcodePreflight } from '../../ios/xcode-contract.js'
import { XcodeConfigurationError } from '../../ios/xcode-catalog.js'
import { asNumber, asString, type Row } from './shared.js'

/** Durable admission and cancellation. Deliberately cannot create DeviceRun jobs or dispatch. */
export class IosXcodePreparationStore {
  constructor(private readonly db: DatabaseSync) {}

  replay(requestId: string, requestSha256: string) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_preparations WHERE request_id = ?').get(requestId) as Row | undefined
    if (!row) return undefined
    if (row.request_sha256 !== requestSha256) throw new XcodeConfigurationError('IOS_PREPARATION_REQUEST_CONFLICT', '同一提交标识已用于不同配置，请重新校验并使用新提交标识。', 409)
    return this.view(row)
  }

  create(requestId: string, requestSha256: string, checked: IosXcodePreflight): IosXcodePreparation {
    // The transaction handles two requests that completed asynchronous preflight concurrently.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.replay(requestId, requestSha256)
      if (existing) { this.db.exec('COMMIT'); return existing }
      const id = `ios-preparation-${randomUUID()}`, timestamp = new Date().toISOString()
      this.db.prepare(`INSERT INTO ios_xcode_preparations
        (id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'awaiting_execution_gates', ?, ?)`)
        .run(id, requestId, requestSha256, checked.specificationSha256, JSON.stringify(checked.specification), JSON.stringify(checked.blockers), timestamp, timestamp)
      this.db.prepare("INSERT INTO ios_xcode_preparation_events (preparation_id, event_type, created_at) VALUES (?, 'configuration_accepted', ?)").run(id, timestamp)
      const result = this.get(id)!
      this.db.exec('COMMIT')
      return result
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_preparations WHERE id = ?').get(id) as Row | undefined
    return row ? this.view(row) : undefined
  }

  list() {
    return (this.db.prepare('SELECT * FROM ios_xcode_preparations ORDER BY created_at DESC, id DESC LIMIT 50').all() as Row[]).map(row => this.view(row))
  }

  cancel(id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!this.get(id)) throw new XcodeConfigurationError('IOS_PREPARATION_NOT_FOUND', 'iOS 工程准备记录不存在。', 404)
      const timestamp = new Date().toISOString()
      const changed = this.db.prepare("UPDATE ios_xcode_preparations SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'awaiting_execution_gates'").run(timestamp, id)
      if (changed.changes) this.db.prepare("INSERT INTO ios_xcode_preparation_events (preparation_id, event_type, created_at) VALUES (?, 'preparation_cancelled', ?)").run(id, timestamp)
      const task = this.db.prepare('SELECT task_id FROM ios_xcode_task_promotions WHERE preparation_id = ?').get(id) as Row | undefined
      if (task) {
        this.db.prepare("UPDATE tasks SET status = 'cancelled', failure_code = 'TASK_CANCELLED', failure_message = '工程准备已取消', updated_at = ? WHERE id = ? AND status = 'awaiting_gates'").run(timestamp, asString(task.task_id))
        this.db.prepare("UPDATE device_runs SET status = 'blocked', failure_code = 'TASK_CANCELLED', failure_message = '工程准备已取消', finished_at = ? WHERE task_id = ? AND status = 'queued'").run(timestamp, asString(task.task_id))
        this.db.prepare("UPDATE video_run_results SET status = 'blocked', failure_code = 'TASK_CANCELLED', failure_message = '工程准备已取消', finished_at = ? WHERE task_id = ? AND status = 'queued'").run(timestamp, asString(task.task_id))
      }
      const result = this.get(id)!
      this.db.exec('COMMIT')
      return result
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private view(row: Row): IosXcodePreparation {
    const id = asString(row.id)
    return {
      id, requestId: asString(row.request_id), status: asString(row.status) as IosXcodePreparation['status'],
      executionEnabled: false, signingAuthorized: false, installAuthorized: false,
      specificationSha256: asString(row.specification_sha256), specification: JSON.parse(asString(row.specification_json)),
      blockers: JSON.parse(asString(row.blockers_json)), createdAt: asString(row.created_at), updatedAt: asString(row.updated_at),
      events: (this.db.prepare('SELECT sequence, event_type, created_at FROM ios_xcode_preparation_events WHERE preparation_id = ? ORDER BY sequence').all(id) as Row[])
        .map(event => ({ sequence: asNumber(event.sequence), type: asString(event.event_type) as IosXcodePreparation['events'][number]['type'], createdAt: asString(event.created_at) })),
    }
  }
}
