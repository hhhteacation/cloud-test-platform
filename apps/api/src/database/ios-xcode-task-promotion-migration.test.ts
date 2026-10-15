import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(item => item.id === '023-ios-xcode-task-promotion')!
const historical = DATABASE_MIGRATIONS.filter(item => item.id < migration.id)
const fixtures: { directory: string; db: DatabaseSync }[] = []
afterEach(() => { for (const { db, directory } of fixtures.splice(0)) { db.close(); rmSync(directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-promotion-migration-')), file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ directory, db }); db.exec('PRAGMA foreign_keys = ON'); runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts(id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'apk', 'app.apk', 'application/octet-stream', '/isolated/app.apk', 1, 'app', '2026-10-12'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'clip', '2026-10-12');
    INSERT INTO tasks(id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
    VALUES ('legacy', 'History', 'app', 'clip', 'passed', '2026-10-12', '2026-10-12', 'android');
    INSERT INTO ios_xcode_preparations(id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
    VALUES ('prep', 'request', 'request-sha', 'spec-sha', '{}', '[]', 'awaiting_execution_gates', '2026-10-12', '2026-10-12');
    INSERT INTO ios_xcode_builds(id, preparation_id, request_id, specification_sha256, status, created_at, updated_at)
    VALUES ('build', 'prep', 'build-request', 'spec-sha', 'accepted', '2026-10-12', '2026-10-12');`)
  return { db, file }
}
const tables = ['artifacts', 'tasks', 'ios_xcode_preparations', 'ios_xcode_builds', 'schema_migrations']
const snapshot = (db: DatabaseSync) => Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]))
describe('023 additive accepted .app promotion migration', () => {
  it('retains the checksum already applied to the configured platform database', () => {
    expect(migrationChecksum(migration)).toBe('4557b536924fa8b19a85e884fd1406bce6a952e3928e17afdf68f1d86c538cf5')
  })
  it('preserves IPA/Android task and accepted-build history, backups are restorable and migration is idempotent', () => {
    const { db, file } = fixture(), before = snapshot(db)
    const upgraded = runDatabaseMigrations(db, file, [...historical, migration])
    expect(upgraded.appliedMigrationIds).toEqual([migration.id]); expect(upgraded.backupPath).toBeTruthy()
    const backup = new DatabaseSync(upgraded.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before) } finally { backup.close() }
    for (const table of tables.filter(table => table !== 'schema_migrations')) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(before[table])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([])
  })
  it('rolls back all promotion tables and triggers after an injected failure without losing history', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) { migration.up(connection); throw new Error('injected promotion failure') } }])).toThrow(/迁移前备份.*injected promotion failure/)
    expect(snapshot(db)).toEqual(before)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ios_xcode_product%' OR name LIKE 'ios_xcode_task_%' OR name LIKE 'ios_xcode_promotion_%'").all()).toEqual([])
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([migration.id])
  })
  it('with additive 024 guards, rejects queued creation and legacy IPA reclassification', () => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file)
    const insert = db.prepare(`INSERT INTO tasks(id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform, execution_mode)
      VALUES ('engineering', 'Held', 'app', 'clip', ?, '2026-10-12', '2026-10-12', 'ios', 'xcode_project')`)
    expect(() => insert.run('queued')).toThrow('await execution gates'); insert.run('awaiting_gates')
    db.prepare("INSERT INTO ios_xcode_products VALUES ('build', 'app', 'product-sha', '2026-10-12')").run()
    db.prepare("INSERT INTO ios_xcode_task_promotions VALUES ('prep', 'build', 'promote-request', 'spec-sha', 'product-sha', 'engineering', '2026-10-12')").run()
    expect(() => db.prepare("UPDATE tasks SET execution_mode = 'ipa' WHERE id = 'engineering'").run()).toThrow('immutable')
    expect(() => db.prepare("UPDATE tasks SET status = 'running' WHERE id = 'engineering'").run()).toThrow('gates are not connected')
    db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = 'engineering'").run()
    db.prepare("DELETE FROM tasks WHERE id = 'engineering'").run()
    expect(db.prepare('SELECT task_id FROM ios_xcode_task_promotions').get()).toMatchObject({ task_id: 'engineering' })
    expect(() => db.prepare('DELETE FROM ios_xcode_task_promotions').run()).toThrow('tombstone')
    expect(() => db.prepare("DELETE FROM artifacts WHERE id = 'app'").run()).toThrow('FOREIGN KEY')
  })
})
