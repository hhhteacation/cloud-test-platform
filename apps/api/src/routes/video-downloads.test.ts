import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ArtifactService } from '../artifacts.js'
import { config } from '../config.js'
import { PlatformDatabase } from '../database.js'
import { registerArtifactRoutes } from './artifact-routes.js'
import { registerEvidenceRoutes } from './evidence-routes.js'

function dispositionName(header: string | number | string[] | undefined) {
  return decodeURIComponent(String(header).split("filename*=UTF-8''")[1])
}

describe('original input and descriptive output downloads', () => {
  let db: PlatformDatabase
  let app: ReturnType<typeof Fastify>
  let directory: string
  let filePath: string

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'video-downloads-'))
    filePath = path.join(directory, 'input.mp4')
    await writeFile(filePath, '0123456789')
    db = new PlatformDatabase({ databasePath: ':memory:', seedDevice: false, markInterruptedTasks: false })
    app = Fastify()
    registerArtifactRoutes(app, db, new ArtifactService(db))
    registerEvidenceRoutes(app, db, { ...config, tasksDir: directory })
  })
  afterEach(async () => {
    await app?.close()
    db?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  function fixture() {
    const apk = db.artifacts.insert({ kind: 'apk', originalName: 'test.apk', mimeType: 'application/vnd.android.package-archive',
      packageName: 'com.sdktest.platform', storagePath: filePath, sizeBytes: 10, sha256: 'apk' })
    const videos = ['test.mp4', '飞书 20260724-172236.MP4'].map((name, index) => db.artifacts.insert({
      kind: 'video', originalName: name, mimeType: 'video/mp4', storagePath: filePath, sizeBytes: 10, sha256: `video-${index}`,
    }))
    const devices = [['HONOR', 'FCP-AN10'], ['vivo', 'V2324A']].map(([manufacturer, model], index) => db.devices.upsertAdb({
      id: `device-${index}`, serial: `serial-${index}`, name: model, manufacturer, model,
      osVersion: 'Android 14', apiLevel: 34, architecture: 'arm64-v8a',
    }))
    const task = db.createTask({ name: 'downloads', apkArtifactId: apk.id, videoArtifactIds: videos.map(v => v.id),
      deviceIds: devices.map(d => d.id), timeoutSeconds: 300 })
    return { apk, videos, devices, task }
  }

  it('advertises an input download URL in metadata and task views', async () => {
    const { videos, task } = fixture()
    const response = await app.inject(`/api/artifacts/${videos[1].id}`)
    expect(response.json()).toMatchObject({ name: videos[1].originalName, downloadUrl: `/api/artifacts/${videos[1].id}/download` })
    expect(task.videos[1].asset.downloadUrl).toBe(`/api/artifacts/${videos[1].id}/download`)
  })

  it.each(['content', 'download'])('preserves the original Unicode input name on /%s without changing bytes', async suffix => {
    const { videos } = fixture()
    const response = await app.inject(`/api/artifacts/${videos[1].id}/${suffix}`)
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('0123456789')
    expect(response.headers['content-disposition']).toMatch(new RegExp(`^${suffix === 'content' ? 'inline' : 'attachment'};`))
    expect(dispositionName(response.headers['content-disposition'])).toBe(videos[1].originalName)
  })

  it('resolves each output using its own source video and device, including old generic-name rows', async () => {
    const { task, devices } = fixture()
    for (const [index, video] of task.videos.entries()) {
      for (const device of devices) {
        const result = task.videoRuns[video.id][device.id]
        const output = db.artifacts.addVideoOutput({ videoRunResultId: result.id, storagePath: filePath, sizeBytes: 10, sha256: result.id })!
        const expected = `${device.manufacturer}_${device.model}_${index === 0 ? 'test' : '飞书 20260724-172236'}_stabilized.mp4`
        // Simulates the same persisted output.mp4 rows written by historical versions.
        expect(db.db.prepare('SELECT name FROM task_outputs WHERE id = ?').get(output.id)?.name).toBe('output.mp4')
        expect(output.name).toBe(expected)
        expect(db.getOutputRecord(output.id)?.name).toBe(expected)
        expect(db.artifacts.getOutput(output.id)?.name).toBe(expected)
        expect(db.artifacts.listOutputsForRun(result.deviceRunId).find(v => v.id === output.id)?.name).toBe(expected)
        expect(db.artifacts.listOutputsForVideoResult(result.id)[0].name).toBe(expected)
        expect(db.getReport(task.id)?.videoRuns[video.id][device.id].outputs[0].name).toBe(expected)
        for (const suffix of ['content', 'download']) {
          const response = await app.inject(`/api/outputs/${output.id}/${suffix}`)
          expect(response.statusCode).toBe(200)
          expect(response.body).toBe('0123456789')
          expect(dispositionName(response.headers['content-disposition'])).toBe(expected)
        }
      }
    }
  })

  it('supports legacy outputs without a video-result link and preserves explicit non-generic names', () => {
    const { task, devices } = fixture()
    const result = task.videoRuns[task.videos[0].id][devices[0].id]
    const output = db.artifacts.addOutput({ taskId: task.id, runId: result.deviceRunId, storagePath: filePath, sizeBytes: 10, sha256: 'legacy' })
    expect(output.name).toBe('HONOR_FCP-AN10_test_stabilized.mp4')
    db.db.prepare('UPDATE task_outputs SET name = ? WHERE id = ?').run('custom.mp4', output.id)
    expect(db.getOutputRecord(output.id)?.name).toBe('custom.mp4')
  })

  it.each(['content', 'download'])('keeps Range responses working on named /%s routes', async suffix => {
    const { task, devices, videos } = fixture()
    const result = task.videoRuns[task.videos[1].id][devices[0].id]
    const output = db.artifacts.addVideoOutput({ videoRunResultId: result.id, storagePath: filePath, sizeBytes: 10, sha256: 'output' })!
    for (const url of [`/api/artifacts/${videos[1].id}/${suffix}`, `/api/outputs/${output.id}/${suffix}`]) {
      const partial = await app.inject({ url, headers: { range: 'bytes=2-5' } })
      expect(partial.statusCode).toBe(206)
      expect(partial.body).toBe('2345')
      expect(partial.headers['content-range']).toBe('bytes 2-5/10')
      expect(partial.headers['content-disposition']).toBeDefined()
      const invalid = await app.inject({ url, headers: { range: 'bytes=20-30' } })
      expect(invalid.statusCode).toBe(416)
      const suffixRange = await app.inject({ url, headers: { range: 'bytes=-4' } })
      expect(suffixRange.statusCode).toBe(206)
      expect(suffixRange.body).toBe('6789')
    }
  })

  it('returns 404 for missing records, non-video inputs and missing disk files', async () => {
    const { apk, videos } = fixture()
    expect((await app.inject('/api/outputs/missing/download')).statusCode).toBe(404)
    for (const suffix of ['content', 'download']) {
      expect((await app.inject(`/api/artifacts/missing/${suffix}`)).statusCode).toBe(404)
      expect((await app.inject(`/api/artifacts/${apk.id}/${suffix}`)).statusCode).toBe(404)
    }
    await unlink(filePath)
    expect((await app.inject(`/api/artifacts/${videos[0].id}/download`)).statusCode).toBe(404)
  })
})
