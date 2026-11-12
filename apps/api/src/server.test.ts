import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AppConfig } from './config.js'
import { buildServer } from './server.js'
import { ArtifactService } from './artifacts.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function testConfig(): Promise<AppConfig> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cloud-test-server-'))
  directories.push(dataDir)
  return {
    host: '127.0.0.1', port: 3000, rootDir: dataDir, dataDir,
    databasePath: path.join(dataDir, 'cloud-test.sqlite'),
    artifactsDir: path.join(dataDir, 'artifacts'), tasksDir: path.join(dataDir, 'tasks'),
    quarantineDir: path.join(dataDir, '.quarantine'), trashDir: path.join(dataDir, '.trash'),
    adbPath: '/usr/bin/true', aaptPath: '/usr/bin/true',
    ffmpegPath: '/usr/bin/true', ffprobePath: '/usr/bin/true',
    maxApkBytes: 1024, maxVideoBytes: 1024, maxTaskVideos: 32, maxTaskInputVideoBytes: 1024, minFreeDiskBytes: 1,
    maxConcurrentUploads: 1, maxProcessOutputBytes: 1024, maxLogcatBytes: 4096,
    processKillGraceMs: 10, pollIntervalMs: 10, endpointResolutionDeadlineMs: 100, attemptRecoveryDeadlineMs: 100,
    morphoDataPackAssetsDir: path.join(dataDir, 'absent-morpho-assets'),
    managedObservationAdoptionEnabled: false,
    managedObservationAdoptionDeviceIds: [],
  }
}

describe('API Composition Root', () => {
  it('standalone Demo import defaults to disabled behind the local guard, without provisioning migration 031', async () => {
    const config = await testConfig()
    const app = await buildServer({ config, skipPreflight: true })
    try {
      const url = '/api/ios/demo-video-imports'
      expect((await app.inject(`${url}/catalog`)).json()).toMatchObject({ enabled: false, reason: 'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', targets: [], videos: [] })
      expect((await app.inject(url)).json()).toEqual([])
      expect((await app.inject({ method: 'POST', url, payload: { requestId: randomUUID(), deviceId: 'iphone', videoArtifactId: 'video' } })).statusCode).toBe(503)
      expect((await app.inject({ url: `${url}/catalog`, headers: { host: '192.168.1.20:3000' } })).statusCode).toBe(403)
      const database = new DatabaseSync(config.databasePath)
      try { expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined() }
      finally { database.close() }
    } finally { await app.close() }
  })
  it('注册本机访问保护和拆分后的健康检查路由', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    const local = await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'localhost:3000' } })
    expect(local.statusCode).toBe(200)
    expect(local.json()).toMatchObject({ status: 'ok', accessMode: 'local-single-user' })

    const catalog = await app.inject({ method: 'GET', url: '/api/ios/xcode/catalog', headers: { host: 'localhost:3000' } })
    expect(catalog.statusCode).toBe(200)
    expect(catalog.json()).toMatchObject({ executionEnabled: false, templates: [{ id: 'video-stabilizer-demo', integrity: 'unavailable' }], videos: [], devices: [] })
    const remoteCatalog = await app.inject({ method: 'GET', url: '/api/ios/xcode/catalog', headers: { host: '192.168.1.20:3000' } })
    expect(remoteCatalog.statusCode).toBe(403)

    const lan = await app.inject({ method: 'GET', url: '/api/health', headers: { host: '192.168.1.20:3000' } })
    expect(lan.statusCode).toBe(403)
    await app.close()
  })
  it('正式构建路由存在但默认拒绝签名，同时受本机访问保护且不创建运行任务', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    try {
      const url = '/api/ios/xcode/preparations/missing/builds'
      const response = await app.inject({ method: 'POST', url, payload: { requestId: randomUUID(), expectedSpecificationSha256: 'a'.repeat(64) } })
      expect(response.statusCode).toBe(503)
      expect(response.json().code).toBe('IOS_PLATFORM_BUILD_NOT_CONFIGURED')
      expect(response.headers['cache-control']).toBe('no-store')
      const unsafe = await app.inject({ method: 'POST', url, payload: { requestId: randomUUID(), expectedSpecificationSha256: 'a'.repeat(64), keychainPath: '/private/keychain' } })
      expect(unsafe.statusCode).toBe(400); expect(unsafe.json().code).toBe('INVALID_IOS_BUILD_REQUEST')
      expect((await app.inject('/api/ios/xcode/preparations/missing/builds/missing')).statusCode).toBe(404)
      expect((await app.inject({ method: 'POST', url, headers: { host: '192.168.1.20:3000' }, payload: {} })).statusCode).toBe(403)
      expect((await app.inject('/api/tasks')).json()).toEqual([])
    } finally { await app.close() }
  })
  it('接入正式 iOS 准备记录路由并保留本机访问保护，不开启构建或执行', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    try {
      const list = await app.inject('/api/ios/xcode/preparations')
      expect(list.statusCode).toBe(200); expect(list.json()).toEqual([])
      expect(list.headers['cache-control']).toBe('no-store')
      const invalid = await app.inject({ method: 'POST', url: '/api/ios/xcode/preparations', payload: { signingAuthorized: true } })
      expect(invalid.statusCode).toBe(400); expect(invalid.json().code).toBe('INVALID_IOS_PREPARATION')
      const missing = await app.inject({ method: 'POST', url: '/api/ios/xcode/preparations/missing/cancel' })
      expect(missing.statusCode).toBe(404)
      expect((await app.inject({ url: '/api/ios/xcode/preparations', headers: { host: '192.168.1.20:3000' } })).statusCode).toBe(403)
      expect((await app.inject({ method: 'POST', url: '/api/ios/xcode/preparations/any/start', payload: {} })).statusCode).toBe(404)
      expect((await app.inject('/api/tasks')).json()).toEqual([])
    } finally { await app.close() }
  })

  it('正式工程任务晋级路由存在、默认阻断且拒绝浏览器授权与远程访问', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    try {
      const url = '/api/ios/xcode/preparations/missing/builds/missing/task'
      const input = { requestId: randomUUID(), expectedSpecificationSha256: 'a'.repeat(64), expectedProductSha256: 'b'.repeat(64) }
      const response = await app.inject({ method: 'POST', url, payload: input })
      expect(response.statusCode).toBe(409); expect(response.json().code).toBe('IOS_PROMOTION_NOT_CONFIGURED')
      expect(response.headers['cache-control']).toBe('no-store')
      const unsafe = await app.inject({ method: 'POST', url, payload: { ...input, installAuthorized: true } })
      expect(unsafe.statusCode).toBe(400); expect(unsafe.json().code).toBe('INVALID_IOS_PROMOTION_REQUEST')
      expect((await app.inject({ method: 'POST', url, headers: { host: '192.168.1.20:3000' }, payload: input })).statusCode).toBe(403)
      expect((await app.inject('/api/tasks')).json()).toEqual([])
    } finally { await app.close() }
  })

})

describe('formal iOS device-check composition', () => {
  it('registers read-only history and explicit checks behind the local access boundary without accepting browser authority', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    try {
      const url = '/api/ios/xcode/tasks/missing/device-check'
      const history = await app.inject(url)
      expect(history.statusCode).toBe(404); expect(history.json().code).toBe('IOS_CHECK_TASK_NOT_FOUND')
      expect(history.headers['cache-control']).toBe('no-store')
      const invalid = await app.inject({ method: 'POST', url, payload: { requestId: randomUUID(), installAuthorized: true } })
      expect(invalid.statusCode).toBe(400); expect(invalid.json().code).toBe('INVALID_IOS_DEVICE_CHECK')
      const missing = await app.inject({ method: 'POST', url, payload: { requestId: randomUUID() } })
      expect(missing.statusCode).toBe(404); expect(missing.json().code).toBe('IOS_CHECK_TASK_NOT_FOUND')
      expect((await app.inject({ url, headers: { host: '192.168.1.20:3000' } })).statusCode).toBe(403)
      expect((await app.inject({ method: 'POST', url, headers: { host: '192.168.1.20:3000' }, payload: { requestId: randomUUID() } })).statusCode).toBe(403)
    } finally { await app.close() }
  })
})

describe('upload boundary guard', () => {
  it('rejects invalid boundaries before reading the request body or invoking request.file()', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    const file = vi.fn(async () => { throw new Error('invalid request reached file parser') })
    const parseBody = vi.fn()
    app.addHook('onRequest', async request => { request.file = file })
    app.addHook('preParsing', async (_request, _reply, payload) => { parseBody(); return payload })
    try {
      for (const contentType of [
        'multipart/form-data', 'multipart/form-data; boundary=""',
        `multipart/form-data; boundary=${'a'.repeat(71)}`,
        `multipart/form-data; boundary=${'a'.repeat(252)}`,
        'multipart/form-data; boundary=first; BOUNDARY=second',
        'multipart/form-data; boundary*0=first; boundary=second',
        'multipart/form-data; boundary="open',
        'multipart/form-data; boundary="fixture"garbage',
      ]) {
        const response = await app.inject({ method: 'POST', url: '/api/artifacts?kind=video',
          headers: { 'content-type': contentType }, payload: 'unparsed fixture' })
        expect(response.statusCode, contentType).toBe(400)
        expect(response.json()).toMatchObject({ code: 'INVALID_MULTIPART_BOUNDARY' })
      }
      expect(file).not.toHaveBeenCalled()
      expect(parseBody).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

  it('preserves remote 403 and validates IPA boundaries without disabling iOS', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    try {
      const headers = { 'content-type': 'multipart/form-data' }
      const remote = await app.inject({ method: 'POST', url: '/api/artifacts?kind=video',
        headers: { ...headers, origin: 'https://outside.example' }, payload: 'fixture' })
      expect(remote.statusCode).toBe(403)
      expect(remote.json().code).toBe('LOCAL_ACCESS_ONLY')
      const ipa = await app.inject({ method: 'POST', url: '/api/artifacts?kind=ipa', headers, payload: 'fixture' })
      expect(ipa.statusCode).toBe(400)
      expect(ipa.json().code).toBe('INVALID_MULTIPART_BOUNDARY')
      const json = await app.inject({ method: 'POST', url: '/api/tasks', payload: { platform: 'android' } })
      expect(json.statusCode).toBe(400)
      expect(json.json().code).toBe('TASK_NAME_REQUIRED')
    } finally { await app.close() }
  })

  it('accepts real multipart parsing for browser FormData, quoted boundaries and the 70-character limit', async () => {
    const app = await buildServer({ config: await testConfig(), skipPreflight: true })
    const contents = 'fixture-video'
    const save = vi.spyOn(ArtifactService.prototype, 'saveUpload').mockImplementation(async (part, kind) => {
      let received = ''
      for await (const chunk of part.file) received += chunk.toString()
      expect(received).toBe(contents)
      return { id: 'fixture', kind, originalName: part.filename, mimeType: part.mimetype,
        storagePath: '/fixture/input.mp4', sizeBytes: received.length, sha256: 'fixture', createdAt: 'fixture' }
    })
    try {
      for (const [boundary, encoded] of [
        ['fixture', 'fixture'], ['a'.repeat(70), 'a'.repeat(70)],
        ['internal space', '"internal space"'],
      ]) {
        const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="input.mp4"\r\nContent-Type: video/mp4\r\n\r\n${contents}\r\n--${boundary}--\r\n`
        const response = await app.inject({ method: 'POST', url: '/api/artifacts?kind=video',
          headers: { 'content-type': `multipart/form-data; boundary=${encoded}` }, payload })
        expect(response.statusCode, encoded).toBe(201)
      }
      const body = new FormData()
      body.append('file', new Blob([contents], { type: 'video/mp4' }), 'input.mp4')
      const browserRequest = new Request('http://localhost/api/artifacts?kind=video', { method: 'POST', body })
      const response = await app.inject({ method: 'POST', url: '/api/artifacts?kind=video',
        headers: { 'content-type': browserRequest.headers.get('content-type')! },
        payload: Buffer.from(await browserRequest.arrayBuffer()) })
      expect(response.statusCode).toBe(201)
      expect(save).toHaveBeenCalledTimes(4)
    } finally { save.mockRestore(); await app.close() }
  })
})
