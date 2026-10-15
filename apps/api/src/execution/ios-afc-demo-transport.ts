import { constants } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IosAfcClient } from './ios-afc-client.js'
import type { IosDeviceClient } from './ios-device-client.js'
import type { IosDemoScope, IosDemoTransport } from './ios-demo-protocol-adapter.js'

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const BUNDLE = 'com.morphoinc.VideoStabilizerDemoAPO'
const MAX_BYTES = 256 * 1024 * 1024

/** Operator-owned authority, NOT a callback from the Demo or task payload.
 * runExclusive must recheck current lease/fencing and hold cross-process physical
 * device exclusivity until operation actually settles (not just until abort).
 * probe must independently bind installed app/SDK/resources to trusted evidence.
 * stop must stop/observe the application independently; CLI success alone is not idle.
 * No production gate implementation is enabled by this module.
 */
export interface IosDemoDeviceGate {
  probe: IosDemoTransport['probe']
  runExclusive<T>(scope: IosDemoScope, signal: AbortSignal, operation: () => Promise<T>, phase: 'active' | 'stop' | 'cleanup'): Promise<T>
  stop(scope: IosDemoScope, signal: AbortSignal): Promise<{ noActiveOperations: boolean }>
}
export interface IosAfcDemoTransportOptions {
  /** Registry-resolved device binding; afc and device clients must target this same device. */
  deviceId: string
  afc: Pick<IosAfcClient, 'prepareAttempt' | 'pushExclusive' | 'pullBounded' | 'cleanupAttempt'>
  device: Pick<IosDeviceClient, 'launchApp'>
  gate: IosDemoDeviceGate
}

/** Concrete command/file mapping, opt-in only: never imports a live CLI runner. */
export class IosAfcDemoTransport implements IosDemoTransport {
  private busy = false
  private idleScope: string | null = null
  constructor(private readonly options: IosAfcDemoTransportOptions) {
    if (!ID.test(options.deviceId) || !options.gate) throw new Error('INVALID_DEMO_TRANSPORT_POLICY')
  }
  private scope(scope: IosDemoScope): IosDemoScope {
    if (scope.deviceId !== this.options.deviceId || scope.bundleId !== BUNDLE
      || !ID.test(scope.attemptId) || !ID.test(scope.leaseId) || !Number.isSafeInteger(scope.fencingToken) || scope.fencingToken < 1) {
      throw new Error('DEMO_TRANSPORT_SCOPE_MISMATCH')
    }
    return Object.freeze({ deviceId: scope.deviceId, bundleId: scope.bundleId, attemptId: scope.attemptId,
      leaseId: scope.leaseId, fencingToken: scope.fencingToken })
  }
  private root(scope: IosDemoScope) { return `Documents/compat-platform/attempts/${scope.attemptId}` }
  private path(scope: IosDemoScope, path: string, action: 'read' | 'write'): string {
    const root = this.root(scope)
    const suffix = path.startsWith(root + '/') ? path.slice(root.length + 1) : ''
    const safe = action === 'write' ? /^(?:test-manifest\.json|inputs\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.mp4)$/
      : /^(?:test-manifest\.json|inputs\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.mp4|outputs\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.mp4|results\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.json(?:\.complete)?)$/
    if (!safe.test(suffix)) throw new Error('DEMO_TRANSPORT_PATH_INVALID')
    return path
  }
  private limit(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BYTES) throw new Error('DEMO_TRANSPORT_BYTE_LIMIT')
  }
  private async exclusive<T>(scope: IosDemoScope, signal: AbortSignal, phase: 'active' | 'stop' | 'cleanup', operation: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
    if (this.busy) throw new Error('DEMO_TRANSPORT_BUSY')
    this.busy = true
    try {
      return await this.options.gate.runExclusive(scope, signal, async () => {
        if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
        const value = await operation()
        if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
        return value
      }, phase)
    } finally { this.busy = false }
  }
  private async staged<T>(operation: (file: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'ios-demo-afc-'))
    try { return await operation(join(dir, 'snapshot')) } finally { await rm(dir, { recursive: true, force: true }) }
  }
  async probe(request: { readonly deviceId: string; readonly bundleId: string }, signal: AbortSignal) {
    if (request.deviceId !== this.options.deviceId || request.bundleId !== BUNDLE) throw new Error('DEMO_TRANSPORT_SCOPE_MISMATCH')
    if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
    if (this.busy) throw new Error('DEMO_TRANSPORT_BUSY')
    this.busy = true
    try {
      const result = await this.options.gate.probe(Object.freeze({ ...request }), signal)
      if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
      return result
    } finally { this.busy = false }
  }
  async prepareAttempt(input: IosDemoScope, remoteRoot: string, signal: AbortSignal) {
    const scope = this.scope(input)
    if (remoteRoot !== this.root(scope)) throw new Error('DEMO_TRANSPORT_PATH_INVALID')
    return this.exclusive(scope, signal, 'active', async () => {
      this.idleScope = null
      await this.options.afc.prepareAttempt(remoteRoot, signal)
    })
  }
  async write(input: IosDemoScope, remotePath: string, bytes: Uint8Array, signal: AbortSignal) {
    const scope = this.scope(input); const path = this.path(scope, remotePath, 'write')
    if (!(bytes instanceof Uint8Array)) throw new Error('DEMO_TRANSPORT_BYTE_LIMIT')
    this.limit(bytes.byteLength)
    const snapshot = Buffer.from(bytes)
    return this.exclusive(scope, signal, 'active', () => this.staged(async file => {
      this.idleScope = null
      await writeFile(file, snapshot, { flag: 'wx', mode: 0o600 })
      if (signal.aborted) throw new Error('DEMO_TRANSPORT_ABORTED')
      await this.options.afc.pushExclusive(file, path, snapshot.byteLength, signal)
    }))
  }
  async launch(input: IosDemoScope, request: { readonly manifestPath: string; readonly manifestSha256: string }, signal: AbortSignal) {
    const scope = this.scope(input)
    if (request.manifestPath !== this.root(scope) + '/test-manifest.json' || !/^[a-f0-9]{64}$/.test(request.manifestSha256)) throw new Error('DEMO_TRANSPORT_LAUNCH_INVALID')
    // The SceneDelegate interprets manifest relative to Documents, not container root.
    const payloadUrl = 'morpho-stabilizer://run?' + new URLSearchParams({ manifest: request.manifestPath.slice('Documents/'.length), sha256: request.manifestSha256 })
    return this.exclusive(scope, signal, 'active', async () => {
      this.idleScope = null
      await this.options.device.launchApp(scope.bundleId, { payloadUrl, signal })
    })
  }
  async read(input: IosDemoScope, remotePath: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null> {
    const scope = this.scope(input); const path = this.path(scope, remotePath, 'read'); this.limit(maxBytes)
    return this.exclusive(scope, signal, 'active', () => this.staged(async file => {
      if (!await this.options.afc.pullBounded(path, file, maxBytes, signal)) return null
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error('DEMO_TRANSPORT_SNAPSHOT_INVALID')
        const bytes = Buffer.alloc(info.size)
        let offset = 0
        while (offset < bytes.length) {
          const read = await handle.read(bytes, offset, bytes.length - offset, offset)
          if (!read.bytesRead) throw new Error('DEMO_TRANSPORT_SNAPSHOT_INVALID')
          offset += read.bytesRead
        }
        const after = await handle.stat()
        if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('DEMO_TRANSPORT_SNAPSHOT_INVALID')
        return bytes
      } finally { await handle.close() }
    }))
  }
  async stop(input: IosDemoScope, signal: AbortSignal) {
    const scope = this.scope(input)
    return this.exclusive(scope, signal, 'stop', async () => {
      this.idleScope = null
      const proof = await this.options.gate.stop(scope, signal)
      if (proof.noActiveOperations === true && !signal.aborted) this.idleScope = JSON.stringify(scope)
      return { noActiveOperations: proof.noActiveOperations === true }
    })
  }
  async cleanupAttempt(input: IosDemoScope, remoteRoot: string, signal: AbortSignal) {
    const scope = this.scope(input)
    if (remoteRoot !== this.root(scope)) throw new Error('DEMO_TRANSPORT_PATH_INVALID')
    return this.exclusive(scope, signal, 'cleanup', async () => {
      if (this.idleScope !== JSON.stringify(scope)) throw new Error('DEMO_TRANSPORT_IDLE_UNPROVEN')
      await this.options.afc.cleanupAttempt(remoteRoot, signal)
    })
  }
}
