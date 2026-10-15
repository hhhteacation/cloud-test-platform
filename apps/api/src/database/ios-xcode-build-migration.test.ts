import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(item => item.id === '022-ios-xcode-builds')!
const historical = DATABASE_MIGRATIONS.filter(item => item.id < migration.id)
const fixtures: { directory: string; db: DatabaseSync }[] = []
afterEach(() => { for (const { db, directory } of fixtures.splice(0)) { db.close(); rmSync(directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-build-migration-'))
  const file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ directory, db }); db.exec('PRAGMA foreign_keys = ON')
  runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts (id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'apk', 'app.apk', 'application/octet-stream', '/isolated/app.apk', 1, 'app', '2026-10-12'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'clip', '2026-10-12');
    INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
    VALUES ('legacy', 'History', 'app', 'clip', 'passed', '2026-10-12', '2026-10-12', 'android');
    INSERT INTO ios_xcode_preparations (id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
    VALUES ('prep', 'request', 'request-sha', 'spec-sha', '{}', '[]', 'awaiting_execution_gates', '2026-10-12', '2026-10-12');
    INSERT INTO ios_xcode_preparation_events (preparation_id, event_type, created_at)
    VALUES ('prep', 'configuration_accepted', '2026-10-12');`)
  return { db, file }
}
const tables = ['artifacts', 'tasks', 'ios_xcode_preparations', 'ios_xcode_preparation_events', 'schema_migrations']
const snapshot = (db: DatabaseSync) => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
describe('022 additive durable iOS build migration', () => {
  it('preserves 021 preparation history and legacy tasks, with a restorable backup and repeatable upgrade', () => {
    const { db, file } = fixture(), before = snapshot(db)
    const result = runDatabaseMigrations(db, file, [...historical, migration])
    expect(result.appliedMigrationIds).toEqual([migration.id]); expect(result.backupPath).toBeTruthy()
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before); expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_xcode_builds'").get()).toBeUndefined() }
    finally { backup.close() }
    for (const table of tables.filter(table => table !== 'schema_migrations')) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(before[table])
    expect(db.prepare("SELECT * FROM schema_migrations WHERE id <> '022-ios-xcode-builds'").all()).toEqual(before.schema_migrations)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([])
  })
  it('rolls back tables, triggers, indexes and ledger on failure without losing preparation rows', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) { migration.up(connection); throw new Error('injected 022 failure') } }])).toThrow(/迁移前备份.*injected 022 failure/)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ios_xcode_build%'").all()).toEqual([])
    expect(snapshot(db)).toEqual(before)
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([migration.id])
  })
  it('enforces a single global active build and refuses changed definitions without rewriting the ledger', () => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file, [...historical, migration])
    const insert = db.prepare("INSERT INTO ios_xcode_builds(id, preparation_id, request_id, specification_sha256, status, created_at, updated_at) VALUES (?, 'prep', ?, 'spec-sha', ?, '2026-10-12', '2026-10-12')")
    insert.run('one', 'request-one', 'running')
    expect(() => insert.run('two', 'request-two', 'queued')).toThrow('UNIQUE')
    db.exec("UPDATE ios_xcode_builds SET status = 'cancel_requested' WHERE id = 'one'")
    expect(() => insert.run('two', 'request-two', 'queued')).toThrow('UNIQUE')
    db.exec("UPDATE ios_xcode_builds SET status = 'cancelled' WHERE id = 'one'")
    insert.run('two', 'request-two', 'queued')
    const ledger = db.prepare('SELECT * FROM schema_migrations').all()
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, definition: 'changed' }])).toThrow('checksum')
    expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger)
  })
})
