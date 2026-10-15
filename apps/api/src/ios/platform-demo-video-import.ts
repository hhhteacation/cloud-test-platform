import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { IosDemoVideoImportStore } from '../database/stores/ios-demo-video-import-store.js'
import { IosDemoVideoImportCoordinator, type IosDemoVideoImportCoordinatorOptions } from '../execution/ios-demo-video-import-coordinator.js'

export type IosDemoVideoImportHostOptions = Omit<IosDemoVideoImportCoordinatorOptions, 'store' | 'ownerId'> & { readonly db: DatabaseSync; readonly onFailure?: (error: unknown, importId: string) => void }
export class IosDemoImportRequestError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) { super(message) }
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const fields = ['requestId', 'deviceId', 'videoArtifactId']
const errors: Record<string, [number, string]> = {
  IOS_DEMO_IMPORT_REQUEST_INVALID: [400, '导入请求格式无效。'],
  IOS_DEMO_IMPORT_REQUEST_CONFLICT: [409, '请求编号已经用于其他素材或设备，请查询原记录。'],
  IOS_DEMO_IMPORT_DEVICE_BUSY: [409, '设备被导入、检查或运行任务占用，请查询记录；不要重复上传。'],
  IOS_DEMO_IMPORT_TARGET_UNAVAILABLE: [409, '登记设备不可用，请由管理员核对设备身份。'],
  IOS_DEMO_IMPORT_SOURCE_INVALID: [400, '请选择已登记的 MP4，大小为 1 字节至 256 MiB。'],
  IOS_DEMO_IMPORT_BINDING_MISMATCH: [409, '设备没有绑定到此可信 Host。'],
  IOS_DEMO_IMPORT_NOT_FOUND: [404, '导入记录不存在。'],
}
export function parseIosDemoVideoImport(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const body = input as Record<string, unknown>
  if (Object.keys(body).length !== fields.length || Object.keys(body).some(key => !fields.includes(key))
    || typeof body.requestId !== 'string' || !uuid.test(body.requestId)
    || typeof body.deviceId !== 'string' || !body.deviceId || body.deviceId.length > 128
    || typeof body.videoArtifactId !== 'string' || !body.videoArtifactId || body.videoArtifactId.length > 128) invalid()
  return { requestId: (body.requestId as string).toLowerCase(), deviceId: body.deviceId as string, videoArtifactId: body.videoArtifactId as string }
}
function invalid(): never {
  throw new IosDemoImportRequestError('INVALID_IOS_DEMO_IMPORT', '只接受请求 UUID、设备 ID、素材 ID；不接受路径、签名、信任或授权字段。', 400)
}
function translate(error: unknown): never {
  if (error instanceof IosDemoImportRequestError) throw error
  const entry = error instanceof Error ? errors[error.message] : undefined
  if (entry && error instanceof Error) throw new IosDemoImportRequestError(error.message, entry[1], entry[0])
  // No filesystem/UDID/SQL/CLI stderr in a browser error response.
  throw new IosDemoImportRequestError('IOS_DEMO_IMPORT_SERVICE_FAILED', '导入服务异常，请检查记录并由管理员核查，不要自动重试。', 503)
}
export const disabledIosDemoImportCatalog = () => ({
  enabled: false, reason: 'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', maxBytes: 268435456,
  targets: [] as Array<{ deviceId: string }>, videos: [] as Array<{ id: string; name: string; byteLength: number }>,
})

/** File-only composition: admission is durable BEFORE returning 202. No startup
 * takeover, background discovery, implicit upload/retry or timeout-based unlock.
 * Close waits for each real coordinator to settle before its DB may be closed.
 * Deployment must separately provision schema and an operator recovery process. */
export class IosPlatformDemoVideoImportService {
  private readonly store: IosDemoVideoImportStore
  private readonly coordinator: IosDemoVideoImportCoordinator
  private readonly deviceId: string
  private readonly active = new Map<string, { controller: AbortController; operation: Promise<void> }>()
  private closing = false
  private readonly onFailure: (error: unknown, importId: string) => void
  constructor(options: IosDemoVideoImportHostOptions) {
    const tables = options.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
      ('ios_demo_video_imports', 'ios_demo_video_import_fences', 'ios_demo_video_import_events', 'ios_demo_video_import_recovery_proofs')`).all()
    if (tables.length !== 4) throw new Error('IOS_DEMO_IMPORT_SCHEMA_NOT_PROVISIONED')
    const device = options.db.prepare('SELECT serial, platform, eligible FROM devices WHERE id = ?').get(options.binding.deviceId)
    if (!device || device.platform !== 'ios' || !device.eligible || device.serial !== options.binding.application.udid) throw new Error('IOS_DEMO_IMPORT_BINDING_INVALID')
    this.onFailure = options.onFailure ?? ((error, importId) => console.error('iOS 视频导入执行失败', { importId }, error))
    this.deviceId = options.binding.deviceId
    this.store = new IosDemoVideoImportStore(options.db, options.binding.application.bundleId, options.now)
    this.coordinator = new IosDemoVideoImportCoordinator({ ...options, store: this.store, ownerId: randomUUID() })
  }
  catalog() {
    return { enabled: !this.closing, reason: this.closing ? 'IOS_DEMO_IMPORT_SERVICE_CLOSING' : undefined,
      maxBytes: 268435456, targets: [{ deviceId: this.deviceId }], videos: this.store.videos() }
  }
  list() { try { return this.store.list() } catch (error) { return translate(error) } }
  get(id: string) {
    if (!uuid.test(id)) throw new IosDemoImportRequestError('IOS_DEMO_IMPORT_NOT_FOUND', '导入记录不存在。', 404)
    try { return this.store.get(id.toLowerCase()) } catch (error) { return translate(error) }
  }
  request(input: unknown) {
    const body = parseIosDemoVideoImport(input)
    if (this.closing) throw new IosDemoImportRequestError('IOS_DEMO_IMPORT_SERVICE_CLOSING', '服务正在关闭，暂不接受视频导入。', 503)
    const controller = new AbortController()
    let started: ReturnType<IosDemoVideoImportCoordinator['start']>
    try { started = this.coordinator.start(body, controller.signal) } catch (error) { return translate(error) }
    // Replays may produce a settled Promise, but never a second device operation.
    // Do not replace the original live entry/timer with a replay's empty work.
    if (this.active.has(started.record.id)) { void started.completion.catch(() => undefined); return started.record }
    this.track(started.record.id, controller, started.completion)
    return started.record
  }
  /** Trusted Host API only: deliberately no HTTP unlock route or browser
   * authority fields. Uses the original live coordinator, never startup takeover. */
  async recover(id: string) {
    if (!uuid.test(id)) throw new Error('IOS_DEMO_IMPORT_NOT_FOUND')
    id = id.toLowerCase()
    if (this.closing) throw new Error('IOS_DEMO_IMPORT_SERVICE_CLOSING')
    if (this.active.has(id)) throw new Error('IOS_DEMO_IMPORT_RECOVERY_BUSY')
    const controller = new AbortController()
    const completion = this.coordinator.recover(id, controller.signal)
    this.track(id, controller, completion)
    return completion
  }
  private track(id: string, controller: AbortController, completion: Promise<unknown>) {
    const timer = setTimeout(() => controller.abort(), 300_000)
    timer.unref()
    const operation = completion.then(() => undefined, error => {
      // In particular an AggregateError means recovery persistence also failed.
      // Report to trusted logs, never serialize diagnostics into the response.
      try { this.onFailure(error, id) } catch (loggingError) {
        console.error('iOS 视频导入异常记录失败', loggingError, error)
      }
    }).finally(() => {
      clearTimeout(timer); this.active.delete(id)
    })
    this.active.set(id, { controller, operation })
  }
  async close() {
    this.closing = true
    for (const entry of this.active.values()) entry.controller.abort()
    // Deliberately no timeout race and no writesAllowed workaround: a bounded
    // process must settle (or close stays pending) before the DB is closed.
    await Promise.all([...this.active.values()].map(entry => entry.operation))
  }
}
