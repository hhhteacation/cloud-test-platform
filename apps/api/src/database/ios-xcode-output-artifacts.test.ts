import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArtifactService } from '../artifacts.js'
import { config } from '../config.js'
import { registerEvidenceRoutes } from '../routes/evidence-routes.js'
import { IosXcodeResultStore } from './stores/ios-xcode-result-store.js'
import { IosXcodeOutputArtifacts } from '../execution/ios-xcode-output-artifacts.js'
import { hash, resultFixture } from '../execution/test-support/ios-formal-result-fixture.js'

let f: Awaited<ReturnType<typeof resultFixture>> | undefined
const apps: ReturnType<typeof Fastify>[] = []
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); await f?.close(); f = undefined })
async function collecting() {
  f = await resultFixture(); f.results.begin(f.claim, f.manifest); f.leases.transition(f.claim, 'collecting'); return f
}
function staged(t: NonNullable<typeof f>, failed = -1) { t.executions.forEach((v, i) => t.results.accept(t.claim, v.taskVideoId, t.evidence(i, i === failed))) }
function assertUnpublished(t: NonNullable<typeof f>) {
  expect(t.db.db.prepare('SELECT * FROM task_outputs').all()).toEqual([])
  expect(t.db.videoExecutions.listResultsForDeviceRun(t.claim.runId).map(v => v.status)).toEqual(['running', 'running'])
  expect(t.db.db.prepare('SELECT finalized_at FROM ios_xcode_result_sessions').get()).toMatchObject({ finalized_at: null })
}

describe('formal iOS output registration and report delivery', () => {
  it('stages generated files privately, then publishes per-video report outputs after release', async () => {
    const t = await collecting(); staged(t)
    assertUnpublished(t)
    const receipts = t.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()
    for (const receipt of receipts) {
      expect(readFileSync(String(receipt.output_storage_path)).toString()).toMatch(/^output-[01]$/)
      expect(String(receipt.output_storage_path)).not.toContain('/snapshots/')
      expect(() => t.db.db.prepare('UPDATE ios_xcode_result_receipts SET output_storage_path = ? WHERE task_video_id = ?')
        .run('/arbitrary', String(receipt.task_video_id))).toThrow('immutable')
    }
    t.release(); t.results.finalize(t.claim)
    const report = t.db.getReport(t.claim.taskId)!
    expect(report.conclusion).toBe('passed')
    for (const [index, execution] of t.executions.entries()) {
      const result = report.videoRuns[execution.taskVideoId][t.claim.deviceId]
      expect(result.outputs).toHaveLength(1)
      expect(result.primaryOutput).toMatchObject({ videoRunResultId: execution.videoRunResultId, sizeBytes: t.evidence(index).outputBytes!.length })
      expect(result.primaryOutput?.previewUrl).toMatch(/^\/api\/outputs\/output-.+\/content$/)
      expect(result.primaryOutput?.downloadUrl).toMatch(/^\/api\/outputs\/output-.+\/download$/)
    }
  })
  it('serves exact recovered bytes through existing preview, Range and download routes', async () => {
    const t = await collecting(); staged(t); t.release(); t.results.finalize(t.claim)
    const app = Fastify(); apps.push(app)
    registerEvidenceRoutes(app, t.db, { ...config, tasksDir: path.join(t.directory, 'tasks') })
    const output = t.db.artifacts.listOutputsForVideoResult(t.executions[0].videoRunResultId)[0]
    const preview = await app.inject({ url: output.previewUrl })
    expect(preview.statusCode).toBe(200); expect(preview.rawPayload).toEqual(t.evidence().outputBytes)
    const range = await app.inject({ url: output.previewUrl, headers: { range: 'bytes=0-3' } })
    expect(range.statusCode).toBe(206); expect(range.rawPayload.toString()).toBe('outp')
    const download = await app.inject({ url: output.downloadUrl })
    expect(download.statusCode).toBe(200); expect(download.headers['content-disposition']).toContain(`attachment; filename="${output.name}"`)
    expect(download.rawPayload).toEqual(t.evidence().outputBytes)
    unlinkSync(String(t.db.getOutputRecord(output.id)!.storage_path))
    expect((await app.inject({ url: output.downloadUrl })).statusCode).toBe(404)
  })
  it('publishes no output for an SDK failure or its unrelated leftover bytes', async () => {
    const t = await collecting()
    const orphan = { ...t.evidence(0, true), outputBytes: t.evidence().outputBytes, outputObservation: t.evidence().outputObservation }
    t.results.accept(t.claim, t.executions[0].taskVideoId, orphan)
    t.results.accept(t.claim, t.executions[1].taskVideoId, t.evidence(1))
    t.release(); t.results.finalize(t.claim)
    expect(t.db.artifacts.listOutputsForVideoResult(t.executions[0].videoRunResultId)).toEqual([])
    expect(t.db.artifacts.listOutputsForVideoResult(t.executions[1].videoRunResultId)).toHaveLength(1)
  })
  it.each(['missing-bytes', 'wrong-bytes'] as const)('refuses %s before registering a receipt', async reason => {
    const t = await collecting(), evidence = t.evidence()
    evidence.outputBytes = reason === 'missing-bytes' ? undefined : Buffer.from('tampered')
    expect(() => t.results.accept(t.claim, t.executions[0].taskVideoId, evidence)).toThrow()
    expect(t.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()).toEqual([])
    assertUnpublished(t)
  })
  it.each(['missing', 'tampered', 'registration-error', 'stale-attempt'] as const)('rolls back both outputs and all terminal writes on second-video %s', async reason => {
    const t = await collecting(); staged(t)
    const receipts = t.db.db.prepare('SELECT * FROM ios_xcode_result_receipts WHERE task_video_id = ?').get(t.executions[1].taskVideoId)!
    if (reason === 'missing') rmSync(String(receipts.output_storage_path))
    if (reason === 'tampered') { chmodSync(String(receipts.output_storage_path), 0o600); writeFileSync(String(receipts.output_storage_path), 'tampered') }
    if (reason === 'registration-error') t.db.db.exec(`CREATE TRIGGER fail_second_output BEFORE INSERT ON task_outputs WHEN NEW.video_run_result_id = '${t.executions[1].videoRunResultId}' BEGIN SELECT RAISE(ABORT, 'injected registration failure'); END`)
    if (reason === 'stale-attempt') t.db.videoExecutions.createAttempt(t.executions[1].videoRunResultId)
    t.release(); expect(() => t.results.finalize(t.claim)).toThrow(); assertUnpublished(t)
    expect(t.db.videoExecutions.listAttempts(t.executions[0].videoRunResultId)[0].status).toBe('running')
  })
  it('fails closed without an explicit host output storage', async () => {
    const t = await collecting(), results = new IosXcodeResultStore(t.db.db, t.leases, t.db.videoExecutions,
      { environmentFor: () => structuredClone(t.manifest.manifest.environment), now: t.now })
    expect(() => results.accept(t.claim, t.executions[0].taskVideoId, t.evidence())).toThrow('STORAGE_REQUIRED')
  })
  it('rechecks cancellation after file persistence and reports only the unregistered file as orphan', async () => {
    const t = await collecting(), storage = new IosXcodeOutputArtifacts(path.join(t.directory, 'artifacts'))
    const results = new IosXcodeResultStore(t.db.db, t.leases, t.db.videoExecutions, {
      environmentFor: () => structuredClone(t.manifest.manifest.environment), now: t.now,
      outputArtifacts: { verify: storage.verify.bind(storage), persist: (bytes, expected) => {
        const output = storage.persist(bytes, expected)
        t.db.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.claim.taskId)
        return output
      } },
    })
    expect(() => results.accept(t.claim, t.executions[0].taskVideoId, t.evidence())).toThrow()
    expect(t.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()).toEqual([])
    const service = new ArtifactService(t.db, { config: { ...config, artifactsDir: path.join(t.directory, 'artifacts') } })
    expect(await service.reportOrphans()).toHaveLength(1)
  })
  it('does not report staged or published outputs as uploaded-file orphans', async () => {
    const t = await collecting(); staged(t)
    const service = new ArtifactService(t.db, { config: { ...config, artifactsDir: path.join(t.directory, 'artifacts') } })
    expect(await service.reportOrphans()).toEqual([])
    t.release(); t.results.finalize(t.claim)
    expect(await service.reportOrphans()).toEqual([])
  })
  it('compares canonical output paths and uploaded paths through a configured directory alias', async () => {
    const t = await collecting(); staged(t)
    const root = path.join(t.directory, 'artifacts'), alias = path.join(t.directory, 'artifacts-alias')
    symlinkSync(root, alias)
    mkdirSync(path.join(root, 'store-upload'))
    const uploadPath = path.join(alias, 'store-upload', 'clip.mp4')
    writeFileSync(uploadPath, 'clip')
    t.db.artifacts.insert({ kind: 'video', originalName: 'clip.mp4', mimeType: 'video/mp4',
      storagePath: uploadPath, sizeBytes: 4, sha256: hash('clip') })
    mkdirSync(path.join(root, 'store-orphan'))
    const service = new ArtifactService(t.db, { config: { ...config, artifactsDir: alias } })
    expect(await service.reportOrphans()).toEqual([path.join(alias, 'store-orphan')])
    t.release(); t.results.finalize(t.claim)
    expect(await service.reportOrphans()).toEqual([path.join(alias, 'store-orphan')])
  })
  it('keeps legacy passed receipts without a stored output nonterminal rather than publishing a broken link', async () => {
    const t = await collecting(); staged(t)
    t.db.db.exec('DROP TRIGGER ios_xcode_result_receipt_immutable') // isolated corruption / legacy importer only
    t.db.db.prepare('UPDATE ios_xcode_result_receipts SET output_storage_path = NULL, output_size_bytes = NULL, output_sha256 = NULL').run()
    t.release(); expect(() => t.results.finalize(t.claim)).toThrow('OUTPUT_RECEIPT_MISMATCH'); assertUnpublished(t)
  })
  it('does not accept filesystem failure as a receipt or successful output', async () => {
    const t = await collecting(), persist = vi.fn(() => { throw new Error('disk full') })
    const results = new IosXcodeResultStore(t.db.db, t.leases, t.db.videoExecutions, {
      environmentFor: () => structuredClone(t.manifest.manifest.environment), now: t.now, outputArtifacts: { persist, verify: vi.fn() },
    })
    expect(() => results.accept(t.claim, t.executions[0].taskVideoId, t.evidence())).toThrow('disk full')
    expect(t.db.db.prepare('SELECT * FROM ios_xcode_result_receipts').all()).toEqual([]); assertUnpublished(t)
  })
})
