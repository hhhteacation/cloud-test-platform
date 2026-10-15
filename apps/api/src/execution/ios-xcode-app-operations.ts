import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import type { VerifiedIosInstallProduct } from '../ios/signed-product-verifier.js'
import type { IosDeviceClient } from './ios-device-client.js'
import type { IosDemoScope, IosDemoTransport } from './ios-demo-protocol-adapter.js'
import { createIosExecutionManifest, type FrozenIosManifest } from './ios-result-contract.js'

const BUNDLE = 'com.morphoinc.VideoStabilizerDemoAPO'
const PREFIX = 'Documents/compat-platform/'
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Operator-owned fence, never derived from an HTTP payload or Demo JSON.
 * assertActive rechecks the durable claim/phase/deadline on EVERY action.
 * runExclusive holds physical-device exclusivity until the operation settles,
 * including after cancellation. The transport must use the SAME authority.
 */
export interface IosXcodeAppAuthority {
  assertActive(claim: IosExecutionLeaseClaim): void
  runExclusive<T>(claim: IosExecutionLeaseClaim, signal: AbortSignal, action: () => Promise<T>): Promise<T>
  /** Reverify into a private copy; keep it alive until the awaited callback
   * settles, including cancellation. Never install the mutable accepted path. */
  withVerifiedProduct<T>(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal,
    install: (product: Readonly<VerifiedIosInstallProduct>) => Promise<T>): Promise<T>
  /** Called after the durable SQL lease is released with physical idle proof. */
  releaseAfterIdle?(claim: IosExecutionLeaseClaim): Promise<void>
}

export interface IosXcodeAppOperationsOptions {
  claim: IosExecutionLeaseClaim
  execution: DeviceRunExecution
  manifest: FrozenIosManifest
  /** Both clients must be registry-bound to execution.deviceSerial and bundleId. */
  device: Pick<IosDeviceClient, 'installApp'>
  transport: Pick<IosDemoTransport, 'prepareAttempt' | 'write' | 'read' | 'launch'>
  authority: IosXcodeAppAuthority
  artifacts: { read(identity: { readonly artifactId: string; readonly sha256: string; readonly sizeBytes: number }, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> }
  now?: () => string
  maxInputBytes?: number
}

/** One instance per admitted formal lease. Concrete install / verified AFC
 * transfer / manifest launch stages; NOT a replacement for SDK/result/idle
 * authorities. No live runner or production queue is enabled by importing it.
 * The original Documents-scanning Demo does NOT support this manifest protocol.
 */
export class IosXcodeAppOperations {
  private readonly claim: IosExecutionLeaseClaim
  private readonly execution: DeviceRunExecution
  private readonly frozen: FrozenIosManifest
  private readonly scope: IosDemoScope
  private readonly maxInputBytes: number
  private state: 'new' | 'installing' | 'installed' | 'transferring' | 'transferred' | 'launching' | 'launched' = 'new'

  constructor(private readonly options: IosXcodeAppOperationsOptions) {
    this.claim = Object.freeze({ ...options.claim })
    this.execution = structuredClone(options.execution)
    this.maxInputBytes = options.maxInputBytes ?? 64 * 1024 * 1024
    if (!Number.isSafeInteger(this.maxInputBytes) || this.maxInputBytes < 1 || this.maxInputBytes > 256 * 1024 * 1024) throw new Error('IOS_XCODE_INPUT_POLICY_INVALID')
    try {
      const { schemaVersion: _schema, videos, ...spec } = options.manifest.manifest
      this.frozen = createIosExecutionManifest({ ...spec, videos: videos.map(({ inputPath: _in, outputPath: _out, resultPath: _result, ...video }) => video) })
      if (this.frozen.json !== options.manifest.json || this.frozen.sha256 !== options.manifest.sha256
        || !isDeepStrictEqual(this.frozen.manifest, options.manifest.manifest)) throw new Error('invalid')
    } catch { throw new Error('IOS_XCODE_MANIFEST_INVALID') }
    const m = this.frozen.manifest, e = this.execution, c = this.claim
    if (e.platform !== 'ios' || e.taskId !== c.taskId || e.runId !== c.runId || e.deviceId !== c.deviceId
      || m.taskId !== c.taskId || m.deviceRunId !== c.runId || m.deviceId !== c.deviceId
      || m.leaseId !== c.leaseId || m.fencingToken !== c.fencingToken
      || !/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(e.deviceSerial)
      || hash(e.deviceSerial.toUpperCase()) !== c.targetKey || e.apkPackageName !== c.bundleId
      || m.environment.application.bundleId !== c.bundleId || m.environment.application.sha256 !== c.productSha256
      || !path.isAbsolute(e.apkPath) || path.extname(e.apkPath) !== '.app') throw new Error('IOS_XCODE_APP_IDENTITY_MISMATCH')
    if (c.bundleId !== BUNDLE || m.environment.application.preparationMode !== 'xcode_project' || !m.environment.template
      || m.environment.protocol.id !== 'morpho-video-stabilizer-manifest-ios' || m.environment.protocol.version !== '1') throw new Error('IOS_XCODE_DEMO_PROTOCOL_UNSUPPORTED')
    if (m.videos.length !== e.videos.length || m.videos.some((video, i) => video.taskVideoId !== e.videos[i].taskVideoId
      || video.artifactId !== e.videos[i].artifactId || video.sequence !== i + 1 || e.videos[i].sequence !== i)) throw new Error('IOS_XCODE_VIDEO_SNAPSHOT_MISMATCH')
    this.scope = Object.freeze({ deviceId: c.deviceId, bundleId: c.bundleId, attemptId: m.attemptId, leaseId: c.leaseId, fencingToken: c.fencingToken })
  }

  private check(signal: AbortSignal) {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
    const now = (this.options.now ?? (() => new Date().toISOString()))()
    if (!Number.isFinite(Date.parse(now)) || new Date(now).toISOString() !== now) throw new Error('IOS_XCODE_CLOCK_INVALID')
    if (Date.parse(now) >= Date.parse(this.frozen.manifest.deadlineAt)) throw new Error('IOS_XCODE_EXECUTION_DEADLINE_EXCEEDED')
    // claim.leaseDeadlineAt is the original snapshot; renewal is checked in the
    // durable authority, not against that stale timestamp.
    this.options.authority.assertActive(this.claim)
  }
  private async checked<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    this.check(signal)
    const value = await action()
    this.check(signal)
    return value
  }

  async install(signal: AbortSignal): Promise<void> {
    if (this.state !== 'new') throw new Error('IOS_XCODE_APP_STAGE_INVALID')
    this.check(signal)
    this.state = 'installing'
    await this.checked(signal, () => this.options.authority.runExclusive(this.claim, signal, async () => {
      await this.checked(signal, () => this.options.authority.withVerifiedProduct(this.claim, structuredClone(this.execution), signal, async product => {
        this.check(signal)
        const application = this.frozen.manifest.environment.application
        if (!path.isAbsolute(product.appPath) || !product.appPath.endsWith('.app') || product.appPath === product.acceptedAppPath
          || product.acceptedAppPath !== this.execution.apkPath || product.bundleId !== this.claim.bundleId || product.productSha256 !== this.claim.productSha256
          || product.applicationArtifactId !== application.artifactId || product.version !== application.version) throw new Error('IOS_XCODE_SIGNED_PRODUCT_MISMATCH')
        await this.checked(signal, () => this.options.device.installApp(product.appPath, { signal }))
      }))
    }))
    this.state = 'installed'
  }

  async transferVideos(signal: AbortSignal): Promise<void> {
    if (this.state !== 'installed') throw new Error('IOS_XCODE_APP_STAGE_INVALID')
    this.check(signal)
    this.state = 'transferring'
    const m = this.frozen.manifest
    if (m.videos.reduce((total, video) => total + video.sizeBytes, 0) > this.maxInputBytes) throw new Error('IOS_XCODE_INPUT_TOO_LARGE')
    const inputs: Buffer[] = []
    // All local identities must pass BEFORE creating the remote attempt root.
    for (const video of m.videos) {
      const bytes = await this.checked(signal, () => this.options.artifacts.read(Object.freeze({ artifactId: video.artifactId,
        sha256: video.inputSha256, sizeBytes: video.sizeBytes }), this.maxInputBytes, signal))
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > this.maxInputBytes) throw new Error('IOS_XCODE_INPUT_TOO_LARGE')
      const copy = Buffer.from(bytes)
      if (copy.byteLength !== video.sizeBytes || hash(copy) !== video.inputSha256) throw new Error('IOS_XCODE_INPUT_IDENTITY_MISMATCH')
      inputs.push(copy)
    }
    const root = `${PREFIX}attempts/${m.attemptId}`
    await this.checked(signal, () => this.options.transport.prepareAttempt(this.scope, root, signal))
    for (const [i, video] of m.videos.entries()) {
      await this.checked(signal, () => this.options.transport.write(this.scope, PREFIX + video.inputPath, inputs[i], signal))
    }
    const manifestPath = root + '/test-manifest.json'
    await this.checked(signal, () => this.options.transport.write(this.scope, manifestPath, Buffer.from(this.frozen.json), signal))
    const verify = async (remotePath: string, size: number, sha256: string) => {
      const bytes = await this.checked(signal, () => this.options.transport.read(this.scope, remotePath, size, signal))
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size || hash(bytes) !== sha256) throw new Error('IOS_XCODE_TRANSFER_IDENTITY_MISMATCH')
    }
    for (const video of m.videos) await verify(PREFIX + video.inputPath, video.sizeBytes, video.inputSha256)
    await verify(manifestPath, Buffer.byteLength(this.frozen.json), this.frozen.sha256)
    this.state = 'transferred'
  }

  async launch(signal: AbortSignal): Promise<void> {
    if (this.state !== 'transferred') throw new Error('IOS_XCODE_APP_STAGE_INVALID')
    this.check(signal)
    this.state = 'launching'
    await this.checked(signal, () => this.options.transport.launch(this.scope, Object.freeze({
      manifestPath: `${PREFIX}attempts/${this.scope.attemptId}/test-manifest.json`, manifestSha256: this.frozen.sha256,
    }), signal))
    this.state = 'launched'
  }
}
