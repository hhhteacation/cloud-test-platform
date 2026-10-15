import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PlatformDatabase } from '../database.js'
import type { AppConfig } from '../config.js'
import type { ArtifactRecord, DeviceProfile } from '../types.js'
import { registerIosXcodeRoutes } from '../routes/ios-xcode-routes.js'
import { IosXcodeCatalogService, type RegisteredXcodeTemplate } from './xcode-catalog.js'
import { videoStabilizerTemplate } from './templates/video-stabilizer-v1.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
let directory: string
let config: AppConfig
let template: RegisteredXcodeTemplate
let videos: ArtifactRecord[]
let devices: DeviceProfile[]
let database: ConstructorParameters<typeof IosXcodeCatalogService>[1]
let service: IosXcodeCatalogService
const input = () => ({ templateId: 'demo', templateVersion: 'v1', videoArtifactIds: ['video-2', 'video-1'], deviceId: 'iphone' })
const templateRoot = () => path.join(directory, 'ios-templates/demo/v1')
beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), 'xcode-catalog-')))
  config = { dataDir: directory, artifactsDir: path.join(directory, 'artifacts'), maxVideoBytes: 1024, maxTaskVideos: 10, maxTaskInputVideoBytes: 4096 } as AppConfig
  const sourceFiles = ['Demo.xcodeproj/project.pbxproj', 'SDK.framework/SDK', 'Demo/resource.xml']
  await mkdir(templateRoot(), { recursive: true })
  for (const filename of sourceFiles) {
    const absolute = path.join(templateRoot(), filename)
    await mkdir(path.dirname(absolute), { recursive: true }); await writeFile(absolute, filename)
  }
  template = {
    id: 'demo', name: 'Registered Demo', version: 'v1', rootRelativePath: 'demo/v1',
    projectRelativePath: 'Demo.xcodeproj', scheme: 'RealScheme', configuration: 'Debug', bundleId: 'com.example.demo',
    protocolId: 'manifest-v1', sdkName: 'SDK.framework', sdkVersion: '2', resourcePaths: ['Demo/resource.xml'],
    files: sourceFiles.map(filename => ({ path: filename, sizeBytes: Buffer.byteLength(filename), sha256: sha(filename) })),
  }
  await mkdir(config.artifactsDir)
  videos = await Promise.all(['video-1', 'video-2'].map(async id => {
    const filename = path.join(config.artifactsDir, `${id}.mp4`)
    await writeFile(filename, id)
    return { id, kind: 'video', originalName: `${id}.mp4`, mimeType: 'video/mp4', storagePath: filename, sizeBytes: Buffer.byteLength(id), sha256: sha(id), createdAt: '2026-10-12T00:00:00Z' } as ArtifactRecord
  }))
  const device = { id: 'iphone', platform: 'ios', name: 'iPhone', serial: 'UDID', osVersion: '18', eligible: true } as DeviceProfile
  devices = [device, { ...device, id: 'android', platform: 'android' }]
  database = { listVideoArtifacts: vi.fn(() => videos), getArtifact: vi.fn(id => videos.find(video => video.id === id)), listDevices: vi.fn(() => devices), getDevice: vi.fn(id => devices.find(device => device.id === id)) }
  service = new IosXcodeCatalogService(config, database, [template])
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

describe('registered Xcode catalog and read-only configuration checks', () => {
  it('returns real registered inputs, filters Android, never infers device readiness or enables execution', async () => {
    const result = await service.catalog()
    expect(result.templates[0]).toMatchObject({ id: 'demo', integrity: 'verified', scheme: 'RealScheme', resources: { count: 1 } })
    expect(result.devices).toEqual([{ id: 'iphone', name: 'iPhone', osVersion: '18', readiness: 'unknown' }])
    expect(result.videos.map(video => video.id)).toEqual(['video-1', 'video-2'])
    expect(result.executionEnabled).toBe(false)
    expect(result.blockers).toHaveLength(3)
    expect(JSON.stringify(result)).not.toContain(directory)
    expect(JSON.stringify(result)).not.toContain('UDID')
  })
  it('describes separate signed-build approval and task registration without claiming device execution', async () => {
    for (const result of [await service.catalog(), await service.preflight(input())]) {
      expect(result.executionEnabled).toBe(false)
      expect(result.blockers).toEqual([
        { code: 'XCODE_SIGNED_BUILD_REQUIRED', message: '配置校验不会生成或安装 App；需另行申请审批签名构建并验收产物，校验通过不代表签名已获授权。' },
        { code: 'IOS_DEVICE_GATE_NOT_CONNECTED', message: '设备排他、安装身份和就绪检查尚未接入；设备就绪状态未知。' },
        { code: 'IOS_PROTOCOL_DISPATCH_NOT_CONNECTED', message: '已验收产物可登记正式任务，但设备执行与结果回收尚未接通；当前不能开始测试。' },
      ])
    }
  })
  it('freezes ordered hashes and registered build settings, but not an app hash or execution manifest', async () => {
    const result = await service.preflight(input())
    expect(result.configurationValid).toBe(true); expect(result.executionEnabled).toBe(false)
    expect(result.specification.videos.map(video => video.artifactId)).toEqual(['video-2', 'video-1'])
    expect(result.specification.build.scheme).toBe('RealScheme')
    expect(result.specificationSha256).toBe(createHash('sha256').update(JSON.stringify(result.specification)).digest('hex'))
    expect(result.specification).not.toHaveProperty('application')
    const again = await service.preflight(input())
    expect(again.specificationSha256).toBe(result.specificationSha256)
  })
  it.each([
    null, [], {}, { ...input(), rootPath: '/tmp/arbitrary' }, { ...input(), scheme: 'Injected' },
    { ...input(), templateId: 5 }, { ...input(), videoArtifactIds: [] },
    { ...input(), videoArtifactIds: ['video-1', 'video-1'] }, { ...input(), videoArtifactIds: [5] },
    { ...input(), videoArtifactIds: Array.from({ length: 11 }, (_, i) => String(i)) },
  ])('rejects malformed requests and path/build injection %#', async bad => {
    await expect(service.preflight(bad)).rejects.toMatchObject({ code: 'INVALID_XCODE_CONFIGURATION' })
  })
  it('rejects missing and outdated template identities', async () => {
    await expect(service.preflight({ ...input(), templateId: 'unknown' })).rejects.toMatchObject({ code: 'XCODE_TEMPLATE_NOT_FOUND' })
    await expect(service.preflight({ ...input(), templateVersion: 'v0' })).rejects.toMatchObject({ code: 'XCODE_TEMPLATE_VERSION_CHANGED' })
  })
  it('detects source tampering even after successful catalog loading', async () => {
    expect((await service.catalog()).templates[0].integrity).toBe('verified')
    await writeFile(path.join(templateRoot(), template.files[0].path), 'modified')
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_TEMPLATE_UNAVAILABLE' })
    expect((await service.catalog()).templates[0].integrity).toBe('unavailable')
  })
  it.each(['file', 'directory', 'symlink', 'hardlink', 'missing', 'parent-symlink'])('rejects unregistered or unsafe template inputs: %s', async kind => {
    const filename = path.join(templateRoot(), template.files[0].path)
    if (kind === 'file') await writeFile(path.join(templateRoot(), 'unexpected.xcconfig'), 'injected')
    if (kind === 'directory') await mkdir(path.join(templateRoot(), 'extra'))
    if (kind === 'symlink') { await rm(filename); await symlink(videos[0].storagePath, filename) }
    if (kind === 'hardlink') await link(filename, path.join(directory, 'alias'))
    if (kind === 'missing') await rm(filename)
    if (kind === 'parent-symlink') {
      const parent = path.dirname(filename); const outside = path.join(directory, 'outside')
      await mkdir(outside); await writeFile(path.join(outside, path.basename(filename)), template.files[0].path)
      await rm(parent, { recursive: true }); await symlink(outside, parent)
    }
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_TEMPLATE_UNAVAILABLE' })
  })
  it.each(['iphone-missing', 'android', 'iphone-no-serial'])('rejects non-iOS or unregistered device identities: %s', async id => {
    devices.push({ ...devices[0], id: 'iphone-no-serial', serial: undefined })
    await expect(service.preflight({ ...input(), deviceId: id })).rejects.toMatchObject({ code: 'IOS_DEVICE_NOT_REGISTERED' })
  })
  it('rejects wrong-kind and removed videos', async () => {
    await expect(service.preflight({ ...input(), videoArtifactIds: ['unknown'] })).rejects.toMatchObject({ code: 'XCODE_VIDEO_NOT_FOUND' })
    videos[0].kind = 'ipa'
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_VIDEO_NOT_FOUND' })
  })
  it.each(['tamper', 'missing', 'symlink', 'hardlink', 'outside', 'non-mp4'])('rejects unavailable video input: %s', async kind => {
    const file = videos[0].storagePath
    if (kind === 'tamper') await writeFile(file, 'VIDEO-1')
    if (kind === 'missing') await rm(file)
    if (kind === 'symlink') { await rm(file); await symlink(videos[1].storagePath, file) }
    if (kind === 'hardlink') await link(file, path.join(directory, 'video-alias'))
    if (kind === 'outside') { videos[0].storagePath = path.join(directory, 'outside.mp4'); await writeFile(videos[0].storagePath, 'video-1') }
    if (kind === 'non-mp4') videos[0].originalName = 'movie.mov'
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_VIDEO_UNAVAILABLE' })
  })
  it('enforces individual, transport and total limits', async () => {
    videos[0].sizeBytes = 1025
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_VIDEO_LIMIT_EXCEEDED' })
    videos[0].sizeBytes = 7; config.maxTaskInputVideoBytes = 10
    await expect(service.preflight(input())).rejects.toMatchObject({ code: 'XCODE_VIDEO_LIMIT_EXCEEDED' })
  })
  it('supports an administrator configured snapshot directory without changing the production data directory', async () => {
    config.dataDir = path.join(directory, 'separate-production-data')
    config.iosXcodeTemplatesDir = path.join(directory, 'ios-templates')
    expect((await service.preflight(input())).configurationValid).toBe(true)
  })
  it('rejects roots that escape the administrator snapshot directory', async () => {
    template.rootRelativePath = '../outside'
    const bad = new IosXcodeCatalogService(config, database, [template])
    expect((await bad.catalog()).templates[0].integrity).toBe('unavailable')
  })
  it('does not permit mutation of the caller registration object after construction', async () => {
    template.version = 'changed'; template.files = []
    expect((await service.preflight(input())).configurationValid).toBe(true)
  })
  it('keeps HTTP actions read-only, no-store, maps failures and exposes no build/install route', async () => {
    const app = Fastify(); registerIosXcodeRoutes(app, service)
    try {
      const catalog = await app.inject('/api/ios/xcode/catalog')
      expect(catalog.statusCode).toBe(200); expect(catalog.headers['cache-control']).toBe('no-store')
      const response = await app.inject({ method: 'POST', url: '/api/ios/xcode/preflight', payload: input() })
      expect(response.json()).toMatchObject({ configurationValid: true, executionEnabled: false })
      const bad = await app.inject({ method: 'POST', url: '/api/ios/xcode/preflight', payload: { ...input(), buildPath: '/tmp' } })
      expect(bad.statusCode).toBe(400)
      const build = await app.inject({ method: 'POST', url: '/api/ios/xcode/build', payload: input() })
      expect(build.statusCode).toBe(404)
      expect(database.listDevices).toHaveBeenCalledTimes(1)
    } finally { await app.close() }
  })
  it('reads real SQLite catalogs and validates configuration without any database writes', async () => {
    const db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false, markInterruptedTasks: false })
    const app = Fastify()
    try {
      const inserted = videos.map(video => db.insertArtifact({ kind: video.kind, originalName: video.originalName, mimeType: video.mimeType, storagePath: video.storagePath, sizeBytes: video.sizeBytes, sha256: video.sha256 }))
      db.db.prepare("INSERT INTO devices (id,name,manufacturer,os_version,api_level,architecture,execution_mode,eligible,serial,platform) VALUES ('iphone','iPhone','Apple','18',0,'arm64','xctest',0,'ISOLATED-UDID','ios')").run()
      const changes = () => db.db.prepare('SELECT total_changes() AS n').get()!.n
      const before = changes()
      registerIosXcodeRoutes(app, new IosXcodeCatalogService(config, db, [template]))
      const listing = await app.inject('/api/ios/xcode/catalog')
      expect(listing.json().videos.map((video: { id: string }) => video.id).sort()).toEqual(inserted.map(video => video.id).sort())
      const response = await app.inject({ method: 'POST', url: '/api/ios/xcode/preflight', payload: { ...input(), videoArtifactIds: inserted.map(video => video.id) } })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({ configurationValid: true, executionEnabled: false })
      expect(changes()).toBe(before)
      expect(db.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n).toBe(0)
    } finally { await app.close(); db.close() }
  })
  it('checks frontend/backend wire contract drift', async () => {
    const frontend = await readFile(new URL('../../../../web/src/features/ios/xcodeTypes.ts', import.meta.url), 'utf8')
    const backend = await readFile(new URL('./xcode-contract.ts', import.meta.url), 'utf8')
    expect(frontend).toBe(backend)
  })
  it('registers the real Demo shared scheme and excludes old builds, backups and user settings', () => {
    expect(videoStabilizerTemplate.scheme).toBe('ImageRefinerDemo')
    expect(videoStabilizerTemplate.files.some(file => file.path.endsWith('ImageRefinerDemo.xcscheme'))).toBe(true)
    expect(videoStabilizerTemplate.files.some(file => /build|xcuserdata|\.zip$|\.bak$|_CodeSignature/.test(file.path))).toBe(false)
    expect(videoStabilizerTemplate.resourcePaths).toHaveLength(5)
    expect(videoStabilizerTemplate.files.some(file => file.path.endsWith('VSDManifestRunner.m'))).toBe(true)
  })
})
