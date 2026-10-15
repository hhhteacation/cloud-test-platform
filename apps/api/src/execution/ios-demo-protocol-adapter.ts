import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createIosExecutionManifest, type FrozenIosManifest, type IosExecutionEnvironment } from './ios-result-contract.js'
import type { IosExecutionLedger, IosRunSnapshot, IosIdleProof } from './ios-execution-ledger.js'
import type { IosProtocolDeviceAdapter } from './ios-protocol-worker.js'
import type { IosResultFiles } from './ios-result-files.js'

/** A NEW controlled-copy protocol; the existing Documents-scanning Demo is not compatible. */
const PROTOCOL = Object.freeze({ id: 'morpho-video-stabilizer-manifest-ios', version: '1' })
const BUNDLE_ID = 'com.morphoinc.VideoStabilizerDemoAPO'
const REMOTE_PREFIX = 'Documents/compat-platform/'
const MAX_BYTES = 256 * 1024 * 1024
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export interface IosDemoScope {
  readonly deviceId: string
  readonly bundleId: string
  readonly attemptId: string
  readonly leaseId: string
  readonly fencingToken: number
}
/** Operator-injected transport only. No concrete phone/CLI implementation is enabled here.
 * Implementations MUST bind every action to scope, serialize physical device I/O across processes,
 * create the attempt root exclusively, and read bounded regular files without following links.
 * Probe/stop evidence must come from the transport, never from Demo JSON or UI acknowledgements.
 */
export interface IosDemoTransport {
  probe(request: { readonly deviceId: string; readonly bundleId: string }, signal: AbortSignal): ReturnType<IosProtocolDeviceAdapter['ready']>
  prepareAttempt(scope: IosDemoScope, remoteRoot: string, signal: AbortSignal): Promise<void>
  write(scope: IosDemoScope, remotePath: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>
  launch(scope: IosDemoScope, request: { readonly manifestPath: string; readonly manifestSha256: string }, signal: AbortSignal): Promise<void>
  read(scope: IosDemoScope, remotePath: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null>
  stop(scope: IosDemoScope, signal: AbortSignal): Promise<{ noActiveOperations: boolean }>
  cleanupAttempt(scope: IosDemoScope, remoteRoot: string, signal: AbortSignal): Promise<void>
}
export interface IosDemoProtocolAdapterOptions {
  ledger: IosExecutionLedger
  files: IosResultFiles
  transport: IosDemoTransport
  /** Trusted artifact-store snapshot provider, not a task-supplied local filename. */
  artifacts: { read(identity: { readonly artifactId: string; readonly sha256: string; readonly sizeBytes: number },
    maxBytes: number, signal: AbortSignal): Promise<Uint8Array> }
  runnerNodeId: string
  now: () => string
  /** Operator policy; applies to the total buffered inputs as well as individual videos. */
  maxInputBytes?: number
  maxOutputBytes?: number
}

/** Experimental orchestration seam. Local serialization is NOT physical/cross-process fencing. */
export class IosDemoProtocolAdapter implements IosProtocolDeviceAdapter {
  private readonly busy = new Set<string>()
  private readonly maxInputBytes: number
  private readonly maxOutputBytes: number
  constructor(private readonly options: IosDemoProtocolAdapterOptions) {
    this.maxInputBytes = options.maxInputBytes ?? 64 * 1024 * 1024
    this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024 * 1024
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(options.runnerNodeId)
      || [this.maxInputBytes, this.maxOutputBytes].some(limit => !Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_BYTES)) {
      throw new Error('INVALID_DEMO_ADAPTER_POLICY')
    }
  }
  private time(): string {
    const now = this.options.now()
    if (!Number.isFinite(Date.parse(now)) || new Date(now).toISOString() !== now) throw new Error('INVALID_ADAPTER_CLOCK')
    return now
  }
  private supported(environment: IosExecutionEnvironment): void {
    if (environment.application.bundleId !== BUNDLE_ID || environment.application.preparationMode !== 'xcode_project'
      || environment.template === null || environment.protocol.id !== PROTOCOL.id || environment.protocol.version !== PROTOCOL.version) {
      throw new Error('DEMO_PROTOCOL_UNSUPPORTED')
    }
  }
  private canonical(frozen: FrozenIosManifest): FrozenIosManifest {
    try {
      const { schemaVersion: _schema, videos, ...spec } = frozen.manifest
      const canonical = createIosExecutionManifest({ ...spec,
        videos: videos.map(({ inputPath: _input, outputPath: _output, resultPath: _result, ...video }) => video) })
      if (canonical.json !== frozen.json || canonical.sha256 !== frozen.sha256
        || !isDeepStrictEqual(canonical.manifest, frozen.manifest)) throw new Error('MANIFEST_INVALID')
      this.supported(canonical.manifest.environment)
      return canonical
    } catch (error) {
      if (error instanceof Error && error.message === 'DEMO_PROTOCOL_UNSUPPORTED') throw error
      throw new Error('MANIFEST_INVALID')
    }
  }
  private guard(frozen: FrozenIosManifest, signal: AbortSignal, stopping = false): void {
    if (signal.aborted) throw new Error('DEMO_OPERATION_ABORTED')
    const m = frozen.manifest
    const run = this.options.ledger.readRun(m.deviceRunId)
    const attempt = this.options.ledger.readAttempt(m.attemptId)
    const lease = this.options.ledger.readLease(m.deviceId)
    if (!run || !attempt || !lease || run.currentAttemptId !== m.attemptId || attempt.deviceRunId !== m.deviceRunId
      || attempt.manifest.sha256 !== frozen.sha256 || lease.attemptId !== m.attemptId || lease.leaseId !== m.leaseId
      || lease.fencingToken !== m.fencingToken) throw new Error('FENCING_MISMATCH')
    if (attempt.runnerNodeId !== this.options.runnerNodeId) throw new Error('RUNNER_OWNER_MISMATCH')
    const now = this.time()
    // A cancelled/expired reservation still needs a trusted stop; it must not start or collect.
    if (!stopping) {
      if (run.lifecycle !== 'running' || attempt.status !== 'running') throw new Error('ATTEMPT_NOT_RUNNING')
      if (Date.parse(now) >= Date.parse(lease.expiresAt)) throw new Error('LEASE_EXPIRED')
      if (Date.parse(now) >= Date.parse(m.deadlineAt)) throw new Error('EXECUTION_TIMEOUT')
    }
  }
  private scope(frozen: FrozenIosManifest): IosDemoScope {
    const m = frozen.manifest
    return Object.freeze({ deviceId: m.deviceId, bundleId: m.environment.application.bundleId,
      attemptId: m.attemptId, leaseId: m.leaseId, fencingToken: m.fencingToken })
  }
  private async exclusive<T>(frozen: FrozenIosManifest, signal: AbortSignal,
    action: (canonical: FrozenIosManifest) => Promise<T>, stopping = false): Promise<T> {
    const canonical = this.canonical(frozen)
    this.guard(canonical, signal, stopping)
    const deviceId = canonical.manifest.deviceId
    if (this.busy.has(deviceId)) throw new Error('DEMO_DEVICE_BUSY')
    this.busy.add(deviceId)
    try { return await action(canonical) } finally { this.busy.delete(deviceId) }
  }
  private async checked<T>(frozen: FrozenIosManifest, signal: AbortSignal, action: () => Promise<T>, stopping = false): Promise<T> {
    this.guard(frozen, signal, stopping)
    const value = await action()
    this.guard(frozen, signal, stopping)
    return value
  }
  async ready(run: IosRunSnapshot, signal: AbortSignal) {
    this.supported(run.spec.environment)
    if (signal.aborted) throw new Error('DEMO_OPERATION_ABORTED')
    const deviceId = run.spec.deviceId
    if (this.busy.has(deviceId)) throw new Error('DEMO_DEVICE_BUSY')
    this.busy.add(deviceId)
    try {
      const ready = await this.options.transport.probe(Object.freeze({ deviceId, bundleId: BUNDLE_ID }), signal)
      if (signal.aborted) throw new Error('DEMO_OPERATION_ABORTED')
      return ready
    } finally { this.busy.delete(deviceId) }
  }
  async start(frozen: FrozenIosManifest, signal: AbortSignal): Promise<void> {
    return this.exclusive(frozen, signal, async canonical => {
      const m = canonical.manifest; const scope = this.scope(canonical)
      if (m.videos.reduce((total, video) => total + video.sizeBytes, 0) > this.maxInputBytes) throw new Error('INPUT_TOO_LARGE')
      const inputs: Buffer[] = []
      // Verify ALL input identities before making the first remote mutation.
      for (const video of m.videos) {
        const data = await this.checked(canonical, signal, () => this.options.artifacts.read(Object.freeze({ artifactId: video.artifactId,
          sha256: video.inputSha256, sizeBytes: video.sizeBytes }), this.maxInputBytes, signal))
        if (!(data instanceof Uint8Array) || data.byteLength > this.maxInputBytes) throw new Error('INPUT_TOO_LARGE')
        const copy = Buffer.from(data)
        if (copy.byteLength !== video.sizeBytes || hash(copy) !== video.inputSha256) throw new Error('INPUT_IDENTITY_MISMATCH')
        inputs.push(copy)
      }
      const root = `${REMOTE_PREFIX}attempts/${m.attemptId}`
      await this.checked(canonical, signal, () => this.options.transport.prepareAttempt(scope, root, signal))
      for (const [index, video] of m.videos.entries()) {
        await this.checked(canonical, signal, () => this.options.transport.write(scope, REMOTE_PREFIX + video.inputPath, inputs[index], signal))
      }
      const manifestPath = `${root}/test-manifest.json`
      await this.checked(canonical, signal, () => this.options.transport.write(scope, manifestPath, Buffer.from(canonical.json), signal))
      // Read back AFTER all writes: a successful push (or matching remote size)
      // does not establish byte identity. The Demo still rechecks before SDK use.
      const verifyTransferred = async (path: string, sizeBytes: number, sha256: string, kind: 'INPUT' | 'MANIFEST') => {
        const bytes = await this.checked(canonical, signal, () => this.options.transport.read(scope, path, sizeBytes, signal))
        if (bytes === null) throw new Error(`${kind}_TRANSFER_MISSING`)
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== sizeBytes || hash(bytes) !== sha256) {
          throw new Error(`${kind}_TRANSFER_IDENTITY_MISMATCH`)
        }
      }
      for (const video of m.videos) {
        await verifyTransferred(REMOTE_PREFIX + video.inputPath, video.sizeBytes, video.inputSha256, 'INPUT')
      }
      await verifyTransferred(manifestPath, Buffer.byteLength(canonical.json), canonical.sha256, 'MANIFEST')
      await this.checked(canonical, signal, () => this.options.transport.launch(scope,
        Object.freeze({ manifestPath, manifestSha256: canonical.sha256 }), signal))
    })
  }
  async collectOutputs(frozen: FrozenIosManifest, taskVideoId: string, signal: AbortSignal): Promise<{ status: 'pending' | 'imported' }> {
    return this.exclusive(frozen, signal, async canonical => {
      const video = canonical.manifest.videos.find(entry => entry.taskVideoId === taskVideoId)
      if (!video) throw new Error('VIDEO_NOT_FOUND')
      const scope = this.scope(canonical)
      const read = async (path: string, limit: number) => {
        const bytes = await this.checked(canonical, signal, () => this.options.transport.read(scope, REMOTE_PREFIX + path, limit, signal))
        if (bytes === null) return null
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > limit) throw new Error('FILE_TOO_LARGE')
        return Buffer.from(bytes)
      }
      const markerPath = video.resultPath + '.complete'
      const completionBytes = await read(markerPath, 4096)
      if (completionBytes === null) return { status: 'pending' }
      const resultBytes = await read(video.resultPath, 64 * 1024)
      if (resultBytes === null) throw new Error('RESULT_SNAPSHOT_INCOMPLETE')
      const outputBytes = await read(video.outputPath, this.maxOutputBytes)
      const markerAgain = await read(markerPath, 4096)
      if (markerAgain === null || !completionBytes.equals(markerAgain)) throw new Error('RESULT_SNAPSHOT_CHANGED')
      await this.checked(canonical, signal, () => this.options.files.importSnapshot(canonical, taskVideoId,
        { completionBytes, resultBytes, ...(outputBytes === null ? {} : { outputBytes }) }))
      return { status: 'imported' }
    })
  }
  async stop(frozen: FrozenIosManifest, signal: AbortSignal): Promise<IosIdleProof> {
    return this.exclusive(frozen, signal, async canonical => {
      const scope = this.scope(canonical)
      const stopped = await this.checked(canonical, signal, () => this.options.transport.stop(scope, signal), true)
      if (stopped.noActiveOperations !== true) throw new Error('DEMO_IDLE_UNPROVEN')
      const m = canonical.manifest
      await this.checked(canonical, signal, () => this.options.transport.cleanupAttempt(scope,
        `${REMOTE_PREFIX}attempts/${m.attemptId}`, signal), true)
      return { attemptId: m.attemptId, leaseId: m.leaseId, fencingToken: m.fencingToken,
        noActiveOperations: true, observedAt: this.time() }
    }, true)
  }
}
