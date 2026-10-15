import path from 'node:path'
import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'
import { IosDeviceOperationError, type IosDeviceOperationFailure } from './ios-device-client.js'

export interface IosDemoVideoUpload {
  readonly localPath: string
  readonly uploadId: string
  readonly sha256: string
  readonly byteLength: number
}
export interface IosDemoVideoReceipt {
  readonly target: { readonly udid: string; readonly bundleId: string }
  readonly remotePath: string
  readonly byteLength: number
  readonly sha256: string
}
export interface IosDemoDocumentsObservation {
  readonly target: { readonly udid: string; readonly bundleId: string }
  readonly directory: 'Documents'
  readonly entryCount: number
  readonly readAccessConfirmed: true
  readonly writeAccessConfirmed: false
}

/** Exit 3 is reserved by the trusted helper for a confirmed missing target. */
export class IosAfcClient {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly options: { afcPythonPath: string; afcToolPath: string },
    private readonly udid: string,
    private readonly bundleId: string,
  ) {}

  private async run(action: string, args: string[], code: IosDeviceOperationFailure, allowMissing = false, signal?: AbortSignal) {
    let result: ProcessResult
    try {
      result = await this.runner.run(this.options.afcPythonPath, [
        this.options.afcToolPath, action, this.udid, this.bundleId, ...args,
      ], { timeoutMs: 180_000, ...(signal ? { signal } : {}) })
    } catch (error) {
      // Timeout/cancellation/spawn errors must not be mistaken for a target
      // absence, even when partial process output contains a missing path.
      if (allowMissing && error instanceof ProcessError
        && error.message === `${this.options.afcPythonPath} 执行失败` && error.result?.code === 3
        && !error.result.stdoutTruncated && !error.result.stderrTruncated) return undefined
      throw new IosDeviceOperationError(
        `AFC ${action} 失败：${error instanceof Error ? error.message : String(error)}${error instanceof ProcessError && error.result ? `；${error.result.stderr.trim()}` : ''}`,
        code, error instanceof ProcessError ? error.result : undefined,
      )
    }
    if (result.stdoutTruncated || result.stderrTruncated || result.code !== 0) {
      if (allowMissing && result.code === 3 && !result.stdoutTruncated && !result.stderrTruncated) return undefined
      throw new IosDeviceOperationError(`AFC ${action} 失败：${result.stderr.trim() || `退出码 ${result.code}`}（输出截断：${Boolean(result.stdoutTruncated || result.stderrTruncated)}）`, code, result)
    }
    return result
  }

  private byteLimit(maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 256 * 1024 * 1024) throw new Error('INVALID_AFC_BYTE_LIMIT')
  }
  async prepareAttempt(remoteRoot: string, signal?: AbortSignal): Promise<void> {
    await this.run('prepare-attempt', [remoteRoot], 'IOS_AFC_PUSH_FAILED', false, signal)
  }
  async pushExclusive(localPath: string, remotePath: string, maxBytes: number, signal?: AbortSignal): Promise<void> {
    this.byteLimit(maxBytes)
    await this.run('push-exclusive', [localPath, remotePath, String(maxBytes)], 'IOS_AFC_PUSH_FAILED', false, signal)
  }
  async pullBounded(remotePath: string, localPath: string, maxBytes: number, signal?: AbortSignal): Promise<boolean> {
    this.byteLimit(maxBytes)
    return (await this.run('pull-bounded', [remotePath, localPath, String(maxBytes)], 'IOS_AFC_PULL_FAILED', true, signal)) !== undefined
  }
  async cleanupAttempt(remoteRoot: string, signal?: AbortSignal): Promise<void> {
    await this.run('cleanup-attempt', [remoteRoot], 'IOS_AFC_CLEANUP_FAILED', true, signal)
  }

  private demoResponse(result: ProcessResult, keys: string[], code: IosDeviceOperationFailure): Record<string, unknown> {
    try {
      const value: unknown = JSON.parse(result.stdout)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape')
      const row = value as Record<string, unknown>
      if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) throw new Error('keys')
      if (!row.target || typeof row.target !== 'object' || Array.isArray(row.target)) throw new Error('target')
      const target = row.target as Record<string, unknown>
      if (Object.keys(target).length !== 2 || target.udid !== this.udid || target.bundleId !== this.bundleId) throw new Error('identity')
      return row
    } catch {
      throw new IosDeviceOperationError('Demo 文件通道回执格式或目标身份异常', code, result)
    }
  }
  private demoNotAborted(signal: AbortSignal, code: IosDeviceOperationFailure) {
    if (signal.aborted) throw new IosDeviceOperationError('Demo 文件通道操作已取消，不能判定传输成功或设备空闲', code)
  }

  /** Reads through VendDocuments, not devicectl/signature/SDK gates. This is only
   * a read-access observation; it grants no write, execution or idle authority. */
  async probeDemoDocuments(signal: AbortSignal): Promise<IosDemoDocumentsObservation> {
    const code = 'IOS_AFC_OBSERVATION_FAILED'
    this.demoNotAborted(signal, code)
    const result = (await this.run('probe-demo-documents', [], code, false, signal))!
    this.demoNotAborted(signal, code)
    const row = this.demoResponse(result, ['target', 'directory', 'entryCount', 'readAccessConfirmed', 'writeAccessConfirmed'], code)
    if (row.directory !== 'Documents' || row.readAccessConfirmed !== true || row.writeAccessConfirmed !== false
      || typeof row.entryCount !== 'number' || !Number.isSafeInteger(row.entryCount) || row.entryCount < 0) {
      throw new IosDeviceOperationError('Demo Documents 观测无效，不能冒充写入权限', code, result)
    }
    return Object.freeze({ target: Object.freeze({ udid: this.udid, bundleId: this.bundleId }), directory: 'Documents',
      entryCount: row.entryCount, readAccessConfirmed: true, writeAccessConfirmed: false })
  }

  /** Low-level trusted-host operation, NOT a page endpoint. The caller must hold
   * unified physical exclusivity and independently prove this Demo stopped.
   * No build/signature/SDK protocol is needed for this file operation. The helper
   * publishes only after readback, never overwrites or auto-cleans on failure. */
  async uploadDemoVideoVerified(input: IosDemoVideoUpload, signal: AbortSignal): Promise<IosDemoVideoReceipt> {
    const bound = Object.freeze({ ...input })
    this.byteLimit(bound.byteLength)
    if (typeof bound.localPath !== 'string' || bound.localPath.includes('\0') || !path.isAbsolute(bound.localPath) || path.normalize(bound.localPath) !== bound.localPath
      || typeof bound.uploadId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(bound.uploadId)
      || typeof bound.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(bound.sha256)) throw new Error('INVALID_DEMO_VIDEO_UPLOAD')
    const code = 'IOS_AFC_PUSH_FAILED'
    this.demoNotAborted(signal, code)
    const result = (await this.run('upload-demo-video', [bound.localPath, bound.uploadId, bound.sha256, String(bound.byteLength)], code, false, signal))!
    this.demoNotAborted(signal, code)
    const row = this.demoResponse(result, ['target', 'remotePath', 'byteLength', 'sha256'], code)
    const remotePath = `Documents/compat-upload-${bound.uploadId}.mp4`
    if (row.remotePath !== remotePath || row.byteLength !== bound.byteLength || row.sha256 !== bound.sha256) {
      throw new IosDeviceOperationError('Demo 视频回执与输入快照不一致，需核查而非自动重传', code, result)
    }
    return Object.freeze({ target: Object.freeze({ udid: this.udid, bundleId: this.bundleId }),
      remotePath, byteLength: bound.byteLength, sha256: bound.sha256 })
  }

  async list(remoteDir: string, options: { allowMissing?: boolean } = {}): Promise<string[]> {
    return [...(await this.listWithSize(remoteDir, options)).keys()]
  }

  async listWithSize(remoteDir: string, options: { allowMissing?: boolean } = {}): Promise<Map<string, number>> {
    const result = await this.run('ls', [remoteDir], 'IOS_AFC_OBSERVATION_FAILED', options.allowMissing)
    const sizes = new Map<string, number>()
    if (!result) return sizes
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line) continue
      const match = /^(\d+)\t([^\t\r\n/\\]+)$/.exec(line)
      const size = match ? Number(match[1]) : NaN
      const name = match?.[2]
      if (!name || name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)
        || !Number.isSafeInteger(size) || size < 0 || sizes.has(name)) {
        throw new IosDeviceOperationError('AFC 目录观测格式无效，不能作为沙盒清理或完成判据', 'IOS_AFC_OBSERVATION_FAILED', result)
      }
      sizes.set(name, size)
    }
    return sizes
  }

  async removeAll(remotePaths: string[]) {
    for (const remote of remotePaths) {
      await this.run('rm', [remote], 'IOS_AFC_CLEANUP_FAILED', true)
    }
  }

  async push(localPath: string, remotePath: string) {
    await this.run('push', [localPath, remotePath], 'IOS_AFC_PUSH_FAILED')
  }

  async pull(remotePath: string, localPath: string) {
    await this.run('pull', [remotePath, localPath], 'IOS_AFC_PULL_FAILED')
  }
}
