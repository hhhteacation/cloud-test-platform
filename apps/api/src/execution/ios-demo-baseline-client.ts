import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { IosDemoRunClaim } from '../database/stores/ios-demo-sdk-run-store.js'
import type { ProcessRunner } from '../process.js'
import type { IosDemoProcessTarget } from './ios-demo-process-control.js'

export interface IosDemoBaselineClientOptions {
  target: Readonly<IosDemoProcessTarget>
  /** Administrator-registered tool paths; never supplied by a page request. */
  pythonPath: string
  helperPath: string
  runner: ProcessRunner
  /** Same SQL admission and physical fence as the coordinator's run. */
  assertAuthorized(claim: IosDemoRunClaim): void
}
/** Independent readback of the already imported video. No upload, delete,
 * launch, stop, lock release, SDK completion or success-report side effects. */
export class IosDemoBaselineClient {
  private readonly target: Readonly<IosDemoProcessTarget>
  constructor(private readonly options: IosDemoBaselineClientOptions) {
    this.target = Object.freeze({ ...options.target })
    if (![options.pythonPath, options.helperPath].every(p => isAbsolute(p) && resolve(p) === p && !p.includes('\0'))) {
      throw new Error('IOS_DEMO_RUN_BASELINE_TOOL_INVALID')
    }
  }
  async verifyBaseline(input: IosDemoRunClaim, signal: AbortSignal): Promise<void> {
    const claim = structuredClone(input)
    if (signal.aborted) throw new Error('IOS_DEMO_RUN_ABORTED')
    if (!isDeepStrictEqual(claim.application, this.target)
      || claim.targetKey !== createHash('sha256').update(this.target.udid.toUpperCase()).digest('hex')
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim.importId)
      || claim.input.remotePath !== `Documents/compat-upload-${claim.importId}.mp4`
      || !Number.isSafeInteger(claim.input.byteLength) || claim.input.byteLength < 1 || claim.input.byteLength > 268435456
      || !/^[a-f0-9]{64}$/.test(claim.input.sha256)) throw new Error('IOS_DEMO_RUN_BINDING_MISMATCH')
    this.options.assertAuthorized(claim)
    const result = await this.options.runner.run(this.options.pythonPath, [this.options.helperPath, this.target.udid,
      this.target.bundleId, claim.importId, String(claim.input.byteLength), claim.input.sha256], {
      signal, timeoutMs: 180_000, maxOutputBytes: 16 * 1024,
    })
    if (signal.aborted) throw new Error('IOS_DEMO_RUN_ABORTED')
    this.options.assertAuthorized(claim)
    if (result.code !== 0 || result.stdoutTruncated || result.stderrTruncated
      || Buffer.byteLength(result.stdout) > 16 * 1024 || Buffer.byteLength(result.stderr) > 16 * 1024) {
      throw new Error('IOS_DEMO_RUN_BASELINE_FAILED')
    }
    let doc: unknown
    try { doc = JSON.parse(result.stdout) } catch { throw new Error('IOS_DEMO_RUN_BASELINE_RESULT_INVALID') }
    const expected = { status: 'baseline_verified', target: { udid: this.target.udid, bundleId: this.target.bundleId },
      importId: claim.importId, remotePath: claim.input.remotePath, byteLength: claim.input.byteLength,
      sha256: claim.input.sha256, expectedOutputAbsent: true, rootMp4Count: 1, sdkSuccessProven: false }
    if (!isDeepStrictEqual(doc, expected)) throw new Error('IOS_DEMO_RUN_BASELINE_RESULT_INVALID')
  }
}
