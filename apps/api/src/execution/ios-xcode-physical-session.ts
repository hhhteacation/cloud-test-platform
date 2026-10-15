import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DeviceRunExecution } from '../database/contracts.js'
import type { IosExecutionIdleProof, IosExecutionLeaseClaim, IosTaskExecutionLeaseStore } from '../database/stores/ios-task-execution-lease-store.js'
import type { IosSignedProductVerifier, VerifiedIosInstallProduct } from '../ios/signed-product-verifier.js'
import type { ProcessRunner } from '../process.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosAfcDemoTransport } from './ios-afc-demo-transport.js'
import { IosDemoProcessControl } from './ios-demo-process-control.js'
import { IosDemoProcessGate } from './ios-demo-process-gate.js'
import type { IosDemoDeviceGate } from './ios-afc-demo-transport.js'
import type { IosExecutionEnvironment } from './ios-result-contract.js'
import { IosDeviceClient } from './ios-device-client.js'
import { IosDeviceFence } from './ios-device-fence.js'
import { IosXcodeAppOperations } from './ios-xcode-app-operations.js'
import type { IosXcodeExecutionContext } from './ios-xcode-execution-adapter.js'
import { IosXcodePhysicalAuthority } from './ios-xcode-physical-authority.js'

export interface IosXcodePhysicalSessionOptions {
  claim: IosExecutionLeaseClaim
  execution: DeviceRunExecution
  /** Host must resolve this from the registry and a fresh durable observation. */
  device: { deviceId: string; udid: string; deviceIdentifier: string }
  manifest: IosXcodeExecutionContext['manifest']
  artifacts: IosXcodeExecutionContext['artifacts']
  files: IosXcodeExecutionContext['files']
  leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable' | 'get'>
  verifier: Pick<IosSignedProductVerifier, 'withVerifiedProduct'>
  fence: IosDeviceFence
  runner: ProcessRunner
  afc: { afcPythonPath: string; afcToolPath: string }
  probe: IosDemoDeviceGate['probe']
  now?: () => string
}

type State = 'new' | 'installed' | 'verifying' | 'stopping' | 'stopped' | 'cleaning' | 'cleaned' | 'observing' | 'idle' | 'releasing' | 'released' | 'failed'

/** Concrete, opt-in physical composition for Host.open. It constructs every
 * device client from ONE frozen target and uses ONE authority, with no outer
 * transport wrapper (which would deadlock). No gates, environment snapshots,
 * production activation or live runner are manufactured here. */
export class IosXcodePhysicalSession {
  readonly context: IosXcodeExecutionContext
  private readonly claim: IosExecutionLeaseClaim
  private readonly execution: DeviceRunExecution
  private readonly binding: IosXcodePhysicalSessionOptions['device']
  private readonly authority: IosXcodePhysicalAuthority
  private readonly scope
  private state: State = 'new'
  private installing = false
  private installation?: { appPath: string; signal: AbortSignal; pending?: Promise<{ rawOutput: string }> }
  private process?: IosDemoProcessControl
  private transport?: IosAfcDemoTransport
  private readonly now: () => string
  private readonly application: IosExecutionEnvironment['application']
  private readonly afcPolicy: IosXcodePhysicalSessionOptions['afc']

  constructor(private readonly options: IosXcodePhysicalSessionOptions) {
    this.claim = Object.freeze(structuredClone(options.claim))
    this.execution = structuredClone(options.execution)
    this.binding = Object.freeze(structuredClone(options.device))
    this.now = options.now ?? (() => new Date().toISOString())
    const c = this.claim, e = this.execution, d = this.binding
    if (d.deviceId !== c.deviceId || d.udid !== e.deviceSerial
      || createHash('sha256').update(d.udid.toUpperCase()).digest('hex') !== c.targetKey
      || !/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(d.udid)
      || !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(d.deviceIdentifier)) {
      throw new Error('IOS_XCODE_SESSION_DEVICE_MISMATCH')
    }
    const manifest = structuredClone(options.manifest)
    this.application = Object.freeze(structuredClone(manifest.manifest.environment.application))
    this.afcPolicy = Object.freeze({ ...options.afc })
    this.scope = Object.freeze({ deviceId: c.deviceId, bundleId: c.bundleId, attemptId: manifest.manifest.attemptId,
      leaseId: c.leaseId, fencingToken: c.fencingToken })
    this.authority = new IosXcodePhysicalAuthority(options.leases, options.fence, options.verifier)
    const device = new IosDeviceClient(d.udid, options.runner)
    this.context = {
      manifest, device: { installApp: (appPath, request) => {
        this.authority.assertExclusive(this.claim, 'installing')
        const installation = this.installation
        if (this.state !== 'new' || !this.installing || !installation || installation.pending
          || appPath !== installation.appPath || request?.signal !== installation.signal) throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
        installation.pending = device.installApp(appPath, request)
        // The verifier callback also awaits this promise, even if its installer
        // forgets to await the device call. Never delete the verified copy early.
        void installation.pending.catch(() => undefined)
        return installation.pending
      } }, artifacts: options.artifacts, files: options.files,
      authority: {
        assertActive: claim => { this.match(claim); this.authority.assertActive(this.claim) },
        runExclusive: (claim, signal, action) => {
          this.match(claim)
          if (this.state === 'new') return this.authority.runExclusive(this.claim, signal, action)
          // The only post-install callback admitted here is host verification,
          // while SQL still grants installation-only authority. Block transport
          // and replay while it is queued/running; never manufacture gates.
          if (this.state !== 'installed' || this.installing) throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
          this.options.leases.assertExecutable(this.claim, 'installing')
          this.state = 'verifying'
          return this.authority.runExclusive(this.claim, signal, async () => {
            this.authority.assertExclusive(this.claim, 'installing')
            const result = await action()
            this.authority.assertExclusive(this.claim, 'installing')
            if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
            this.state = 'installed'
            return result
          }).catch(error => { this.state = 'failed'; throw error })
        },
        withVerifiedProduct: async (claim, execution, signal, install) => {
          this.match(claim)
          if (!isDeepStrictEqual(execution, this.execution) || this.state !== 'new' || this.installing) throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
          this.installing = true
          try {
            return await this.authority.withVerifiedProduct(this.claim, this.execution, signal, async product => {
              const identity = Object.freeze(structuredClone(product))
              this.validateProduct(identity)
              const installation = { appPath: identity.appPath, signal, pending: undefined as Promise<{ rawOutput: string }> | undefined }
              this.installation = installation
              let value: Awaited<ReturnType<typeof install>>
              try {
                value = await install(identity)
                if (!installation.pending) throw new Error('IOS_XCODE_SESSION_INSTALL_REQUIRED')
              } finally { await installation.pending }
              this.authority.assertExclusive(this.claim, 'installing')
              if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
              this.bindInstalledProduct(identity, device)
              this.state = 'installed'
              return value
            })
          } catch (error) { this.state = 'failed'; throw error } finally { this.installing = false; this.installation = undefined }
        },
        releaseAfterIdle: claim => this.releaseAfterIdle(claim),
      },
      transport: {
        prepareAttempt: (scope, root, signal) => this.active(() => this.transport!.prepareAttempt(scope, root, signal)),
        write: (scope, path, bytes, signal) => this.active(() => this.transport!.write(scope, path, bytes, signal)),
        read: (scope, path, maxBytes, signal) => this.active(() => this.transport!.read(scope, path, maxBytes, signal)),
        launch: (scope, request, signal) => this.active(() => this.transport!.launch(scope, request, signal)),
        stop: async (scope, signal) => {
          if (this.state !== 'installed') throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
          this.state = 'stopping'
          try {
            const stopped = await this.transport!.stop(scope, signal)
            if (!stopped.noActiveOperations) throw new Error('IOS_XCODE_IDLE_NOT_CONFIRMED')
            this.state = 'stopped'; return stopped
          } catch (error) { this.state = 'failed'; throw error }
        },
        cleanupAttempt: async (scope, root, signal) => {
          if (this.state !== 'stopped') throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
          this.state = 'cleaning'
          try { await this.transport!.cleanupAttempt(scope, root, signal); this.state = 'cleaned' }
          catch (error) { this.state = 'failed'; throw error }
        },
      },
    }
    // Validate canonical manifest and full claim/execution/video identity before
    // creating a fence or allowing ANY device commands.
    new IosXcodeAppOperations({ ...this.context, claim: c, execution: e, now: this.now })
  }

  private match(claim: IosExecutionLeaseClaim) {
    if (!isDeepStrictEqual(claim, this.claim)) throw new Error('IOS_XCODE_SESSION_CLAIM_MISMATCH')
  }
  private validateProduct(product: Readonly<VerifiedIosInstallProduct>) {
    const app = this.application
    if (product.acceptedAppPath !== this.execution.apkPath || product.bundleId !== this.claim.bundleId
      || product.productSha256 !== this.claim.productSha256 || product.applicationArtifactId !== app.artifactId
      || product.version !== app.version) throw new Error('IOS_XCODE_SIGNED_PRODUCT_MISMATCH')
    // Validate executable/version/registry identifier before installation.
    new IosDemoProcessControl({ udid: this.binding.udid, deviceIdentifier: this.binding.deviceIdentifier, bundleId: product.bundleId, version: product.version,
      bundleVersion: product.bundleVersion, executableName: product.executableName }, this.options.runner, this.now)
  }
  private bindInstalledProduct(product: Readonly<VerifiedIosInstallProduct>, device: IosDeviceClient) {
    this.process = new IosDemoProcessControl({ udid: this.binding.udid, deviceIdentifier: this.binding.deviceIdentifier, bundleId: product.bundleId, version: product.version,
      bundleVersion: product.bundleVersion, executableName: product.executableName }, this.options.runner, this.now)
    const gate = new IosDemoProcessGate({ process: this.process, authority: this.authority, claim: this.claim,
      scope: this.scope, probe: this.options.probe })
    this.transport = new IosAfcDemoTransport({ deviceId: this.binding.deviceId, device, gate,
      afc: new IosAfcClient(this.options.runner, this.afcPolicy, this.binding.udid, this.claim.bundleId) })
  }
  private async active<T>(action: () => Promise<T>): Promise<T> {
    if (this.state !== 'installed') throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
    return action()
  }

  /** Independent fresh query after scoped AFC cleanup has actually settled.
   * Closes admission synchronously; no new AFC/launch can invalidate this proof. */
  async proveIdle(claim: IosExecutionLeaseClaim, execution: DeviceRunExecution, signal: AbortSignal): Promise<IosExecutionIdleProof> {
    this.match(claim)
    if (!isDeepStrictEqual(execution, this.execution) || this.state !== 'cleaned') throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
    this.state = 'observing'
    try {
      const observed = await this.authority.runExclusive(this.claim, signal, async () => {
        this.authority.assertExclusive(this.claim, 'releasing')
        const startedAt = Date.parse(this.now())
        const observation = await this.process!.observe(signal)
        this.authority.assertExclusive(this.claim, 'releasing')
        const stamp = Date.parse(observation.observedAt), now = Date.parse(this.now())
        if (signal.aborted || !isDeepStrictEqual(observation.target, this.process!.target)
          || !observation.demoProcessAbsent || observation.processIds.length !== 0
          || ![startedAt, stamp, now].every(Number.isFinite) || stamp < startedAt || stamp > now || now - stamp > 30_000) {
          throw new Error('IOS_XCODE_IDLE_NOT_CONFIRMED')
        }
        return observation
      })
      this.state = 'idle'
      return { leaseId: this.claim.leaseId, fencingToken: this.claim.fencingToken,
        target: { udid: this.binding.udid, bundleId: this.claim.bundleId }, noActiveOperations: true, observedAt: observed.observedAt }
    } catch (error) { this.state = 'failed'; throw error }
  }

  private async releaseAfterIdle(claim: IosExecutionLeaseClaim) {
    this.match(claim)
    if (this.state !== 'idle') throw new Error('IOS_XCODE_SESSION_STAGE_INVALID')
    const lease = this.options.leases.get(this.claim.leaseId)
    if (!lease || lease.phase !== 'released' || !lease.releasedAt || lease.recoveryRequired
      || lease.fencingToken !== this.claim.fencingToken || lease.targetKey !== this.claim.targetKey
      || lease.ownerId !== this.claim.ownerId || lease.taskId !== this.claim.taskId || lease.runId !== this.claim.runId
      || lease.deviceId !== this.claim.deviceId || lease.bundleId !== this.claim.bundleId || lease.requestId !== this.claim.requestId
      || lease.productSha256 !== this.claim.productSha256 || lease.specificationSha256 !== this.claim.specificationSha256) {
      throw new Error('IOS_XCODE_SESSION_DURABLE_RELEASE_REQUIRED')
    }
    this.state = 'releasing'
    try { await this.authority.releaseAfterIdle(this.claim); this.state = 'released' }
    catch (error) { this.state = 'failed'; throw error }
  }
}
