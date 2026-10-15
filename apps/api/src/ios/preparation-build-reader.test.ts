import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, runDatabaseMigrations } from '../database/migrations/index.js'
import { IosXcodePreparationStore } from '../database/stores/ios-xcode-preparation-store.js'
import type { IosXcodePreflight } from './xcode-contract.js'
import { openReadOnlyPreparationDatabase } from './preparation-build-reader.js'

const dirs: string[] = []
async function fixture(migrations = DATABASE_MIGRATIONS) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-readonly-build-'))); dirs.push(root)
  const filename = path.join(root, 'platform.sqlite')
  const db = new DatabaseSync(filename)
  runDatabaseMigrations(db, filename, migrations)
  return { root, filename, db }
}
const checked: IosXcodePreflight = {
  configurationValid: true, executionEnabled: false, checkedAt: '2026-10-12T00:00:00.000Z', specificationSha256: 'a'.repeat(64), blockers: [],
  specification: { schemaVersion: 1, preparationMode: 'xcode_project', template: { id: 'test', version: 'v1', snapshotSha256: 'b'.repeat(64) },
    build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo' }, sdk: { name: 'SDK.framework', version: '1', sha256: 'c'.repeat(64) },
    resources: { count: 1, sha256: 'd'.repeat(64) }, protocolId: 'demo-v1', deviceId: 'iphone', videos: [{ artifactId: 'clip', sha256: 'e'.repeat(64), sizeBytes: 1 }] },
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

describe('preparation build read-only database adapter', () => {
  it('reads persisted preparations without writes, device seeds, recovery or migrations', async () => {
    const f = await fixture()
    let preparationId: string
    try {
      preparationId = new IosXcodePreparationStore(f.db).create(randomUUID(), 'request', checked).id
      f.db.exec(`INSERT INTO artifacts (id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
        VALUES ('app', 'apk', 'app.apk', 'application/octet-stream', '/isolated/app.apk', 1, 'app', '2026-10-12T00:00:00Z'),
               ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'video', '2026-10-12T00:00:00Z');
        INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
        VALUES ('running-task', 'Running', 'app', 'clip', 'running', '2026-10-12T00:00:00Z', '2026-10-12T00:00:00Z', 'android');`)
    } finally { f.db.close() }
    const before = await readFile(f.filename)
    const reader = await openReadOnlyPreparationDatabase(f.filename)
    try {
      expect(reader.preparations.get(preparationId)).toMatchObject({ status: 'awaiting_execution_gates', specification: checked.specification })
      expect(reader.catalogDatabase.listDevices()).toEqual([])
      expect(reader.catalogDatabase.getArtifact('clip')?.kind).toBe('video')
      expect(() => reader.preparations.cancel(preparationId)).toThrow(/readonly|read-only/i)
      expect(() => reader.preparations.create(randomUUID(), 'other-request', checked)).toThrow(/readonly|read-only/i)
      expect(reader.preparations.get(preparationId)?.events).toHaveLength(1)
    } finally { reader.close() }
    expect(await readFile(f.filename)).toEqual(before)
    const verification = new DatabaseSync(f.filename, { readOnly: true })
    try {
      expect(verification.prepare('SELECT status FROM tasks WHERE id = ?').get('running-task')!.status).toBe('running')
      expect(verification.prepare('SELECT count(*) AS n FROM schema_migrations').get()!.n).toBe(DATABASE_MIGRATIONS.length)
    } finally { verification.close() }
  })
  it.each(['missing-021', 'changed-checksum', 'future-migration', 'missing-ledger'] as const)('rejects %s without repairing the database', async kind => {
    const f = await fixture(kind === 'missing-021' ? DATABASE_MIGRATIONS.slice(0, -1) : DATABASE_MIGRATIONS)
    try {
      if (kind === 'changed-checksum') f.db.prepare("UPDATE schema_migrations SET checksum = 'changed' WHERE id = ?").run(DATABASE_MIGRATIONS[0]!.id)
      if (kind === 'future-migration') f.db.exec("INSERT INTO schema_migrations (id, checksum, applied_at) VALUES ('999-future', 'unknown', '2026-10-12')")
      if (kind === 'missing-ledger') f.db.exec('DROP TABLE schema_migrations')
    } finally { f.db.close() }
    const before = await readFile(f.filename)
    await expect(openReadOnlyPreparationDatabase(f.filename)).rejects.toThrow()
    expect(await readFile(f.filename)).toEqual(before)
  })
  it('does not create a missing database or accept relative paths', async () => {
    const f = await fixture(); f.db.close()
    const missing = path.join(f.root, 'missing.sqlite')
    await expect(openReadOnlyPreparationDatabase(missing)).rejects.toThrow()
    await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(openReadOnlyPreparationDatabase('platform.sqlite')).rejects.toThrow(/absolute/)
  })
  it.each(['symlink', 'hardlink'] as const)('rejects a %s database path', async kind => {
    const f = await fixture(); f.db.close()
    const other = path.join(f.root, 'alias.sqlite')
    await (kind === 'symlink' ? symlink(f.filename, other) : link(f.filename, other))
    await expect(openReadOnlyPreparationDatabase(other)).rejects.toThrow(/Unsafe/)
  })
})

describe('signed build administrator CLI safety', () => {
  it('returns not_configured without opening even an invalid database when approval is absent', async () => {
    const env = { ...process.env, IOS_SIGNED_BUILD_DATABASE_PATH: '/must-not-open/or-create.sqlite', IOS_SIGNED_BUILD_APPROVAL_RELATIVE_PATH: '', IOS_SIGNED_BUILD_APPROVAL_SHA256: '' }
    const output = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/build-ios-signed-preparation.mjs', `ios-preparation-${randomUUID()}`], { cwd: process.cwd(), env, timeout: 15_000 }).then(() => { throw new Error('CLI must exit 2') }, (error: { code: number; stdout: string; stderr: string }) => error)
    expect(output.code).toBe(2)
    expect(JSON.parse(output.stdout)).toMatchObject({ status: 'not_configured', executionEnabled: false, installAuthorized: false, keychainAccessed: false })
    expect(output.stderr).not.toContain('input/database check failed')
  })
  it('rejects malformed record IDs before any configuration or database access', async () => {
    const output = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/build-ios-signed-preparation.mjs', '../untrusted'], { cwd: process.cwd(), timeout: 15_000 }).then(() => { throw new Error('CLI must exit 2') }, (error: { code: number; stdout: string; stderr: string }) => error)
    expect(output.code).toBe(2); expect(output.stderr).toContain('Usage:'); expect(output.stdout).toBe('')
  })
})
