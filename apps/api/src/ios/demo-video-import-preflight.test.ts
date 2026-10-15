import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, runDatabaseMigrations } from '../database/migrations/index.js'
import { iosExecutionAdmissionsMigration } from '../database/migrations/030-ios-execution-admissions.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { checkDemoImportDeployment, demoImportCandidateMigration } from './demo-video-import-preflight.js'

let root: string, file: string, fence: string, db: DatabaseSync
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'demo-import-preflight-')))
  file = path.join(root, 'isolated.sqlite'); fence = path.join(root, 'fences')
  await mkdir(fence, { mode: 0o700 })
  db = new DatabaseSync(file)
  runDatabaseMigrations(db, file)
})
afterEach(async () => { db?.close(); await rm(root, { recursive: true, force: true }) })
const check = () => checkDemoImportDeployment({ databasePath: file, fenceRoot: fence })
const deploy = () => runDatabaseMigrations(db, file, [...DATABASE_MIGRATIONS, demoImportCandidateMigration])
const serial = '00008150-000404A80E62401C'
const key = createHash('sha256').update(serial.toUpperCase()).digest('hex')
function activeImport() {
  db.prepare(`INSERT INTO ios_demo_video_imports (import_id, request_id, device_id, udid_snapshot, target_key, bundle_id,
    artifact_id, original_name, source_path, byte_length, sha256, remote_path, owner_id, fencing_token, phase, deadline_at, created_at, updated_at)
    VALUES ('import', 'request', 'iphone', ?, ?, 'demo', 'clip', 'clip.mp4', '/private/source.mp4', 4, ?,
      'Documents/clip.mp4', 'owner', 1, 'reserved', 'expired', 'now', 'now')`).run(serial, key, 'a'.repeat(64))
}

describe('read-only file-import deployment snapshot (isolated SQLite; no phone)', () => {
  it('allows 031 candidate review without requiring or deploying 030; never promises runtime readiness', async () => {
    expect(await check()).toMatchObject({ status: 'candidate_schema_ready', blockers: [],
      pendingMigrationIds: ['031-ios-demo-video-imports'], runtimeReady: false, deviceObserved: false })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined()
  })
  it('preserves target DB bytes, ledger, filesystem and missing candidate schema', async () => {
    const bytes = await readFile(file), ledger = db.prepare('SELECT * FROM schema_migrations').all(), files = await readdir(root)
    await check()
    expect(await readFile(file)).toEqual(bytes)
    expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger)
    expect(await readdir(root)).toEqual(files)
    expect(await readdir(fence)).toEqual([])
  })
  it('recognizes explicitly ledgered matching 031 without running migrations', async () => {
    deploy()
    expect(await check()).toMatchObject({ status: 'schema_present', blockers: [], pendingMigrationIds: [], runtimeReady: false })
  })
  it('rejects unledgered experiment schema instead of adopting it', async () => {
    db.exec(iosDemoVideoImportsMigration)
    expect((await check()).blockers).toContain('IMPORT_UNLEDGERED_SCHEMA')
  })
  it('rejects an unledgered optional 030 experiment', async () => {
    db.exec(iosExecutionAdmissionsMigration)
    expect((await check()).blockers).toContain('ADMISSION_UNLEDGERED_SCHEMA')
  })
  it('accepts matching optional 030 and does not require it for file import', async () => {
    runDatabaseMigrations(db, file, [...DATABASE_MIGRATIONS, { id: '030-ios-execution-admissions', definition: iosExecutionAdmissionsMigration, up: connection => connection.exec(iosExecutionAdmissionsMigration) }])
    expect((await check()).status).toBe('candidate_schema_ready')
  })
  it.each(['020-ios-xcode-project', '031-ios-demo-video-imports'])('rejects checksum drift in %s', async id => {
    deploy(); db.prepare('UPDATE schema_migrations SET checksum = ? WHERE id = ?').run('old', id)
    expect((await check()).blockers).toContain('MIGRATION_CHECKSUM_MISMATCH')
  })
  it('rejects unknown applied migrations', async () => {
    db.prepare("INSERT INTO schema_migrations VALUES ('unknown', 'digest', 'now')").run()
    expect((await check()).blockers).toContain('UNKNOWN_APPLIED_MIGRATION')
  })
  it('rejects missing historical ledger entries', async () => {
    db.prepare("DELETE FROM schema_migrations WHERE id = '025-ios-task-device-checks'").run()
    expect((await check()).blockers).toContain('HISTORICAL_MIGRATIONS_PENDING')
  })
  it('rejects missing ledger without creating one', async () => {
    db.exec('DROP TABLE schema_migrations')
    expect((await check()).blockers).toContain('MIGRATION_LEDGER_MISSING')
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'schema_migrations'").get()).toBeUndefined()
  })
  it.each(['ios_demo_video_import_recovery_proofs', 'ios_demo_import_identity_immutable', 'ios_demo_video_imports_active_target'])('rejects dropped candidate object %s despite matching checksum', async name => {
    deploy()
    const type = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(name)!.type
    db.exec(`DROP ${String(type)} ${name}`)
    expect((await check()).blockers).toContain('IMPORT_SCHEMA_MISMATCH')
  })
  it('rejects altered candidate trigger text despite the ledger', async () => {
    deploy(); db.exec("DROP TRIGGER ios_demo_import_identity_immutable; CREATE TRIGGER ios_demo_import_identity_immutable BEFORE DELETE ON ios_demo_video_imports BEGIN SELECT 1; END")
    expect((await check()).blockers).toContain('IMPORT_SCHEMA_MISMATCH')
  })
  it('rejects changed whitespace inside SQL guard literals', async () => {
    deploy()
    const original = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ios_demo_import_identity_immutable'").get()!.sql)
    db.exec('DROP TRIGGER ios_demo_import_identity_immutable')
    db.exec(original.replace('import identity is immutable', 'import  identity is immutable'))
    expect((await check()).blockers).toContain('IMPORT_SCHEMA_MISMATCH')
  })
  it('rejects missing prerequisite columns', async () => {
    db.exec('DROP TABLE ios_device_probe_reservations; CREATE TABLE ios_device_probe_reservations (target_key TEXT PRIMARY KEY)')
    expect((await check()).blockers).toContain('PREREQUISITE_SCHEMA_MISMATCH')
  })
  it('counts expired SQL occupancy; does not release it', async () => {
    deploy(); activeImport()
    const result = await check()
    expect(result.occupancy.imports).toBe(1); expect(result.blockers).toContain('ACTIVE_DATABASE_OCCUPANCY')
    expect(db.prepare('SELECT phase FROM ios_demo_video_imports').get()?.phase).toBe('reserved')
  })
  it('counts probe reservations even with expired deadlines', async () => {
    db.prepare(`INSERT INTO ios_task_device_checks
      (id, request_id, task_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256, status, created_at, deadline_at)
      VALUES ('check', 'probe-request', 'task', 'iphone', ?, 'owner', 1, ?, ?, 'checking', 'now', 'expired')`).run(key, 'a'.repeat(64), 'b'.repeat(64))
    db.prepare(`INSERT INTO ios_device_probe_reservations (target_key, check_id, owner_id, fencing_token, deadline_at)
      VALUES (?, 'check', 'owner', 1, 'expired')`).run(key)
    expect((await check()).occupancy.probes).toBe(1)
    expect((await check()).blockers).toContain('ACTIVE_DATABASE_OCCUPANCY')
  })
  it('counts unreleased execution leases without timeout unlock', async () => {
    db.prepare(`INSERT INTO ios_task_execution_leases
      (lease_id, request_id, task_id, run_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256,
        phase, lease_deadline_at, created_at, updated_at, bundle_id)
      VALUES ('execution', 'request', 'task', 'run', 'iphone', ?, 'host', 1, ?, ?, 'reserved', 'expired', 'now', 'now', 'demo')`).run(key, 'a'.repeat(64), 'b'.repeat(64))
    expect((await check()).occupancy.executionLeases).toBe(1)
  })
  it('reads committed WAL state without writing target schema or records', async () => {
    db.exec('PRAGMA journal_mode = WAL'); deploy(); activeImport()
    const ledger = db.prepare('SELECT * FROM schema_migrations').all()
    expect((await check()).occupancy.imports).toBe(1)
    expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger)
    expect(db.prepare('SELECT phase FROM ios_demo_video_imports').get()?.phase).toBe('reserved')
  })
  it('counts queued legacy iOS runs independently of SDK leases', async () => {
    db.prepare(`INSERT INTO devices
      (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
      VALUES ('iphone', 'iPhone', 'Apple', '26', 0, 'arm64', 'xctest', 1, ?, 'ios')`).run(serial)
    db.prepare(`INSERT INTO artifacts (id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
      VALUES ('video', 'video', 'clip.mp4', 'video/mp4', '/private/clip.mp4', 4, ?, 'now')`).run('a'.repeat(64))
    db.prepare(`INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
      VALUES ('legacy', 'legacy IPA', 'video', 'video', 'queued', 'now', 'now', 'ios')`).run()
    db.prepare("INSERT INTO device_runs (id, task_id, device_id, status) VALUES ('run', 'legacy', 'iphone', 'queued')").run()
    const result = await check()
    expect(result.occupancy.legacyIosRuns).toBe(1); expect(result.blockers).toContain('ACTIVE_DATABASE_OCCUPANCY')
  })
  it.each(['device-partial.lock', 'unknown-entry'])('blocks disk entry %s and leaves it intact', async name => {
    await writeFile(path.join(fence, name), 'preserve me')
    expect((await check()).blockers).toContain('DISK_FENCE_OR_UNREVIEWED_ENTRY_PRESENT')
    expect(await readFile(path.join(fence, name), 'utf8')).toBe('preserve me')
  })
  it('does not create missing target files or roots', async () => {
    const missing = path.join(root, 'missing.sqlite'), missingRoot = path.join(root, 'missing-fence')
    const result = await checkDemoImportDeployment({ databasePath: missing, fenceRoot: missingRoot })
    expect(result.blockers).toEqual(['DATABASE_NOT_ACCESSIBLE', 'FENCE_ROOT_NOT_ACCESSIBLE'])
    expect(await readdir(root)).not.toContain('missing.sqlite')
    expect(await readdir(root)).not.toContain('missing-fence')
  })
  it('rejects unsafe public fence root', async () => {
    const unsafe = path.join(root, 'public'); await mkdir(unsafe, { mode: 0o755 })
    expect((await checkDemoImportDeployment({ databasePath: file, fenceRoot: unsafe })).blockers).toContain('FENCE_ROOT_UNSAFE')
  })
  it.each(['database', 'fence'])('rejects symlink %s inputs', async kind => {
    const alias = path.join(root, 'alias'); await symlink(kind === 'database' ? file : fence, alias)
    expect((await checkDemoImportDeployment({ databasePath: kind === 'database' ? alias : file,
      fenceRoot: kind === 'fence' ? alias : fence })).status).toBe('blocked')
  })
  it('redacts paths, UDID, owner and SQL errors from its report', async () => {
    deploy(); activeImport()
    const report = JSON.stringify(await check())
    for (const sensitive of [serial, file, fence, '/private/source.mp4', 'owner']) expect(report).not.toContain(sensitive)
  })
})
