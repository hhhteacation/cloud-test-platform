import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IosResultFiles } from './ios-result-files.js'
import { ComposedIosXcodeExecutionAdapter, type IosXcodeExecutionContext } from './ios-xcode-execution-adapter.js'
import { IosXcodeRunWorker } from './ios-xcode-run-worker.js'
import { resultFixture } from './test-support/ios-formal-result-fixture.js'

let fixture: Awaited<ReturnType<typeof resultFixture>> | undefined
afterEach(async () => { await fixture?.close(); fixture = undefined })
async function setup(failedIndex = -1) {
  const f = fixture = await resultFixture({ phase: 'acquired', installationAdmission: true })
  const execution = f.db.getDeviceRunExecution(f.claim.taskId, f.claim.runId)!
  const signal = new AbortController().signal
  const calls: string[] = []
  const root = path.join(f.directory, 'snapshots')
  await mkdir(root)
  const files = await IosResultFiles.open(root, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const remote = new Map<string, Buffer>()
  // All physical/crypto providers below are test-only simulations. SQL, app
  // stages, frozen file snapshots, result contracts and worker are real.
  const context: IosXcodeExecutionContext = {
    manifest: f.manifest,
    device: { installApp: vi.fn(async () => { calls.push('install'); return { rawOutput: '' } }) },
    authority: {
      assertActive: claim => f.leases.assertExecutable(claim),
      runExclusive: async (_claim, _signal, action) => action(),
      withVerifiedProduct: async (_claim, _execution, _signal, install) => install({ appPath: '/private/install/Demo.app', acceptedAppPath: execution.apkPath, bundleId: f.claim.bundleId, productSha256: f.claim.productSha256, applicationArtifactId: f.manifest.manifest.environment.application.artifactId, version: f.manifest.manifest.environment.application.version, bundleVersion: '1', executableName: 'Demo' }),
    },
    artifacts: { read: async ({ artifactId }) => Buffer.from(artifactId === f.executions[0].artifactId ? 'in-0' : 'in-01') },
    transport: {
      prepareAttempt: vi.fn(async () => { calls.push('prepareAttempt') }),
      write: vi.fn(async (_scope, file, bytes) => { calls.push('write'); remote.set(file, Buffer.from(bytes)) }),
      read: vi.fn(async (_scope, file) => remote.get(file) ?? null),
      launch: vi.fn(async () => {
        calls.push('launch')
        for (const [i, video] of f.manifest.manifest.videos.entries()) {
          const evidence = f.evidence(i, i === failedIndex)
          remote.set('Documents/compat-platform/' + video.resultPath, evidence.resultBytes)
          remote.set('Documents/compat-platform/' + video.resultPath + '.complete', evidence.completionBytes)
          if (evidence.outputBytes) remote.set('Documents/compat-platform/' + video.outputPath, evidence.outputBytes)
        }
      }),
      stop: vi.fn(async () => { calls.push('stop'); return { noActiveOperations: true } }),
      cleanupAttempt: vi.fn(async () => { calls.push('cleanup') }),
    },
    files,
  }
  const proof = { leaseId: f.claim.leaseId, fencingToken: f.claim.fencingToken, target: f.assertion.target,
    observedAt: f.now(), noActiveOperations: true as const }
  const host = {
    prepare: vi.fn(async () => { calls.push('prepare'); return f.assertion }),
    verifyInstalled: vi.fn(async () => { calls.push('verifyInstalled'); return { ...structuredClone(f.assertion),
      leaseId: f.claim.leaseId, fencingToken: f.claim.fencingToken, observedAt: f.now() } }),
    open: vi.fn(async () => { calls.push('open'); return context }),
    proveIdle: vi.fn(async () => { calls.push('proveIdle'); return structuredClone(proof) }),
  }
  const adapter = new ComposedIosXcodeExecutionAdapter({ host, leases: f.leases, results: f.results, now: f.now, pollIntervalMs: 10 })
  const install = async () => { f.leases.transition(f.claim, 'installing'); await adapter.install(f.claim, execution, signal) }
  const verify = async () => {
    f.leases.recordInstallationCompleted(f.claim)
    const installed = await adapter.verifyInstalled(f.claim, execution, signal)
    f.leases.confirmInstalled(f.claim, installed)
  }
  const collect = async () => {
    await install()
    await verify()
    for (const [phase, action] of [['transferring', adapter.transferVideos], ['launching', adapter.launch],
      ['executing', adapter.executeSdk], ['collecting', adapter.collectResults]] as const) {
      f.leases.transition(f.claim, phase)
      await action.call(adapter, f.claim, execution, signal)
    }
  }
  const stop = async () => { await collect(); f.leases.transition(f.claim, 'releasing'); return adapter.stopAndProveIdle(f.claim, execution, signal) }
  return { f, execution, signal, calls, context, host, adapter, proof, install, verify, collect, stop }
}

describe('composed formal Xcode execution adapter', () => {
  it.each([-1, 1])('runs the formal worker with real SQL/receipts and SDK failure index %s', async failedIndex => {
    const t = await setup(failedIndex)
    // Reuse the already admitted test claim: fixture simulates gate admission.
    const leases = {
      acquireForInstallation: vi.fn(() => ({ claim: t.f.claim, record: t.f.leases.get(t.f.claim.leaseId)! })),
      recordInstallationCompleted: t.f.leases.recordInstallationCompleted.bind(t.f.leases),
      confirmInstalled: t.f.leases.confirmInstalled.bind(t.f.leases),
      renew: t.f.leases.renew.bind(t.f.leases), transition: t.f.leases.transition.bind(t.f.leases),
      markRecoveryRequired: t.f.leases.markRecoveryRequired.bind(t.f.leases),
      release: vi.fn(t.f.leases.release.bind(t.f.leases)),
    }
    const worker = new IosXcodeRunWorker(t.f.db, leases, t.adapter, { now: t.f.now })
    await worker.execute({ taskId: t.f.claim.taskId, runId: t.f.claim.runId, deviceId: t.f.claim.deviceId })
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('released')
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).map(r => r.status)).toEqual(['passed', failedIndex < 0 ? 'passed' : 'failed'])
    expect(t.calls).toEqual(['prepare', 'open', 'install', 'verifyInstalled', 'prepareAttempt', 'write', 'write', 'write', 'launch', 'stop', 'cleanup', 'proveIdle'])
    expect(t.host.open).toHaveBeenCalledTimes(1)
    expect(leases.release).toHaveBeenCalledWith(t.f.claim, t.proof)
    expect(t.f.db.db.prepare('SELECT finalized_at FROM ios_xcode_result_sessions').get()).toMatchObject({ finalized_at: t.f.now() })
  })

  it('rejects installation replay and out-of-order stages without additional device operations', async () => {
    const t = await setup()
    await t.install()
    await expect(t.adapter.install(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    await expect(t.adapter.launch(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    expect(t.host.open).toHaveBeenCalledTimes(1)
    expect(t.context.transport.launch).not.toHaveBeenCalled()
  })

  it.each(['claim', 'device', 'video'] as const)('rejects changed %s identity before transport writes', async changed => {
    const t = await setup()
    await t.install()
    await t.verify()
    t.f.leases.transition(t.f.claim, 'transferring')
    const claim = structuredClone(t.f.claim), execution = structuredClone(t.execution)
    if (changed === 'claim') claim.ownerId = 'other'
    if (changed === 'device') execution.deviceSerial = '00008150-0000000000000000'
    if (changed === 'video') execution.videos[0].artifactId = 'other'
    await expect(t.adapter.transferVideos(claim, execution, t.signal)).rejects.toThrow('IDENTITY_MISMATCH')
    expect(t.context.transport.write).not.toHaveBeenCalled()
  })

  it('does not transfer before verification or durable confirmation, even after install succeeds', async () => {
    const t = await setup()
    await t.install()
    await expect(t.adapter.transferVideos(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    t.f.leases.recordInstallationCompleted(t.f.claim)
    await t.adapter.verifyInstalled(t.f.claim, t.execution, t.signal)
    await expect(t.adapter.transferVideos(t.f.claim, t.execution, t.signal)).rejects.toThrow()
    expect(t.context.transport.prepareAttempt).not.toHaveBeenCalled()
    expect(t.context.transport.write).not.toHaveBeenCalled()
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('installing')
  })

  it('calls verification through the same authority and returns an isolated evidence copy', async () => {
    const t = await setup()
    await t.install()
    const observation = { ...structuredClone(t.f.assertion), leaseId: t.f.claim.leaseId,
      fencingToken: t.f.claim.fencingToken, observedAt: t.f.now() }
    const exclusive = vi.spyOn(t.context.authority, 'runExclusive')
    t.host.verifyInstalled.mockResolvedValue(observation)
    t.f.leases.recordInstallationCompleted(t.f.claim)
    const returned = await t.adapter.verifyInstalled(t.f.claim, t.execution, t.signal)
    expect(exclusive).toHaveBeenCalledWith(t.f.claim, t.signal, expect.any(Function))
    expect(t.host.verifyInstalled).toHaveBeenCalledWith(t.f.claim, t.execution, t.signal)
    observation.gates.afcAccessConfirmed = false
    expect(returned.gates.afcAccessConfirmed).toBe(true)
    await expect(t.adapter.verifyInstalled(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    expect(t.host.verifyInstalled).toHaveBeenCalledTimes(1)
  })

  it.each(['developerTrustConfirmed', 'afcAccessConfirmed', 'applicationIdentityConfirmed'] as const)(
    'does not treat host verification success as execution authority when %s is false', async gate => {
      const t = await setup()
      await t.install()
      t.host.verifyInstalled.mockResolvedValue({ ...structuredClone(t.f.assertion), leaseId: t.f.claim.leaseId,
        fencingToken: t.f.claim.fencingToken, observedAt: t.f.now(), gates: { ...t.f.assertion.gates, [gate]: false } })
      await expect(t.verify()).rejects.toThrow()
      expect(() => t.f.leases.transition(t.f.claim, 'transferring')).toThrow()
      await expect(t.adapter.transferVideos(t.f.claim, t.execution, t.signal)).rejects.toThrow()
      expect(t.context.transport.write).not.toHaveBeenCalled()
      expect(t.context.transport.launch).not.toHaveBeenCalled()
    })

  it('makes the adapter session unusable if post-install verification throws', async () => {
    const t = await setup()
    await t.install()
    t.host.verifyInstalled.mockRejectedValue(new Error('APP_VERIFICATION_FAILED'))
    await expect(t.verify()).rejects.toThrow('APP_VERIFICATION_FAILED')
    await expect(t.adapter.verifyInstalled(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    await expect(t.adapter.transferVideos(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    expect(t.context.transport.write).not.toHaveBeenCalled()
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('installing')
  })

  it('reserves a lease session before asynchronous factory completion', async () => {
    const t = await setup()
    let finish!: (context: IosXcodeExecutionContext) => void
    t.host.open.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const first = t.install()
    await expect(t.adapter.install(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    finish(t.context)
    await first
    expect(t.context.device.installApp).toHaveBeenCalledTimes(1)
  })

  it('does not install after cancellation while the host factory was opening', async () => {
    const t = await setup()
    const controller = new AbortController()
    t.host.open.mockImplementation(async () => { controller.abort(); return t.context })
    t.f.leases.transition(t.f.claim, 'installing')
    await expect(t.adapter.install(t.f.claim, t.execution, controller.signal)).rejects.toThrow('ABORTED')
    expect(t.context.device.installApp).not.toHaveBeenCalled()
    await expect(t.adapter.install(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
  })

  it('does not cleanup or request idle proof when stopping reports active operations', async () => {
    const t = await setup()
    t.context.transport.stop = vi.fn(async () => ({ noActiveOperations: false }))
    await expect(t.stop()).rejects.toThrow('IDLE_NOT_CONFIRMED')
    expect(t.context.transport.cleanupAttempt).not.toHaveBeenCalled()
    expect(t.host.proveIdle).not.toHaveBeenCalled()
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('releasing')
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).every(r => r.status === 'running')).toBe(true)
  })

  it.each(['lease', 'fence', 'target', 'active'] as const)('rejects mismatched %s idle proof and cannot finalize', async changed => {
    const t = await setup()
    if (changed === 'lease') t.proof.leaseId = 'other'
    if (changed === 'fence') t.proof.fencingToken++
    if (changed === 'target') t.proof.target = { ...t.proof.target, udid: '00008150-0000000000000000' }
    if (changed === 'active') (t.proof as { noActiveOperations: boolean }).noActiveOperations = false
    await expect(t.stop()).rejects.toThrow('IDLE_PROOF_MISMATCH')
    await expect(t.adapter.finalizeResults(t.f.claim, t.execution, t.signal)).rejects.toThrow('STAGE_INVALID')
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).not.toBe('released')
  })

  it('does not equate cleanup failure with physical idle', async () => {
    const t = await setup()
    t.context.transport.cleanupAttempt = vi.fn(async () => { throw new Error('CLEANUP_FAILED') })
    await expect(t.stop()).rejects.toThrow('CLEANUP_FAILED')
    expect(t.host.proveIdle).not.toHaveBeenCalled()
  })

  it('cannot publish video terminal states before durable release even after idle proof', async () => {
    const t = await setup()
    await t.stop()
    await expect(t.adapter.finalizeResults(t.f.claim, t.execution, t.signal)).rejects.toThrow()
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).every(r => r.status === 'running')).toBe(true)
  })

  it('finalizes after release without any further phone I/O', async () => {
    const t = await setup()
    const proof = await t.stop()
    t.f.leases.release(t.f.claim, proof)
    const before = [...t.calls]
    await t.adapter.finalizeResults(t.f.claim, t.execution, t.signal)
    expect(t.calls).toEqual(before)
    await expect(t.adapter.finalizeResults(t.f.claim, t.execution, t.signal)).rejects.toThrow('IDENTITY_MISMATCH')
  })
})
