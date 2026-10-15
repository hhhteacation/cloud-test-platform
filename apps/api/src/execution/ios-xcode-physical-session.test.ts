import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ProcessRunner } from '../process.js'
import { IosDeviceFence } from './ios-device-fence.js'
import { IosXcodeAppOperations } from './ios-xcode-app-operations.js'
import { ComposedIosXcodeExecutionAdapter } from './ios-xcode-execution-adapter.js'
import { IosResultFiles } from './ios-result-files.js'
import { IosXcodePhysicalSession, type IosXcodePhysicalSessionOptions } from './ios-xcode-physical-session.js'
import { resultFixture } from './test-support/ios-formal-result-fixture.js'

// Isolated SQL and synthetic CLI/signature/AFC responses, NOT physical acceptance.
const deviceIdentifier = '2F6E548B-D71A-5697-9C91-CCA6010EFD6A'
const appUrl = 'file:///private/var/containers/Bundle/Application/CDF90F09-7867-4AC6-9549-14BBECB80CFD/Demo.app/'
const signal = () => new AbortController().signal
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { resolve, promise } }

async function fixture(failedIndex = -1, installationAdmission = false) {
  const f = await resultFixture({ phase: 'acquired', installationAdmission })
  f.leases.transition(f.claim, 'installing')
  const execution = f.db.getDeviceRunExecution(f.claim.taskId, f.claim.runId)!
  const events: string[] = [], remote = new Map<string, Buffer>()
  let demoRunning = false, cleanupWait: Promise<void> | undefined, installWait: Promise<void> | undefined, queryWait: Promise<void> | undefined, installFails = false, cleanupFails = false
  const runner: ProcessRunner = { run: vi.fn(async (command, args) => {
    const success = { code: 0, stdout: '', stderr: '' }
    if (command === '/test/python') {
      const action = args[1]; events.push(action)
      expect(args.slice(2, 4)).toEqual([execution.deviceSerial, f.claim.bundleId])
      if (action === 'push-exclusive') remote.set(args[5], await readFile(args[4]))
      if (action === 'pull-bounded') {
        const bytes = remote.get(args[4]); if (!bytes) return { ...success, code: 3 }
        await writeFile(args[5], bytes)
      }
      if (action === 'cleanup-attempt') { await cleanupWait; if (cleanupFails) throw new Error('synthetic cleanup failure'); remote.clear() }
      return success
    }
    expect(command).toBe('xcrun')
    expect(args[args.indexOf('--device') + 1]).toBe(execution.deviceSerial)
    if (args.includes('install')) { events.push('install'); await installWait; if (installFails) return { ...success, code: 1 }; return success }
    if (args.includes('launch')) {
      events.push('launch'); demoRunning = true
      for (const [i, video] of f.manifest.manifest.videos.entries()) {
        const evidence = f.evidence(i, i === failedIndex)
        remote.set('Documents/compat-platform/' + video.resultPath, evidence.resultBytes)
        remote.set('Documents/compat-platform/' + video.resultPath + '.complete', evidence.completionBytes)
        if (evidence.outputBytes) remote.set('Documents/compat-platform/' + video.outputPath, evidence.outputBytes)
      }
      return success
    }
    const kind = args[3]; events.push(kind)
    let result: unknown
    if (kind === 'details') result = { identifier: deviceIdentifier,
      hardwareProperties: { udid: execution.deviceSerial, platform: 'iOS', deviceType: 'iPhone', reality: 'physical' },
      connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' },
      deviceProperties: { developerModeStatus: 'enabled', ddiServicesAvailable: true, bootState: 'booted' } }
    if (kind === 'apps') result = { deviceIdentifier, matchingBundleIdentifier: f.claim.bundleId,
      apps: [{ bundleIdentifier: f.claim.bundleId, version: '1', bundleVersion: '7', url: appUrl }] }
    if (kind === 'processes') { await queryWait; result = { deviceIdentifier, runningProcesses: demoRunning
      ? [{ processIdentifier: 900, executable: appUrl + 'Demo' }] : [] } }
    if (kind === 'terminate') { demoRunning = false; result = {} }
    await writeFile(args[args.indexOf('--json-output') + 1], JSON.stringify({ info: { jsonVersion: 3, outcome: 'success', commandType:
      kind === 'terminate' ? 'devicectl.device.process.terminate' : `devicectl.device.info.${kind}` }, result }))
    return success
  }) }
  const product = { appPath: '/private/verified/Demo.app', acceptedAppPath: execution.apkPath, bundleId: f.claim.bundleId,
    productSha256: f.claim.productSha256, applicationArtifactId: f.manifest.manifest.environment.application.artifactId, version: '1', bundleVersion: '7', executableName: 'Demo' }
  const verifier: IosXcodePhysicalSessionOptions['verifier'] = { withVerifiedProduct: async (_c, _e, _s, callback) => callback(Object.freeze({ ...product })) }
  await mkdir(path.join(f.directory, 'results'), { mode: 0o700 })
  const files = await IosResultFiles.open(path.join(f.directory, 'results'), { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const options: IosXcodePhysicalSessionOptions = { claim: f.claim, execution, manifest: f.manifest,
    device: { deviceId: f.claim.deviceId, udid: execution.deviceSerial, deviceIdentifier },
    artifacts: { read: async identity => Buffer.from(identity.sizeBytes === 4 ? 'in-0' : 'in-01') }, files,
    leases: f.leases, verifier, fence: new IosDeviceFence(path.join(f.directory, 'fences'), f.now), runner,
    afc: { afcPythonPath: '/test/python', afcToolPath: '/test/afc.py' }, probe: vi.fn() as never, now: f.now }
  const session = new IosXcodePhysicalSession(options)
  const app = new IosXcodeAppOperations({ ...session.context, claim: f.claim, execution, now: f.now })
  const scope = { deviceId: f.claim.deviceId, bundleId: f.claim.bundleId, attemptId: f.manifest.manifest.attemptId,
    leaseId: f.claim.leaseId, fencingToken: f.claim.fencingToken }
  const root = `Documents/compat-platform/attempts/${scope.attemptId}`
  const releasing = () => { for (const p of ['transferring', 'launching', 'executing', 'collecting', 'releasing'] as const) f.leases.transition(f.claim, p) }
  return { f, session, app, options, execution, scope, root, events, remote, product, releasing,
    setRunning: (v: boolean) => { demoRunning = v }, waitCleanup: (v: Promise<void>) => { cleanupWait = v },
    waitInstall: (v: Promise<void>) => { installWait = v },
    waitQuery: (v: Promise<void>) => { queryWait = v }, failInstall: () => { installFails = true }, failCleanup: () => { cleanupFails = true } }
}

describe('formal iOS physical session composition', () => {
  it('installs, transfers verified bytes, launches, cleans and independently proves idle under one fence', async () => {
    const t = await fixture()
    try {
      await t.app.install(signal())
      t.f.leases.transition(t.f.claim, 'transferring'); await t.app.transferVideos(signal())
      expect(t.remote.get(t.root + '/inputs/' + t.f.manifest.manifest.videos[0].taskVideoId + '.mp4')).toEqual(Buffer.from('in-0'))
      t.f.leases.transition(t.f.claim, 'launching'); await t.app.launch(signal())
      for (const p of ['executing', 'collecting', 'releasing'] as const) t.f.leases.transition(t.f.claim, p)
      await t.session.context.transport.stop(t.scope, signal())
      await t.session.context.transport.cleanupAttempt(t.scope, t.root, signal())
      const before = t.events.length
      const proof = await t.session.proveIdle(t.f.claim, t.execution, signal())
      expect(t.events.slice(before)).toEqual(['details', 'apps', 'processes', 'apps', 'details'])
      expect(t.remote.size).toBe(0)
      await expect(t.session.context.authority.releaseAfterIdle!(t.f.claim)).rejects.toThrow('DURABLE_RELEASE_REQUIRED')
      t.f.leases.release(t.f.claim, proof)
      await t.session.context.authority.releaseAfterIdle!(t.f.claim)
      expect(await readdir(path.join(t.f.directory, 'fences'))).toEqual([])
      await expect(t.session.context.transport.launch(t.scope, { manifestPath: t.root + '/test-manifest.json', manifestSha256: t.f.manifest.sha256 }, signal())).rejects.toThrow('STAGE_INVALID')
    } finally { await t.f.close() }
  })

  it('serializes installation-stage verification under the existing fence and blocks concurrent AFC', async () => {
    const t = await fixture(-1, true)
    try {
      await t.app.install(signal())
      const entered = deferred(), waiting = deferred()
      const verifying = t.session.context.authority.runExclusive(t.f.claim, signal(), async () => {
        entered.resolve()
        await waiting.promise
        return 'verified'
      })
      await entered.promise
      expect(await readdir(path.join(t.f.directory, 'fences'))).toHaveLength(1)
      await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
      expect(() => t.session.context.authority.runExclusive(t.f.claim, signal(), async () => undefined)).toThrow('STAGE_INVALID')
      expect(() => t.f.leases.transition(t.f.claim, 'transferring')).toThrow()
      waiting.resolve()
      await expect(verifying).resolves.toBe('verified')
      expect(t.events).not.toContain('prepare-attempt')
      expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('installing')
    } finally { await t.f.close() }
  })

  it.each(['failure', 'abort'] as const)('keeps the physical fence and rejects replay after post-install verification %s', async cause => {
    const t = await fixture(-1, true)
    try {
      await t.app.install(signal())
      const controller = new AbortController()
      await expect(t.session.context.authority.runExclusive(t.f.claim, controller.signal, async () => {
        if (cause === 'abort') controller.abort()
        else throw new Error('VERIFY_FAILED')
      })).rejects.toThrow(cause === 'abort' ? 'ABORTED' : 'VERIFY_FAILED')
      expect(await readdir(path.join(t.f.directory, 'fences'))).toHaveLength(1)
      expect(() => t.session.context.authority.runExclusive(t.f.claim, signal(), async () => undefined)).toThrow('STAGE_INVALID')
      await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
    } finally { await t.f.close() }
  })

  it('does not expose the verification callback outside the installation phase', async () => {
    const t = await fixture()
    try {
      await t.app.install(signal())
      t.f.leases.transition(t.f.claim, 'transferring')
      const callback = vi.fn(async () => undefined)
      expect(() => t.session.context.authority.runExclusive(t.f.claim, signal(), callback)).toThrow()
      expect(callback).not.toHaveBeenCalled()
    } finally { await t.f.close() }
  })

  it('rejects another device, changed claim or manifest before any device command', async () => {
    const t = await fixture()
    try {
      expect(() => new IosXcodePhysicalSession({ ...t.options, device: { ...t.options.device, udid: '00008150-000404A80E62402D' } })).toThrow('DEVICE_MISMATCH')
      expect(() => new IosXcodePhysicalSession({ ...t.options, manifest: { ...t.options.manifest, sha256: 'f'.repeat(64) } })).toThrow()
      await expect(t.session.proveIdle({ ...t.f.claim, fencingToken: 9 }, t.execution, signal())).rejects.toThrow('CLAIM_MISMATCH')
      expect(t.events).toEqual([])
    } finally { await t.f.close() }
  })

  it('does not admit AFC before a successful verified installation', async () => {
    const t = await fixture()
    try {
      expect(() => t.session.context.device.installApp('/unfenced.app')).toThrow('OPERATION_NOT_EXCLUSIVE')
      await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
      t.failInstall(); await expect(t.app.install(signal())).rejects.toThrow()
      await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
      expect(t.events).toEqual(['install'])
      expect(await readdir(path.join(t.f.directory, 'fences'))).toHaveLength(1)
    } finally { await t.f.close() }
  })

  it('rejects a mismatched reverified product before install', async () => {
    const t = await fixture()
    try {
      t.product.executableName = '../Demo'
      await expect(t.app.install(signal())).rejects.toThrow('TARGET_INVALID')
      expect(t.events).toEqual([])
    } finally { await t.f.close() }
  })

  it('waits for cleanup settlement and blocks fresh AFC during independent idle observation', async () => {
    const t = await fixture()
    try {
      await t.app.install(signal()); t.releasing()
      await t.session.context.transport.stop(t.scope, signal())
      const cleanup = deferred(); t.waitCleanup(cleanup.promise)
      const pendingCleanup = t.session.context.transport.cleanupAttempt(t.scope, t.root, signal())
      await expect(t.session.proveIdle(t.f.claim, t.execution, signal())).rejects.toThrow('STAGE_INVALID')
      cleanup.resolve(); await pendingCleanup
      const query = deferred(); t.waitQuery(query.promise)
      const pendingProof = t.session.proveIdle(t.f.claim, t.execution, signal())
      await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
      query.resolve(); await pendingProof
    } finally { await t.f.close() }
  })

  it.each(['cleanup', 'running', 'abort'] as const)('keeps the physical fence when %s prevents an independent idle proof', async failure => {
    const t = await fixture()
    try {
      await t.app.install(signal()); t.releasing()
      await t.session.context.transport.stop(t.scope, signal())
      if (failure === 'cleanup') t.failCleanup()
      const cleaned = t.session.context.transport.cleanupAttempt(t.scope, t.root, signal())
      if (failure === 'cleanup') await expect(cleaned).rejects.toThrow()
      else {
        await cleaned
        t.setRunning(failure === 'running')
        const controller = new AbortController(); if (failure === 'abort') controller.abort()
        await expect(t.session.proveIdle(t.f.claim, t.execution, controller.signal)).rejects.toThrow()
      }
      await expect(t.session.context.authority.releaseAfterIdle!(t.f.claim)).rejects.toThrow('STAGE_INVALID')
      expect(await readdir(path.join(t.f.directory, 'fences'))).toHaveLength(1)
    } finally { await t.f.close() }
  })
})

// Drives the existing formal adapter through this concrete physical composition.
// The runner, signature provider and media checks remain explicit simulations.
it.each([-1, 1])('composes the formal adapter with physical session and persists SDK outcome %s', async failedIndex => {
  const t = await fixture(failedIndex, true)
  try {
    const adapter = new ComposedIosXcodeExecutionAdapter({ host: {
      prepare: async () => t.f.assertion,
      open: async () => t.session.context,
      // Explicit simulated observation: this is not a real host implementation.
      verifyInstalled: async () => ({ ...structuredClone(t.f.assertion), leaseId: t.f.claim.leaseId,
        fencingToken: t.f.claim.fencingToken, observedAt: t.f.now() }),
      proveIdle: (claim, execution, s) => t.session.proveIdle(claim, execution, s),
    }, leases: t.f.leases, results: t.f.results, now: t.f.now, pollIntervalMs: 10 })
    await adapter.install(t.f.claim, t.execution, signal())
    t.f.leases.recordInstallationCompleted(t.f.claim)
    t.f.leases.confirmInstalled(t.f.claim, await adapter.verifyInstalled(t.f.claim, t.execution, signal()))
    for (const [phase, action] of [['transferring', adapter.transferVideos], ['launching', adapter.launch],
      ['executing', adapter.executeSdk], ['collecting', adapter.collectResults]] as const) {
      t.f.leases.transition(t.f.claim, phase)
      await action.call(adapter, t.f.claim, t.execution, signal())
    }
    t.f.leases.transition(t.f.claim, 'releasing')
    const proof = await adapter.stopAndProveIdle(t.f.claim, t.execution, signal())
    t.f.leases.release(t.f.claim, proof)
    await adapter.releasePhysicalFence(t.f.claim, t.execution)
    await adapter.finalizeResults(t.f.claim, t.execution, signal())
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).map(result => result.status))
      .toEqual(['passed', failedIndex === 1 ? 'failed' : 'passed'])
    expect(await readdir(path.join(t.f.directory, 'fences'))).toEqual([])
    expect(t.events.indexOf('cleanup-attempt')).toBeGreaterThan(t.events.indexOf('terminate'))
    expect(t.events.slice(-5)).toEqual(['details', 'apps', 'processes', 'apps', 'details'])
  } finally { await t.f.close() }
})

it('holds verifier and fence until the real install promise settles even when callback forgets to await it', async () => {
  const t = await fixture()
  try {
    const waiting = deferred(), invoked = deferred()
    t.waitInstall(waiting.promise)
    const controller = new AbortController()
    let settled = false
    const operation = t.session.context.authority.runExclusive(t.f.claim, controller.signal, () =>
      t.session.context.authority.withVerifiedProduct(t.f.claim, t.execution, controller.signal, async product => {
        expect(() => t.session.context.device.installApp('/wrong/Demo.app', { signal: controller.signal })).toThrow('STAGE_INVALID')
        void t.session.context.device.installApp(product.appPath, { signal: controller.signal })
        invoked.resolve()
      })).finally(() => { settled = true })
    // Attach rejection handler before inducing cancellation.
    const rejected = expect(operation).rejects.toThrow('EXECUTION_ABORTED')
    await invoked.promise
    controller.abort()
    await Promise.resolve(); expect(settled).toBe(false)
    await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
    waiting.resolve(); await rejected
    expect(await readdir(path.join(t.f.directory, 'fences'))).toHaveLength(1)
  } finally { await t.f.close() }
})

it('does not bind an installed app when a verifier callback never invokes installation', async () => {
  const t = await fixture()
  try {
    await expect(t.session.context.authority.runExclusive(t.f.claim, signal(), () =>
      t.session.context.authority.withVerifiedProduct(t.f.claim, t.execution, signal(), async () => undefined)))
      .rejects.toThrow('INSTALL_REQUIRED')
    expect(t.events).toEqual([])
    await expect(t.session.context.transport.prepareAttempt(t.scope, t.root, signal())).rejects.toThrow('STAGE_INVALID')
  } finally { await t.f.close() }
})
