import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IosResultFiles } from './ios-result-files.js'
import { IosXcodeResultCollection, type IosXcodeResultCollectionOptions } from './ios-xcode-result-collection.js'
import { resultFixture } from './test-support/ios-formal-result-fixture.js'

let fixture: Awaited<ReturnType<typeof resultFixture>> | undefined
afterEach(async () => { await fixture?.close(); fixture = undefined })
async function setup(failedIndex = -1) {
  const f = fixture = await resultFixture()
  const root = path.join(f.directory, 'snapshots')
  await mkdir(root)
  // Test-only media checks; never used by server composition.
  const files = await IosResultFiles.open(root, {
    mediaIntegrity: async bytes => Buffer.from(bytes).toString().startsWith('output-') ? 'passed' : 'failed',
    planChecks: async () => 'passed',
  })
  const remote = new Map<string, Buffer>()
  for (const [i, video] of f.manifest.manifest.videos.entries()) {
    const evidence = f.evidence(i, i === failedIndex)
    remote.set('Documents/compat-platform/' + video.resultPath, evidence.resultBytes)
    remote.set('Documents/compat-platform/' + video.resultPath + '.complete', evidence.completionBytes)
    if (evidence.outputBytes) remote.set('Documents/compat-platform/' + video.outputPath, evidence.outputBytes)
  }
  const transport = { read: vi.fn(async (_scope, file: string, _max: number, _signal) => remote.get(file) ?? null) }
  const options: IosXcodeResultCollectionOptions = {
    claim: f.claim, manifest: f.manifest, transport, leases: f.leases, results: f.results, files, now: f.now, pollIntervalMs: 10,
  }
  const controller = new AbortController()
  const collector = new IosXcodeResultCollection(options)
  const ready = async () => { await collector.waitForSdk(controller.signal); f.leases.transition(f.claim, 'collecting') }
  const receipts = () => f.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()
  return { f, options, controller, collector, ready, remote, transport, receipts }
}

describe('formal Xcode SDK completion and result collection', () => {
  it('preserves phone bytes, verifies snapshots, stages receipts and finalizes only after release', async () => {
    const t = await setup()
    await t.ready()
    await t.collector.collect(t.controller.signal)
    expect(t.receipts()).toHaveLength(2)
    expect(t.receipts()[0]).toMatchObject({ result_base64: t.f.evidence().resultBytes.toString('base64'),
      completion_base64: t.f.evidence().completionBytes.toString('base64') })
    expect(() => t.collector.finalize(t.controller.signal)).toThrow()
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).map(r => r.status)).toEqual(['running', 'running'])
    t.f.release()
    t.collector.finalize(t.controller.signal)
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).map(r => r.status)).toEqual(['passed', 'passed'])
    expect(t.transport.read.mock.calls.every(([scope]) => scope.leaseId === t.f.claim.leaseId && scope.fencingToken === t.f.claim.fencingToken)).toBe(true)
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow('STAGE_INVALID')
    expect(() => t.collector.finalize(t.controller.signal)).toThrow('STAGE_INVALID')
  })

  it('waits for all video markers, treating only confirmed missing files as pending', async () => {
    const t = await setup()
    const marker = 'Documents/compat-platform/' + t.f.manifest.manifest.videos[1].resultPath + '.complete'
    const bytes = t.remote.get(marker)!
    t.remote.delete(marker)
    let reads = 0
    t.transport.read.mockImplementation(async (_scope, file) => {
      if (file === marker && ++reads === 3) t.remote.set(marker, bytes)
      return t.remote.get(file) ?? null
    })
    await t.ready()
    expect(reads).toBe(3)
    expect(t.receipts()).toHaveLength(0)
  })

  it('accepts an SDK failure with no output as a formal failed result', async () => {
    const t = await setup(1)
    await t.ready()
    await t.collector.collect(t.controller.signal)
    t.f.release()
    t.collector.finalize(t.controller.signal)
    expect(t.f.db.videoExecutions.listResultsForDeviceRun(t.f.claim.runId).map(r => r.status)).toEqual(['passed', 'failed'])
  })

  it('does not turn disconnects into an endless pending wait', async () => {
    const t = await setup()
    t.transport.read.mockRejectedValue(new Error('DEVICE_DISCONNECTED'))
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow('DEVICE_DISCONNECTED')
    expect(t.receipts()).toHaveLength(0)
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow('STAGE_INVALID')
  })

  it('cancels a pending wait without releasing the physical lease', async () => {
    const t = await setup()
    t.remote.clear()
    t.transport.read.mockImplementation(async () => { t.controller.abort(); return null })
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow('ABORTED')
    expect(t.f.leases.get(t.f.claim.leaseId)?.phase).toBe('executing')
  })

  it.each(['deadline', 'cancel', 'recovery'] as const)('rejects completion after durable %s changes', async reason => {
    const t = await setup()
    t.transport.read.mockImplementation(async (_scope, file) => {
      if (reason === 'deadline') t.f.setClock(t.f.manifest.manifest.deadlineAt)
      if (reason === 'cancel') t.f.db.db.exec("UPDATE tasks SET status = 'cancelled' WHERE id = 'task-1'")
      if (reason === 'recovery') t.f.leases.markRecoveryRequired(t.f.claim, 'IOS_XCODE_RUN_FAILED')
      return t.remote.get(file) ?? null
    })
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow()
    expect(t.receipts()).toHaveLength(0)
  })

  it.each(['marker', 'json'] as const)('rejects missing %s during collection', async missing => {
    const t = await setup()
    await t.ready()
    t.remote.delete('Documents/compat-platform/' + t.f.manifest.manifest.videos[0].resultPath + (missing === 'marker' ? '.complete' : ''))
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow('SNAPSHOT_INCOMPLETE')
    expect(t.receipts()).toHaveLength(0)
  })

  it('rejects a completion marker that changes during the snapshot read', async () => {
    const t = await setup()
    await t.ready()
    const marker = 'Documents/compat-platform/' + t.f.manifest.manifest.videos[0].resultPath + '.complete'
    let reads = 0
    t.transport.read.mockImplementation(async (_scope, file) => {
      if (file === marker && ++reads === 2) return Buffer.from('changed')
      return t.remote.get(file) ?? null
    })
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow('SNAPSHOT_CHANGED')
    expect(t.receipts()).toHaveLength(0)
  })

  it.each(['hash', 'output', 'media', 'plan', 'substitution'] as const)('rejects untrusted %s evidence', async reason => {
    const t = await setup()
    await t.ready()
    const v = t.f.manifest.manifest.videos[0]
    if (reason === 'hash') t.remote.set('Documents/compat-platform/' + v.resultPath, Buffer.from('{}'))
    if (reason === 'output') t.remote.delete('Documents/compat-platform/' + v.outputPath)
    if (reason === 'media' || reason === 'plan' || reason === 'substitution') {
      const originalRead = t.options.files.read.bind(t.options.files)
      t.options.files.read = async (manifest, id) => {
        const observed = await originalRead(manifest, id)
        if (observed.status === 'complete') {
          if (reason === 'substitution') observed.input.resultBytes = Buffer.from('{}')
          if (observed.input.outputObservation?.status === 'observed') {
            if (reason === 'media') observed.input.outputObservation.mediaIntegrity = 'failed'
            if (reason === 'plan') observed.input.outputObservation.planChecks = 'unknown'
          }
        }
        return observed
      }
    }
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow()
    expect(t.receipts()).toHaveLength(0)
  })

  it('rejects oversized device data even if a transport ignores the read limit', async () => {
    const t = await setup()
    t.transport.read.mockResolvedValue(Buffer.alloc(4097))
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow('TOO_LARGE')
  })

  it('cannot collect or finalize without completing the preceding stages', async () => {
    const t = await setup()
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow('STAGE_INVALID')
    expect(() => t.collector.finalize(t.controller.signal)).toThrow('STAGE_INVALID')
    t.controller.abort()
    await expect(t.collector.waitForSdk(t.controller.signal)).rejects.toThrow('ABORTED')
    expect(t.f.db.db.prepare('SELECT * FROM ios_xcode_result_sessions').all()).toHaveLength(0)
  })

  it('discards late host validation after cancellation', async () => {
    const t = await setup()
    await t.ready()
    const originalRead = t.options.files.read.bind(t.options.files)
    t.options.files.read = async (manifest, id) => { const value = await originalRead(manifest, id); t.controller.abort(); return value }
    await expect(t.collector.collect(t.controller.signal)).rejects.toThrow('ABORTED')
    expect(t.receipts()).toHaveLength(0)
  })
})
