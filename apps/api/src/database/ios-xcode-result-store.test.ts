import { afterEach, describe, expect, it } from 'vitest'
import { hash, resultFixture } from '../execution/test-support/ios-formal-result-fixture.js'
import { createIosExecutionManifest } from '../execution/ios-result-contract.js'

let f: Awaited<ReturnType<typeof resultFixture>> | undefined
afterEach(async () => { await f?.close(); f = undefined })
const receipts = () => f!.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()
async function collecting() {
  f = await resultFixture()
  f.results.begin(f.claim, f.manifest)
  f.leases.transition(f.claim, 'collecting')
  return f
}

describe('formal Xcode result transactions', () => {
  it('registers ordered multi-video evidence, but commits terminal states only after physical idle release', async () => {
    const f = await collecting()
    f.executions.forEach((v, i) => f.results.accept(f.claim, v.taskVideoId, f.evidence(i)))
    expect(receipts()).toHaveLength(2)
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).map(v => v.status)).toEqual(['running', 'running'])
    expect(() => f.results.finalize(f.claim)).toThrow()
    f.release()
    f.results.finalize(f.claim)
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).map(v => v.status)).toEqual(['passed', 'passed'])
    expect(f.db.db.prepare('SELECT status FROM tasks WHERE id = ?').get(f.claim.taskId)).toMatchObject({ status: 'passed' })
    expect(f.executions.every(v => f.db.videoExecutions.listAttempts(v.videoRunResultId)[0].status === 'passed')).toBe(true)
    expect(() => f.results.finalize(f.claim)).toThrow('IOS_XCODE_RESULT_SESSION_INVALID')
  })

  it('records SDK business failure without an output as failed, not missing/transport failure', async () => {
    const f = await collecting()
    f.executions.forEach((v, i) => f.results.accept(f.claim, v.taskVideoId, f.evidence(i, i === 1)))
    f.release(); f.results.finalize(f.claim)
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId)).toMatchObject([
      { status: 'passed', mediaIntegrityStatus: 'passed' },
      { status: 'failed', failureCode: 'SDK_PROCESSING_FAILED', mediaIntegrityStatus: 'not_checked' },
    ])
    expect(f.db.db.prepare('SELECT status FROM tasks WHERE id = ?').get(f.claim.taskId)).toMatchObject({ status: 'failed' })
  })

  it('rejects duplicate receipts without rewriting evidence', async () => {
    const f = await collecting()
    f.results.accept(f.claim, f.executions[0].taskVideoId, f.evidence())
    expect(() => f.results.accept(f.claim, f.executions[0].taskVideoId, f.evidence())).toThrow('RESULT_DUPLICATE')
    expect(receipts()).toHaveLength(1)
    expect(() => f.db.db.exec("UPDATE ios_xcode_result_receipts SET outcome = 'failed'")).toThrow('immutable')
    expect(() => f.db.db.exec('DELETE FROM ios_xcode_result_receipts')).toThrow('retained')
  })

  it.each(['cancel', 'expiry', 'fence', 'recovery'] as const)('refuses late receipts after %s', async reason => {
    const f = await collecting()
    let claim = f.claim
    if (reason === 'cancel') f.db.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(claim.taskId)
    if (reason === 'expiry') f.setClock('2026-10-13T01:01:00.000Z')
    if (reason === 'fence') claim = { ...claim, fencingToken: claim.fencingToken + 1 }
    if (reason === 'recovery') f.leases.markRecoveryRequired(claim, 'IOS_XCODE_RUN_FAILED')
    expect(() => f.results.accept(claim, f.executions[0].taskVideoId, f.evidence())).toThrow()
    expect(receipts()).toHaveLength(0)
  })

  it('uses renewed durable deadline, not acquisition snapshot', async () => {
    const f = await collecting()
    f.setClock('2026-10-13T01:00:50.000Z')
    f.leases.renew(f.claim, 120_000)
    f.setClock('2026-10-13T01:01:30.000Z')
    f.results.accept(f.claim, f.executions[0].taskVideoId, f.evidence())
    expect(receipts()).toHaveLength(1)
  })

  it.each(['hash', 'video', 'media', 'plan'] as const)('rejects unverified %s evidence', async reason => {
    const f = await collecting()
    const evidence = f.evidence()
    if (reason === 'hash') evidence.resultBytes = Buffer.from(evidence.resultBytes.toString().replace('SDK_ERROR', 'OTHER')) // mutate explicitly below
    if (reason === 'hash') evidence.completionBytes = Buffer.from(evidence.completionBytes.toString().replace(/"resultSha256":"[a-f0-9]+"/, `"resultSha256":"${'a'.repeat(64)}"`))
    if (reason === 'media' && evidence.outputObservation?.status === 'observed') evidence.outputObservation.mediaIntegrity = 'failed'
    if (reason === 'plan' && evidence.outputObservation?.status === 'observed') evidence.outputObservation.planChecks = 'unknown'
    expect(() => f.results.accept(f.claim, f.executions[reason === 'video' ? 1 : 0].taskVideoId, evidence)).toThrow()
    expect(receipts()).toHaveLength(0)
  })

  it('refuses finalization with partial receipts, leaving all videos nonterminal', async () => {
    const f = await collecting()
    f.results.accept(f.claim, f.executions[0].taskVideoId, f.evidence())
    f.release()
    expect(() => f.results.finalize(f.claim)).toThrow('INCOMPLETE')
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).map(v => v.status)).toEqual(['running', 'running'])
  })

  it('rolls back all video terminal writes if the second attempt is stale', async () => {
    const f = await collecting()
    f.executions.forEach((v, i) => f.results.accept(f.claim, v.taskVideoId, f.evidence(i)))
    f.db.videoExecutions.createAttempt(f.executions[1].videoRunResultId)
    f.release()
    expect(() => f.results.finalize(f.claim)).toThrow('STALE')
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).map(v => v.status)).toEqual(['running', 'running'])
    expect(f.db.videoExecutions.listAttempts(f.executions[0].videoRunResultId)[0].status).toBe('running')
  })

  it.each(['cancel', 'deadline', 'recovery-release'] as const)('does not publish staged successes after %s', async reason => {
    const f = await collecting()
    f.executions.forEach((v, i) => f.results.accept(f.claim, v.taskVideoId, f.evidence(i)))
    if (reason === 'recovery-release') f.leases.markRecoveryRequired(f.claim, 'IOS_XCODE_RUN_FAILED')
    if (reason === 'recovery-release') f.leases.release(f.claim, { leaseId: f.claim.leaseId, fencingToken: f.claim.fencingToken,
      target: { udid: '00008150-000404A80E62401C', bundleId: f.claim.bundleId }, noActiveOperations: true, observedAt: f.now() })
    else f.release()
    if (reason === 'cancel') f.db.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(f.claim.taskId)
    if (reason === 'deadline') f.setClock('2026-10-13T01:05:00.000Z')
    expect(() => f.results.finalize(f.claim)).toThrow()
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).some(v => v.status === 'passed')).toBe(false)
  })

  it('rejects a canonical but registry-mismatched manifest before creating attempts', async () => {
    f = await resultFixture()
    const { schemaVersion: _schema, videos, ...spec } = f.manifest.manifest
    const manifest = createIosExecutionManifest({ ...spec, environment: { ...spec.environment, sdk: { ...spec.environment.sdk, version: 'fake' } },
      videos: videos.map(({ inputPath: _i, outputPath: _o, resultPath: _r, ...v }) => v) })
    expect(() => f!.results.begin(f!.claim, manifest)).toThrow('ENVIRONMENT_MISMATCH')
    expect(f.db.videoExecutions.listAttempts(f.executions[0].videoRunResultId)).toHaveLength(0)
  })
  it('does not label an orphan output from a failed SDK result as media-integrity passed', async () => {
    const f = await collecting()
    const evidence = { ...f.evidence(0, true), outputObservation: f.evidence(0).outputObservation }
    f.results.accept(f.claim, f.executions[0].taskVideoId, evidence)
    f.results.accept(f.claim, f.executions[1].taskVideoId, f.evidence(1))
    f.release()
    f.results.finalize(f.claim)
    const result = f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId)[0]
    expect(result.status).toBe('failed')
    expect(result.mediaIntegrityStatus).not.toBe('passed')
  })

  it('rechecks stored receipt video identity before any terminal result writes', async () => {
    const f = await collecting()
    const wrongVideo = f.evidence(1)
    // Simulate a buggy privileged importer: immutable receipt columns are not
    // themselves a replacement for the final transactional identity check.
    f.db.db.prepare(`INSERT INTO ios_xcode_result_receipts
      (lease_id, task_video_id, outcome, error_code, result_sha256, result_base64,
       completion_base64, output_observation_json, accepted_at) VALUES (?, ?, 'passed', NULL, ?, ?, ?, ?, ?)`)
      .run(f.claim.leaseId, f.executions[0].taskVideoId, hash(wrongVideo.resultBytes), wrongVideo.resultBytes.toString('base64'),
        wrongVideo.completionBytes.toString('base64'), JSON.stringify(wrongVideo.outputObservation), f.now())
    f.results.accept(f.claim, f.executions[1].taskVideoId, wrongVideo)
    f.release()
    expect(() => f.results.finalize(f.claim)).toThrow('RECEIPT_MISMATCH')
    expect(f.db.videoExecutions.listResultsForDeviceRun(f.claim.runId).map(v => v.status)).toEqual(['running', 'running'])
  })

})
