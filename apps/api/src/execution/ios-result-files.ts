import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createIosExecutionManifest, type FrozenIosManifest } from './ios-result-contract.js'
import type { IosLedgerResultInput } from './ios-execution-ledger.js'

type Check = (bytes: Uint8Array, manifest: FrozenIosManifest, taskVideoId: string) => Promise<'passed' | 'failed' | 'unknown'>
export interface IosResultFilesOptions {
  mediaIntegrity: Check
  planChecks: Check
  maxOutputBytes?: number
  /** Per-check bound, operator policy; late answers are discarded. */
  validationTimeoutMs?: number
  /** Operator-registered runtime, never task/HTTP input. */
  pythonPath?: string
}
export type IosResultFileRead = { status: 'pending' } | { status: 'failed'; code: string }
  | { status: 'complete'; input: IosLedgerResultInput }
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const helper = fileURLToPath(new URL('../../../../scripts/ios-result-files.py', import.meta.url))

/** Isolated POSIX host snapshot adapter; not a phone transport or production resource registry. */
export class IosResultFiles {
  private constructor(private readonly root: string, private readonly device: string, private readonly inode: string,
    private readonly options: IosResultFilesOptions, private readonly maxOutputBytes: number) {}
  static async open(root: string, options: IosResultFilesOptions): Promise<IosResultFiles> {
    const max = options.maxOutputBytes ?? 64 * 1024 * 1024
    if (!Number.isSafeInteger(max) || max <= 0 || max > 256 * 1024 * 1024) throw new Error('INVALID_LIMIT')
    const timeout = options.validationTimeoutMs ?? 30_000
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 60_000) throw new Error('INVALID_LIMIT')
    const canonical = await realpath(root)
    const identity = await stat(canonical, { bigint: true })
    if (!identity.isDirectory()) throw new Error('UNSAFE_ROOT')
    return new IosResultFiles(canonical, String(identity.dev), String(identity.ino), options, max)
  }
  private paths(manifest: FrozenIosManifest, taskVideoId: string) {
    const { schemaVersion: _schema, videos, ...spec } = manifest.manifest
    const canonical = createIosExecutionManifest({ ...spec,
      videos: videos.map(({ inputPath: _input, outputPath: _output, resultPath: _result, ...video }) => video) })
    if (canonical.sha256 !== manifest.sha256 || canonical.json !== manifest.json) throw new Error('MANIFEST_INVALID')
    const video = canonical.manifest.videos.find(entry => entry.taskVideoId === taskVideoId)
    if (!video) throw new Error('VIDEO_NOT_FOUND')
    return { outputPath: video.outputPath, resultPath: video.resultPath, markerPath: `${video.resultPath}.complete` }
  }
  private async invoke(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const input = JSON.stringify({ ...request, root: this.root, device: this.device, inode: this.inode, maxOutputBytes: this.maxOutputBytes })
    return new Promise((resolve, reject) => {
      const child = execFile(this.options.pythonPath ?? 'python3', [helper], {
        timeout: 30_000, maxBuffer: 2 * this.maxOutputBytes + 1024 * 1024, encoding: 'utf8',
      }, (error, stdout) => {
        if (error) { reject(new Error('FILES_HELPER_FAILED')); return }
        try { resolve(JSON.parse(stdout) as Record<string, unknown>) } catch { reject(new Error('FILES_HELPER_FAILED')) }
      })
      child.stdin?.on('error', () => { /* execFile callback supplies the authoritative failure */ })
      child.stdin?.end(input)
    })
  }
  async publish(manifest: FrozenIosManifest, taskVideoId: string,
    input: { resultBytes: Uint8Array; outputBytes?: Uint8Array }): Promise<void> {
    const paths = this.paths(manifest, taskVideoId)
    if (input.resultBytes.byteLength > 64 * 1024 || (input.outputBytes?.byteLength ?? 0) > this.maxOutputBytes) throw new Error('FILE_TOO_LARGE')
    const result = Buffer.from(input.resultBytes)
    const completion = Buffer.from(JSON.stringify({ schemaVersion: 'ios-result-complete@1', attemptId: manifest.manifest.attemptId,
      taskVideoId, manifestSha256: manifest.sha256, resultPath: paths.resultPath, resultSha256: hash(result) }))
    await this.importSnapshot(manifest, taskVideoId, { ...input, completionBytes: completion })
  }
  /** Copy transport evidence verbatim. Invalid markers stay invalid for the ledger gate. */
  async importSnapshot(manifest: FrozenIosManifest, taskVideoId: string,
    input: { resultBytes: Uint8Array; completionBytes: Uint8Array; outputBytes?: Uint8Array }): Promise<void> {
    const paths = this.paths(manifest, taskVideoId)
    if (input.resultBytes.byteLength > 64 * 1024 || input.completionBytes.byteLength > 4096
      || (input.outputBytes?.byteLength ?? 0) > this.maxOutputBytes) throw new Error('FILE_TOO_LARGE')
    const response = await this.invoke({ operation: 'publish', ...paths, resultBytes: Buffer.from(input.resultBytes).toString('base64'),
      outputBytes: input.outputBytes ? Buffer.from(input.outputBytes).toString('base64') : null,
      completionBytes: Buffer.from(input.completionBytes).toString('base64') })
    if (response.status !== 'published') throw new Error(String(response.code ?? 'FILES_HELPER_FAILED'))
  }
  private async check(check: Check, bytes: Uint8Array, manifest: FrozenIosManifest, taskVideoId: string) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([Promise.resolve().then(() => check(bytes, manifest, taskVideoId)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('VALIDATION_TIMEOUT')), this.options.validationTimeoutMs ?? 30_000)
        })])
    } finally { clearTimeout(timer) }
  }
  async read(manifest: FrozenIosManifest, taskVideoId: string): Promise<IosResultFileRead> {
    try {
      const paths = this.paths(manifest, taskVideoId)
      const response = await this.invoke({ operation: 'read', ...paths })
      if (response.status === 'pending') return { status: 'pending' }
      if (response.status !== 'complete') return { status: 'failed', code: String(response.code ?? 'FILES_HELPER_FAILED') }
      const resultBytes = Buffer.from(String(response.resultBytes), 'base64')
      const completionBytes = Buffer.from(String(response.completionBytes), 'base64')
      const input: IosLedgerResultInput = { resultBytes, completionBytes }
      if (typeof response.outputBytes === 'string') {
        const original = Buffer.from(response.outputBytes, 'base64')
        const sha256 = hash(original)
        // Validators each receive a separate copy; neither can change the hashed snapshot or the other check.
        const mediaIntegrity = await this.check(this.options.mediaIntegrity, Buffer.from(original), manifest, taskVideoId)
        const planChecks = await this.check(this.options.planChecks, Buffer.from(original), manifest, taskVideoId)
        input.outputObservation = { status: 'observed', relativePath: paths.outputPath, sha256, sizeBytes: original.byteLength,
          confinement: 'verified', fileType: 'regular', mediaIntegrity, planChecks }
      }
      return { status: 'complete', input }
    } catch { return { status: 'failed', code: 'FILE_OBSERVATION_FAILED' } }
  }
}
