import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(m => m.id === '028-ios-xcode-result-receipts')!
const historical = DATABASE_MIGRATIONS.filter(m => m.id < migration.id)
const fixtures: { db: DatabaseSync; directory: string }[] = []
afterEach(() => { for (const f of fixtures.splice(0)) { f.db.close(); rmSync(f.directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-receipts-migration-'))
  const file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ db, directory })
  db.exec('PRAGMA foreign_keys = ON')
  runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts(id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'ios_app', 'Demo.app', 'application/x-ios-app-directory', '/isolated/Demo.app', 1, 'app', '2026-10-13'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'clip', '2026-10-13');
    INSERT INTO tasks(id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform, execution_mode)
    VALUES ('held', 'Engineering', 'app', 'clip', 'awaiting_gates', '2026-10-13', '2026-10-13', 'ios', 'xcode_project'),
           ('android', 'History', 'app', 'clip', 'passed', '2026-10-13', '2026-10-13', 'android', 'ipa');`)
  return { db, file }
}
function snapshot(db: DatabaseSync) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables.map(r => [String(r.name), db.prepare(`SELECT * FROM "${r.name}"`).all()]))
}

describe('028 additive iOS result receipts migration', () => {
  it('preserves historical rows/checksums, backs up, remains closed and is idempotent', () => {
    const { db, file } = fixture(), before = snapshot(db)
    const result = runDatabaseMigrations(db, file, [...historical, migration])
    expect(result.appliedMigrationIds).toEqual([migration.id])
    expect(result.backupPath).toBeTruthy()
    for (const [table, rows] of Object.entries(before)) {
      const actual = table === 'schema_migrations' ? db.prepare('SELECT * FROM schema_migrations WHERE id <> ?').all(migration.id)
        : db.prepare(`SELECT * FROM "${table}"`).all()
      expect(actual).toEqual(rows)
    }
    expect(db.prepare('SELECT checksum FROM schema_migrations WHERE id = ?').get(migration.id)).toMatchObject({ checksum: migrationChecksum(migration) })
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before) } finally { backup.close() }
    expect(() => db.exec("UPDATE tasks SET status = 'queued' WHERE id = 'held'")).toThrow('gates are not connected')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([])
  })

  it('rolls back all added tables/triggers on migration failure, preserving the activation gate', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) {
      migration.up(connection); throw new Error('injected 028 failure')
    } }])).toThrow(/迁移前备份.*injected 028 failure/)
    expect(snapshot(db)).toEqual(before)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ios_xcode_result_%'").all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_xcode_task_activation_closed'").get()).toBeTruthy()
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([migration.id])
  })
})
