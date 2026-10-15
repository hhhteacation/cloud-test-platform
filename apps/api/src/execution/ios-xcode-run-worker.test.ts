import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceRunExecution, DeviceRunJob } from '../database/contracts.js'
import type { IosExecutionGateAssertion, IosInstalledGateAssertion, IosExecutionIdleProof, IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { IosXcodeRunWorker, type IosXcodeExecutionAdapter } from './ios-xcode-run-worker.js'

const job: DeviceRunJob = { taskId: 'task-1', runId: 'run-1', deviceId: 'device-1' }
const execution = {
  ...job,
  deviceSerial: '00008150-000404A80E62401C', deviceName: 'iPhone 17 Pro',
  platform: 'ios', apkPath: '/signed/Demo.app', apkPackageName: 'com.example.demo',
  videos: [], videoPath: '/videos/input.mp4', videoOriginalName: 'input.mp4',
  timeoutSeconds: 60, taskStatus: 'queued', runStatus: 'queued',
} as unknown as DeviceRunExecution
const claim: IosExecutionLeaseClaim = {
  leaseId: 'lease-1', requestId: 'request-1', taskId: job.taskId, runId: job.runId,
  deviceId: job.deviceId, bundleId: 'com.example.demo', targetKey: 'target-1', ownerId: 'ios-xcode-runner',
  fencingToken: 1, specificationSha256: 'a'.repeat(64), productSha256: 'b'.repeat(64), leaseDeadlineAt: '2026-10-13T00:02:00.000Z',
}
const assertion: IosExecutionGateAssertion = {
  checkId: 'check-1', target: { udid: execution.deviceSerial, bundleId: 'com.example.demo' },
  specificationSha256: claim.specificationSha256, productSha256: claim.productSha256,
  observedAt: '2026-10-13T00:00:00.000Z',
  gates: {
    pairingConfirmed: true, developerModeConfirmed: true, deviceTunnelConfirmed: true, ddiConfirmed: true,
    screenUnlocked: true, appInstalled: true, developerTrustConfirmed: true, afcAccessConfirmed: true,
    applicationIdentityConfirmed: true, exclusiveOwnershipConfirmed: true,
  },
}
const installedAssertion: IosInstalledGateAssertion = { ...assertion, leaseId: claim.leaseId, fencingToken: claim.fencingToken }
const proof: IosExecutionIdleProof = {
  leaseId: claim.leaseId, fencingToken: claim.fencingToken, target: assertion.target,
  noActiveOperations: true, observedAt: '2026-10-13T00:00:00.000Z',
}

function fixture(overrides: { transferFails?: boolean; leaseDurationMs?: number; operationTimeoutMs?: number } = {}) {
  const calls: string[] = []
  let cancelled = false
  const database = {
    getDeviceRunExecution: vi.fn((_taskId: string, _runId: string) => execution),
    isCancelled: vi.fn(() => cancelled),
    failDeviceRun: vi.fn(),
    addLog: vi.fn(),
  }
  const leases = {
    acquireForInstallation: vi.fn(() => { calls.push('acquireForInstallation'); return { claim, record: {} as never } }),
    recordInstallationCompleted: vi.fn(() => { calls.push('installationCompleted'); return {} as never }),
    confirmInstalled: vi.fn(() => { calls.push('confirmInstalled'); return {} as never }),
    renew: vi.fn(() => ({} as never)),
    transition: vi.fn((_claim, phase) => { calls.push(phase); return {} as never }),
    markRecoveryRequired: vi.fn(() => { calls.push('recovery_required'); return {} as never }),
    release: vi.fn(() => { calls.push('released'); return {} as never }),
  }
  const adapter: IosXcodeExecutionAdapter = {
    prepare: vi.fn(async () => { calls.push('prepare'); return assertion }),
    install: vi.fn(async () => { calls.push('install') }),
    verifyInstalled: vi.fn(async () => { calls.push('verifyInstalled'); return installedAssertion }),
    transferVideos: vi.fn(async () => { calls.push('transfer'); if (overrides.transferFails) throw new Error('AFC transfer failed') }),
    launch: vi.fn(async () => { calls.push('launch') }),
    executeSdk: vi.fn(async () => { calls.push('execute') }),
    collectResults: vi.fn(async () => { calls.push('collect') }),
    finalizeResults: vi.fn(async () => { calls.push('finalize') }),
    stopAndProveIdle: vi.fn(async () => { calls.push('stop'); return proof }),
  }
  const worker = new IosXcodeRunWorker(database, leases, adapter, { now: () => '2026-10-13T00:00:00.000Z', leaseDurationMs: overrides.leaseDurationMs, operationTimeoutMs: overrides.operationTimeoutMs })
  return { worker, database, leases, adapter, calls, cancel: () => { cancelled = true } }
}

afterEach(() => vi.useRealTimers())

describe('IosXcodeRunWorker', () => {
  it('keeps install, video transfer, launch, SDK, collection and cleanup under one durable lease', async () => {
    const f = fixture()
    await f.worker.execute(job)
    expect(f.calls).toEqual(['prepare', 'acquireForInstallation', 'installing', 'install', 'installationCompleted', 'verifyInstalled', 'confirmInstalled', 'transferring', 'transfer', 'launching', 'launch', 'executing', 'execute', 'collecting', 'collect', 'releasing', 'stop', 'released', 'finalize'])
    expect(f.leases.release).toHaveBeenCalledWith(claim, proof)
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
  })

  it('confirms new post-install evidence under the same lease before video transfer', async () => {
    const f = fixture()
    await f.worker.execute(job)
    expect(f.adapter.verifyInstalled).toHaveBeenCalledWith(claim, execution, expect.any(AbortSignal))
    expect(f.leases.confirmInstalled).toHaveBeenCalledWith(claim, installedAssertion)
    expect(f.calls.indexOf('confirmInstalled')).toBeLessThan(f.calls.indexOf('transfer'))
  })

  it.each(['recordInstallationCompleted', 'verifyInstalled', 'confirmInstalled'] as const)('retains recovery and blocks all execution when %s fails', async stage => {
    const f = fixture()
    if (stage === 'verifyInstalled') f.adapter.verifyInstalled = vi.fn(async () => { throw new Error('UNTRUSTED_APP') })
    else if (stage === 'recordInstallationCompleted') f.leases.recordInstallationCompleted.mockImplementation(() => { throw new Error('INVALID_INSTALLATION_SETTLEMENT') })
    else f.leases.confirmInstalled.mockImplementation(() => { throw new Error('INVALID_POST_INSTALL_PROOF') })
    await f.worker.execute(job)
    if (stage !== 'confirmInstalled') expect(f.leases.confirmInstalled).not.toHaveBeenCalled()
    if (stage === 'recordInstallationCompleted') expect(f.adapter.verifyInstalled).not.toHaveBeenCalled()
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
    expect(f.adapter.launch).not.toHaveBeenCalled()
    expect(f.adapter.stopAndProveIdle).not.toHaveBeenCalled()
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_RUN_FAILED')
  })

  it('fails closed when the host has no post-install verification capability', async () => {
    const f = fixture()
    // Models a runtime plugin built against the older interface.
    Reflect.deleteProperty(f.adapter, 'verifyInstalled')
    await f.worker.execute(job)
    expect(f.adapter.install).toHaveBeenCalledTimes(1)
    expect(f.leases.confirmInstalled).not.toHaveBeenCalled()
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_RUN_FAILED')
  })

  it.each(['timeout', 'cancel'] as const)('does not free the phone or admit late proof after post-install %s', async failure => {
    vi.useFakeTimers()
    const f = fixture({ operationTimeoutMs: 1_000 })
    let resolve!: (proof: IosInstalledGateAssertion) => void
    f.adapter.verifyInstalled = vi.fn(() => new Promise<IosInstalledGateAssertion>(r => { resolve = r }))
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.adapter.verifyInstalled).toHaveBeenCalledTimes(1)
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(1_001)
    else f.worker.cancelTask(job.taskId)
    await running
    resolve(installedAssertion)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.leases.confirmInstalled).not.toHaveBeenCalled()
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim,
      failure === 'timeout' ? 'IOS_XCODE_OPERATION_TIMEOUT' : 'IOS_XCODE_EXECUTION_ABORTED')
  })

  it('marks recovery and never releases when any physical operation fails', async () => {
    const f = fixture({ transferFails: true })
    await f.worker.execute(job)
    expect(f.calls).toEqual(['prepare', 'acquireForInstallation', 'installing', 'install', 'installationCompleted', 'verifyInstalled', 'confirmInstalled', 'transferring', 'transfer', 'recovery_required'])
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_RUN_FAILED', 'AFC transfer failed')
  })

  it('does not claim a lease when the task is cancelled before admission', async () => {
    const f = fixture()
    f.cancel()
    await f.worker.execute(job)
    expect(f.leases.acquireForInstallation).not.toHaveBeenCalled()
    expect(f.adapter.install).not.toHaveBeenCalled()
  })
  it('renews a durable lease while installation remains physically unsettled', async () => {
    vi.useFakeTimers()
    const f = fixture({ leaseDurationMs: 10_000 })
    let finish!: () => void
    f.adapter.install = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.leases.renew).toHaveBeenCalledTimes(3)
    expect(f.leases.renew).toHaveBeenCalledWith(claim, 10_000)
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
    finish()
    await running
    const count = f.leases.renew.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.leases.renew).toHaveBeenCalledTimes(count)
  })

  it('cancels promptly without waiting for a non-cooperative install or releasing its phone', async () => {
    vi.useFakeTimers()
    const f = fixture()
    let finish!: () => void
    f.adapter.install = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(0)
    f.cancel()
    f.worker.cancelTask(job.taskId)
    await running
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_EXECUTION_ABORTED')
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
    finish()
    await vi.advanceTimersByTimeAsync(200_000)
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
    expect(f.leases.renew).not.toHaveBeenCalled()
  })

  it('aborts physical operations and retains the lease if renewal fails', async () => {
    vi.useFakeTimers()
    const f = fixture({ leaseDurationMs: 10_000 })
    f.adapter.install = vi.fn(() => new Promise<void>(() => {}))
    f.leases.renew.mockImplementation(() => { throw new Error('lost fence') })
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(3_334)
    await running
    expect((f.adapter.install as ReturnType<typeof vi.fn>).mock.calls[0][2].aborted).toBe(true)
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_LEASE_RENEWAL_FAILED')
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_LEASE_RENEWAL_FAILED', 'IOS_XCODE_LEASE_RENEWAL_FAILED')
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.adapter.transferVideos).not.toHaveBeenCalled()
  })

  it('bounds a hanging operation and never frees a timed-out device', async () => {
    vi.useFakeTimers()
    const f = fixture({ operationTimeoutMs: 1_000 })
    f.adapter.transferVideos = vi.fn(() => new Promise<void>(() => {}))
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(1_001)
    await running
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_OPERATION_TIMEOUT')
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_OPERATION_TIMEOUT', 'IOS_XCODE_OPERATION_TIMEOUT')
    expect(f.leases.release).not.toHaveBeenCalled()
    expect(f.adapter.launch).not.toHaveBeenCalled()
  })

  it('retains recovery if physical idle proof is rejected', async () => {
    const f = fixture()
    f.leases.release.mockImplementation(() => { throw new Error('invalid idle proof') })
    await f.worker.execute(job)
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_RUN_FAILED')
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_RUN_FAILED', 'invalid idle proof')
  })

  it('uses a bounded failure code even if CLI diagnostics exceed the database limit', async () => {
    const f = fixture()
    const detail = 'permission denied '.repeat(100)
    f.adapter.install = vi.fn(async () => { throw new Error(detail) })
    await f.worker.execute(job)
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledWith(claim, 'IOS_XCODE_RUN_FAILED')
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_RUN_FAILED', detail)
  })

  it('rejects mismatched device-run identity before readiness probing', async () => {
    const f = fixture()
    f.database.getDeviceRunExecution.mockReturnValue({ ...execution, deviceId: 'other-phone' })
    await f.worker.execute(job)
    expect(f.adapter.prepare).not.toHaveBeenCalled()
    expect(f.leases.acquireForInstallation).not.toHaveBeenCalled()
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_EXECUTION_IDENTITY_MISMATCH', expect.any(String))
  })

  it('does not execute the same job twice while its first operation is unsettled', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.adapter.install = vi.fn(() => new Promise<void>(() => {}))
    const running = f.worker.execute(job)
    await vi.advanceTimersByTimeAsync(0)
    await f.worker.execute(job)
    expect(f.leases.acquireForInstallation).toHaveBeenCalledTimes(1)
    f.worker.cancelTask(job.taskId)
    await running
  })

  it('cancels all active device runs of a task rather than overwriting one controller', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.database.getDeviceRunExecution.mockImplementation((taskId: string, runId: string) => ({ ...execution, taskId, runId }))
    f.adapter.install = vi.fn(() => new Promise<void>(() => {}))
    const running = [f.worker.execute(job), f.worker.execute({ ...job, runId: 'run-2' })]
    await vi.advanceTimersByTimeAsync(0)
    f.worker.cancelTask(job.taskId)
    await Promise.all(running)
    expect(f.adapter.install).toHaveBeenCalledTimes(2)
    expect(f.leases.markRecoveryRequired).toHaveBeenCalledTimes(2)
    expect(f.leases.release).not.toHaveBeenCalled()
  })

  it('fails host finalization without putting an already released physical lease back into recovery', async () => {
    const f = fixture()
    f.adapter.finalizeResults = vi.fn(async () => { throw new Error('RESULT_TRANSACTION_FAILED') })
    await f.worker.execute(job)
    expect(f.leases.release).toHaveBeenCalledWith(claim, proof)
    expect(f.leases.markRecoveryRequired).not.toHaveBeenCalled()
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_XCODE_RUN_FAILED', 'RESULT_TRANSACTION_FAILED')
    expect(f.database.addLog).not.toHaveBeenCalled()
  })

  it('does not finalize staged successes if cancellation is observed immediately after release', async () => {
    const f = fixture()
    f.leases.release.mockImplementation(() => { f.calls.push('released'); f.cancel(); return {} as never })
    await f.worker.execute(job)
    expect(f.adapter.finalizeResults).not.toHaveBeenCalled()
    expect(f.leases.markRecoveryRequired).not.toHaveBeenCalled()
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
    expect(f.database.addLog).not.toHaveBeenCalled()
  })

})
