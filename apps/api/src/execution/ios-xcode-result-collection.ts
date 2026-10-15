import { isDeepStrictEqual } from 'node:util'
import type { IosExecutionLeaseClaim, IosTaskExecutionLeaseStore } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosXcodeResultStore } from '../database/stores/ios-xcode-result-store.js'
import type { IosDemoScope, IosDemoTransport } from './ios-demo-protocol-adapter.js'
import type { IosResultFiles } from './ios-result-files.js'
import { createIosExecutionManifest, type FrozenIosManifest } from './ios-result-contract.js'

export interface IosXcodeResultCollectionOptions {
  claim: IosExecutionLeaseClaim
  manifest: FrozenIosManifest
  /** Same physical fence and device binding as installation/video transfer. */
  transport: Pick<IosDemoTransport, 'read'>
  leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable'>
  results: Pick<IosXcodeResultStore, 'begin' | 'accept' | 'finalize'>
  /** Separate per-run confined snapshot root. Validators must be real host
   * media/plan checks; do not inject always-passed functions in production. */
  files: Pick<IosResultFiles, 'importSnapshot' | 'read'>
  pollIntervalMs?: number
  maxOutputBytes?: number
  now?: () => string
}

/** Formal result-side component. Completion markers only end waiting; original
 * marker/result/output bytes must still pass frozen-snapshot validation and a
 * fresh transactional lease/identity check before a receipt is registered. */
export class IosXcodeResultCollection {
  private readonly frozen: FrozenIosManifest
  private readonly claim: IosExecutionLeaseClaim
  private readonly scope: IosDemoScope
  private readonly pollIntervalMs: number
  private readonly maxOutputBytes: number
  private state: 'new' | 'waiting' | 'ready' | 'collecting' | 'collected' | 'finalized' = 'new'
  constructor(private readonly options: IosXcodeResultCollectionOptions) {
    this.claim = Object.freeze({ ...options.claim })
    const { schemaVersion: _schema, videos, ...spec } = options.manifest.manifest
    this.frozen = createIosExecutionManifest({ ...spec, videos: videos.map(({ inputPath: _i, outputPath: _o, resultPath: _r, ...v }) => v) })
    const m = this.frozen.manifest, c = this.claim
    if (this.frozen.sha256 !== options.manifest.sha256 || this.frozen.json !== options.manifest.json
      || !isDeepStrictEqual(m, options.manifest.manifest)) throw new Error('IOS_XCODE_MANIFEST_INVALID')
    if (m.taskId !== c.taskId || m.deviceRunId !== c.runId || m.deviceId !== c.deviceId || m.leaseId !== c.leaseId
      || m.fencingToken !== c.fencingToken || m.environment.application.bundleId !== c.bundleId
      || m.environment.application.sha256 !== c.productSha256) throw new Error('IOS_XCODE_RESULT_IDENTITY_MISMATCH')
    if (c.bundleId !== 'com.morphoinc.VideoStabilizerDemoAPO' || m.environment.application.preparationMode !== 'xcode_project'
      || m.environment.protocol.id !== 'morpho-video-stabilizer-manifest-ios' || m.environment.protocol.version !== '1') {
      throw new Error('IOS_XCODE_DEMO_PROTOCOL_UNSUPPORTED')
    }
    this.scope = Object.freeze({ deviceId: c.deviceId, bundleId: c.bundleId, attemptId: m.attemptId, leaseId: c.leaseId, fencingToken: c.fencingToken })
    this.pollIntervalMs = options.pollIntervalMs ?? 500
    this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024 * 1024
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 10 || this.pollIntervalMs > 10_000
      || !Number.isSafeInteger(this.maxOutputBytes) || this.maxOutputBytes < 1 || this.maxOutputBytes > 256 * 1024 * 1024) {
      throw new Error('IOS_XCODE_RESULT_POLICY_INVALID')
    }
  }

  private check(signal: AbortSignal, phase: 'executing' | 'collecting') {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
    const at = (this.options.now ?? (() => new Date().toISOString()))()
    if (!Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) throw new Error('IOS_XCODE_CLOCK_INVALID')
    if (Date.parse(at) < Date.parse(this.frozen.manifest.createdAt) || Date.parse(at) >= Date.parse(this.frozen.manifest.deadlineAt)) {
      throw new Error('IOS_XCODE_EXECUTION_TIMEOUT')
    }
    this.options.leases.assertExecutable(this.claim, phase)
  }

  private async read(path: string, maxBytes: number, signal: AbortSignal, phase: 'executing' | 'collecting'): Promise<Buffer | null> {
    this.check(signal, phase)
    const data = await this.options.transport.read(this.scope, 'Documents/compat-platform/' + path, maxBytes, signal)
    this.check(signal, phase)
    if (data === null) return null // only transport-confirmed ENOENT is pending
    if (!(data instanceof Uint8Array) || data.byteLength > maxBytes) throw new Error('IOS_XCODE_RESULT_TOO_LARGE')
    return Buffer.from(data)
  }

  private async pause(signal: AbortSignal) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(new Error('IOS_XCODE_EXECUTION_ABORTED')) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, this.pollIntervalMs)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
  }

  async waitForSdk(signal: AbortSignal): Promise<void> {
    if (this.state !== 'new') throw new Error('IOS_XCODE_RESULT_STAGE_INVALID')
    this.check(signal, 'executing')
    this.state = 'waiting'
    this.options.results.begin(this.claim, this.frozen)
    const pending = new Set(this.frozen.manifest.videos.map(v => v.taskVideoId))
    while (pending.size) {
      for (const video of this.frozen.manifest.videos) {
        if (pending.has(video.taskVideoId)
          && await this.read(video.resultPath + '.complete', 4096, signal, 'executing') !== null) pending.delete(video.taskVideoId)
      }
      if (pending.size) await this.pause(signal)
      this.check(signal, 'executing')
    }
    this.state = 'ready'
  }

  async collect(signal: AbortSignal): Promise<void> {
    if (this.state !== 'ready') throw new Error('IOS_XCODE_RESULT_STAGE_INVALID')
    this.check(signal, 'collecting')
    this.state = 'collecting'
    for (const video of this.frozen.manifest.videos) {
      const markerPath = video.resultPath + '.complete'
      const completionBytes = await this.read(markerPath, 4096, signal, 'collecting')
      if (completionBytes === null) throw new Error('IOS_XCODE_RESULT_SNAPSHOT_INCOMPLETE')
      const resultBytes = await this.read(video.resultPath, 64 * 1024, signal, 'collecting')
      if (resultBytes === null) throw new Error('IOS_XCODE_RESULT_SNAPSHOT_INCOMPLETE')
      const outputBytes = await this.read(video.outputPath, this.maxOutputBytes, signal, 'collecting')
      const after = await this.read(markerPath, 4096, signal, 'collecting')
      if (after === null || !after.equals(completionBytes)) throw new Error('IOS_XCODE_RESULT_SNAPSHOT_CHANGED')
      // Do not use publish(): it generates a marker, which would replace the
      // original phone completion evidence. Preserve bytes exactly instead.
      await this.options.files.importSnapshot(this.frozen, video.taskVideoId, {
        completionBytes, resultBytes, outputBytes: outputBytes ?? undefined,
      })
      this.check(signal, 'collecting')
      const observation = await this.options.files.read(this.frozen, video.taskVideoId)
      this.check(signal, 'collecting')
      if (observation.status !== 'complete') throw new Error('IOS_XCODE_RESULT_OBSERVATION_FAILED')
      // Even a bad host snapshot provider may not replace the phone JSON/marker.
      if (!observation.input.resultBytes || !Buffer.from(observation.input.resultBytes).equals(resultBytes)
        || !observation.input.completionBytes || !Buffer.from(observation.input.completionBytes).equals(completionBytes)) {
        throw new Error('IOS_XCODE_RESULT_SNAPSHOT_CHANGED')
      }
      this.options.results.accept(this.claim, video.taskVideoId, { ...observation.input, outputBytes: outputBytes ?? undefined })
    }
    this.state = 'collected'
  }

  /** Called only after physical stop proof AND durable release. No phone I/O. */
  finalize(signal: AbortSignal): void {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
    if (this.state !== 'collected') throw new Error('IOS_XCODE_RESULT_STAGE_INVALID')
    this.options.results.finalize(this.claim)
    this.state = 'finalized'
  }
}
