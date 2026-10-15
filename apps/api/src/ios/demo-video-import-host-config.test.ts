import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig, type AppConfig } from '../config.js'
import { DATABASE_MIGRATIONS, runDatabaseMigrations } from '../database/migrations/index.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { demoImportCandidateMigration } from './demo-video-import-preflight.js'
import { loadConfiguredDemoImportHost } from './demo-video-import-host-config.js'
import { buildServer } from '../server.js'

// Isolated database/filesystem only. Tools are inert fixtures; never POST an import.
let root: string, file: string, config: AppConfig, db: DatabaseSync
const application = { udid: 'TEST-DEVICE-001', deviceIdentifier: '11111111-2222-4333-8444-555555555555',
  bundleId: 'com.example.demo', version: '1.0', bundleVersion: '1', executableName: 'Demo' }
let doc: { schemaVersion: number; binding: { deviceId: string; application: typeof application };
  afc: { afcPythonPath: string; afcToolPath: string }; scratchRoot: string; fenceRoot: string }
async function save(value: unknown = doc) {
  const bytes = JSON.stringify(value)
  await writeFile(file, bytes, { mode: 0o600 })
  config.iosDemoVideoImport = { path: file, sha256: createHash('sha256').update(bytes).digest('hex') }
}
function deploy() { runDatabaseMigrations(db, config.databasePath, [...DATABASE_MIGRATIONS, demoImportCandidateMigration]) }
const load = () => loadConfiguredDemoImportHost(config)
const invalid = 'IOS_DEMO_IMPORT_HOST_CONFIG_INVALID'
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'demo-import-host-')))
  config = loadConfig({ HOME: root, CLOUD_TEST_DATA_DIR: root, ADB_PATH: '/usr/bin/true', AAPT_PATH: '/usr/bin/true',
    FFMPEG_PATH: '/usr/bin/true', FFPROBE_PATH: '/usr/bin/true' })
  db = new DatabaseSync(config.databasePath)
  runDatabaseMigrations(db, config.databasePath)
  db.prepare(`INSERT INTO devices (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'Fixture iPhone', 'Apple', '26', 0, 'arm64', 'xctest', 1, ?, 'ios')`).run(application.udid)
  doc = { schemaVersion: 1, binding: { deviceId: 'iphone', application: { ...application } },
    afc: { afcPythonPath: path.join(root, 'python'), afcToolPath: path.join(root, 'helper.py') },
    scratchRoot: path.join(root, 'scratch'), fenceRoot: config.iosXcodeDeviceFenceDir! }
  await mkdir(doc.scratchRoot, { mode: 0o700 }); await mkdir(doc.fenceRoot, { mode: 0o700 })
  await writeFile(doc.afc.afcPythonPath, '# inert executable fixture\n', { mode: 0o700 })
  await writeFile(doc.afc.afcToolPath, '# inert helper fixture\n', { mode: 0o600 })
  file = path.join(root, 'host.json'); await save()
})
afterEach(async () => { db?.close(); await rm(root, { recursive: true, force: true }) })

describe('administrator Demo import host startup configuration (no phone)', () => {
  it('does nothing when absent, even with invalid database paths', async () => {
    config.iosDemoVideoImport = undefined; config.databasePath = '/missing/db'
    expect(await load()).toBeUndefined()
  })
  it('loads an explicitly provisioned binding without changing DB bytes or resolving readiness', async () => {
    deploy(); const bytes = await readFile(config.databasePath)
    const host = await load()
    expect(host).toEqual({ binding: doc.binding, afc: doc.afc, scratchRoot: doc.scratchRoot })
    expect(Object.isFrozen(host?.binding.application)).toBe(true)
    expect(await readFile(config.databasePath)).toEqual(bytes)
  })
  it('preserves a virtualenv Python symlink entry point', async () => {
    deploy(); const entry = path.join(root, 'venv-python')
    await symlink(doc.afc.afcPythonPath, entry); doc.afc.afcPythonPath = entry; await save()
    expect((await load())?.afc.afcPythonPath).toBe(entry)
  })
  it('rejects missing 031 without installing schema or changing the ledger', async () => {
    const ledger = db.prepare('SELECT * FROM schema_migrations').all()
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
    expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined()
  })
  it('rejects unledgered experiment schema', async () => {
    db.exec(iosDemoVideoImportsMigration)
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
  })
  it('rejects retained disk ownership instead of deleting it', async () => {
    deploy(); const lock = path.join(doc.fenceRoot, 'unknown-lock'); await writeFile(lock, 'retained')
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
    expect(await readFile(lock, 'utf8')).toBe('retained')
  })
  it('rejects SQL ownership even when its deadline is expired', async () => {
    deploy()
    db.prepare(`INSERT INTO ios_demo_video_imports (import_id, request_id, device_id, udid_snapshot, target_key, bundle_id,
      artifact_id, original_name, source_path, byte_length, sha256, remote_path, owner_id, fencing_token, phase, deadline_at, created_at, updated_at)
      VALUES ('i', 'r', 'iphone', ?, ?, 'demo', 'clip', 'clip.mp4', '/private/source.mp4', 4, ?,
      'Documents/clip.mp4', 'owner', 1, 'reserved', 'expired', 'now', 'now')`).run(application.udid, 'a'.repeat(64), 'b'.repeat(64))
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
  })
  it('rejects checksum drift', async () => {
    deploy(); db.prepare("UPDATE schema_migrations SET checksum = 'drift' WHERE id = ?").run(demoImportCandidateMigration.id)
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
  })
  it('rejects a missing database without creating one', async () => {
    config.databasePath = path.join(root, 'missing.sqlite')
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
    await expect(access(config.databasePath)).rejects.toThrow()
  })
  it.each(['device', 'serial', 'platform', 'eligible'])('rejects stale %s registration before startup', async field => {
    deploy()
    if (field === 'device') db.prepare("DELETE FROM devices WHERE id = 'iphone'").run()
    if (field === 'serial') db.prepare("UPDATE devices SET serial = 'other' WHERE id = 'iphone'").run()
    if (field === 'platform') db.prepare("UPDATE devices SET platform = 'android' WHERE id = 'iphone'").run()
    if (field === 'eligible') db.prepare("UPDATE devices SET eligible = 0 WHERE id = 'iphone'").run()
    await expect(load()).rejects.toThrow(invalid)
  })
  it.each(['root', 'binding', 'application', 'afc'])('rejects extra %s authority fields', async level => {
    const value: Record<string, unknown> = level === 'root' ? doc : level === 'binding' ? doc.binding : level === 'application' ? doc.binding.application : doc.afc
    value.trusted = true; await save(); await expect(load()).rejects.toThrow(invalid)
  })
  it.each([0, 2])('rejects schema version %s', async version => {
    doc.schemaVersion = version; await save(); await expect(load()).rejects.toThrow(invalid)
  })
  it.each(['hash', 'malformed', 'oversize', 'symlink', 'permissions', 'hardlink'])('rejects %s configuration without leaking private data', async mode => {
    if (mode === 'hash') await writeFile(file, '{}')
    if (mode === 'malformed') { await writeFile(file, '{'); config.iosDemoVideoImport = { ...config.iosDemoVideoImport!, sha256: createHash('sha256').update('{').digest('hex') } }
    if (mode === 'oversize') await writeFile(file, 'x'.repeat(16385))
    if (mode === 'symlink') { const link = path.join(root, 'link.json'); await symlink(file, link); config.iosDemoVideoImport = { ...config.iosDemoVideoImport!, path: link } }
    if (mode === 'permissions') await chmod(file, 0o644)
    if (mode === 'hardlink') { const { link } = await import('node:fs/promises'); await link(file, path.join(root, 'hardlink')) }
    try { await load(); throw new Error('expected rejection') } catch (error) {
      expect((error as Error).message).toBe(invalid)
      expect((error as Error).message).not.toContain(root)
    }
  })
  it.each(['scratch', 'fence', 'python', 'helper'])('rejects unsafe %s permissions', async kind => {
    await chmod(kind === 'scratch' ? doc.scratchRoot : kind === 'fence' ? doc.fenceRoot : kind === 'python' ? doc.afc.afcPythonPath : doc.afc.afcToolPath, 0o777)
    await expect(load()).rejects.toThrow(invalid)
  })
  it('rejects a replaceable tool ancestor even when the tool itself is read-only', async () => {
    const tools = path.join(root, 'unsafe-tools'); await mkdir(tools, { mode: 0o777 }); await chmod(tools, 0o777)
    doc.afc.afcToolPath = path.join(tools, 'helper.py'); await writeFile(doc.afc.afcToolPath, '', { mode: 0o600 })
    await save(); await expect(load()).rejects.toThrow(invalid)
  })
  it('rejects an artifact alias into staging', async () => {
    config.artifactsDir = path.join(root, 'artifact-alias'); await symlink(doc.scratchRoot, config.artifactsDir)
    await expect(load()).rejects.toThrow(invalid)
  })
  it('rejects a non-executable interpreter', async () => {
    await chmod(doc.afc.afcPythonPath, 0o600); await expect(load()).rejects.toThrow(invalid)
  })
  it('rejects a separate fence root', async () => {
    doc.fenceRoot = path.join(root, 'separate'); await save()
    await expect(load()).rejects.toThrow('IOS_DEMO_IMPORT_FENCE_CONFIG_MISMATCH')
  })
  it.each(['fence', 'artifacts', 'tasks', 'config', 'python'])('rejects %s overlapping private workspace', async kind => {
    if (kind === 'fence') doc.scratchRoot = doc.fenceRoot
    if (kind === 'artifacts') config.artifactsDir = path.join(doc.scratchRoot, 'artifacts')
    if (kind === 'tasks') config.tasksDir = path.join(doc.scratchRoot, 'tasks')
    if (kind === 'config') { file = path.join(doc.scratchRoot, 'host.json') }
    if (kind === 'python') { doc.afc.afcPythonPath = path.join(doc.scratchRoot, 'python'); await writeFile(doc.afc.afcPythonPath, '', { mode: 0o700 }) }
    await save(); await expect(load()).rejects.toThrow(invalid)
  })
  it.each(['udid', 'deviceIdentifier', 'bundleId', 'executableName'])('rejects malformed %s', async field => {
    doc.binding.application[field as keyof typeof application] = 'bad / identity'; await save()
    await expect(load()).rejects.toThrow(invalid)
  })
  it('starts the formal server from the configuration and exposes catalog only, not phone readiness', async () => {
    deploy()
    const app = await buildServer({ config, skipPreflight: true })
    try {
      const result = await app.inject('/api/ios/demo-video-imports/catalog')
      expect(result.statusCode).toBe(200)
      expect(result.json()).toMatchObject({ enabled: true, targets: [{ deviceId: 'iphone' }] })
      expect((await app.inject('/api/ios/demo-video-imports')).json()).toEqual([])
      expect((await app.inject('/api/ios/xcode/catalog')).json()).toMatchObject({ executionEnabled: false })
      expect(db.prepare('SELECT count(*) AS n FROM ios_demo_video_imports').get()).toMatchObject({ n: 0 })
    } finally { await app.close() }
  })
  it('rejects bad startup configuration before creating a database', async () => {
    config.databasePath = path.join(root, 'not-created.sqlite')
    await writeFile(file, '{}')
    await expect(buildServer({ config, skipPreflight: true })).rejects.toThrow(invalid)
    await expect(access(config.databasePath)).rejects.toThrow()
  })
})

describe('explicit Demo import environment opt-in', () => {
  it('defaults closed and ignores stale references while disabled', () => {
    expect(loadConfig({}).iosDemoVideoImport).toBeUndefined()
    expect(loadConfig({ IOS_DEMO_IMPORT_ENABLED: 'false', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: 'invalid' }).iosDemoVideoImport).toBeUndefined()
  })
  it('loads only an explicit path and SHA-256 reference', () => {
    expect(loadConfig({ IOS_DEMO_IMPORT_ENABLED: 'true', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: '/private/host.json',
      IOS_DEMO_IMPORT_HOST_CONFIG_SHA256: 'a'.repeat(64) }).iosDemoVideoImport).toEqual({ path: '/private/host.json', sha256: 'a'.repeat(64) })
  })
  it.each([
    { IOS_DEMO_IMPORT_ENABLED: 'yes' },
    { IOS_DEMO_IMPORT_ENABLED: 'true' },
    { IOS_DEMO_IMPORT_ENABLED: 'true', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: 'relative' },
    { IOS_DEMO_IMPORT_ENABLED: 'true', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: '/private/a/../host.json', IOS_DEMO_IMPORT_HOST_CONFIG_SHA256: 'a'.repeat(64) },
    { IOS_DEMO_IMPORT_ENABLED: 'true', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: '/private/host.json', IOS_DEMO_IMPORT_HOST_CONFIG_SHA256: 'A'.repeat(64) },
    { IOS_DEMO_IMPORT_ENABLED: 'true', IOS_DEMO_IMPORT_HOST_CONFIG_PATH: '/private/host\n.json', IOS_DEMO_IMPORT_HOST_CONFIG_SHA256: 'a'.repeat(64) },
  ])('rejects invalid explicit environment %o', env => { expect(() => loadConfig(env)).toThrow() })
})
