import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(item => item.id === '024-ios-xcode-execution-guards')!
const historical = DATABASE_MIGRATIONS.filter(item => item.id < migration.id)
const fixtures: { db: DatabaseSync; directory: string }[] = []
afterEach(() => { for (const { db, directory } of fixtures.splice(0)) { db.close(); rmSync(directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-guards-migration-')), file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ db, directory }); db.exec('PRAGMA foreign_keys = ON'); runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts(id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'ios_app', 'Demo.app', 'application/x-ios-app-directory', '/isolated/Demo.app', 1, 'app', '2026-10-12'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'clip', '2026-10-12');
    INSERT INTO tasks(id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform, execution_mode)
    VALUES ('held', 'Engineering', 'app', 'clip', 'awaiting_gates', '2026-10-12', '2026-10-12', 'ios', 'xcode_project'),
           ('android', 'History', 'app', 'clip', 'passed', '2026-10-12', '2026-10-12', 'android', 'ipa');
    INSERT INTO ios_xcode_preparations(id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
    VALUES ('prep', 'request', 'request-sha', 'spec-sha', '{}', '[]', 'awaiting_execution_gates', '2026-10-12', '2026-10-12');
    INSERT INTO ios_xcode_builds(id, preparation_id, request_id, specification_sha256, status, created_at, updated_at)
    VALUES ('build', 'prep', 'build-request', 'spec-sha', 'accepted', '2026-10-12', '2026-10-12');
    INSERT INTO ios_xcode_products VALUES ('build', 'app', 'product-sha', '2026-10-12');
    INSERT INTO ios_xcode_task_promotions VALUES ('prep', 'build', 'promote-request', 'spec-sha', 'product-sha', 'held', '2026-10-12');`)
  return { db, file }
}
const tables = ['artifacts', 'tasks', 'ios_xcode_preparations', 'ios_xcode_builds', 'ios_xcode_products', 'ios_xcode_task_promotions', 'schema_migrations']
const snapshot = (db: DatabaseSync) => Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()]))
const guards = ['ios_xcode_task_activation_closed', 'ios_xcode_task_initial_gate', 'ios_xcode_product_artifact_immutable', 'ios_xcode_task_snapshot_immutable']

describe('024 additive execution guards for already applied 023', () => {
  it('preserves every historical row and applied checksum, supports restoring backup and replay', () => {
    const { db, file } = fixture(), before = snapshot(db)
    const result = runDatabaseMigrations(db, file, [...historical, migration])
    expect(result.appliedMigrationIds).toEqual([migration.id]); expect(result.backupPath).toBeTruthy()
    for (const name of tables.filter(name => name !== 'schema_migrations')) expect(db.prepare(`SELECT * FROM ${name}`).all()).toEqual(before[name])
    expect(db.prepare('SELECT * FROM schema_migrations WHERE id <> ?').all(migration.id)).toEqual(before.schema_migrations)
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before) } finally { backup.close() }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([])
  })
  it('rolls back every added trigger on failure without losing 023 products or promotion identities', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) { migration.up(connection); throw new Error('injected 024 failure') } }])).toThrow(/迁移前备份.*injected 024 failure/)
    expect(snapshot(db)).toEqual(before)
    for (const name of guards) expect(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(name)).toBeUndefined()
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([migration.id])
  })
  it.each(['queued', 'running'])('prevents an existing held task entering %s but still permits cancellation', status => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file, [...historical, migration])
    expect(() => db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, 'held')).toThrow('gates are not connected')
    db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = 'held'").run()
    expect(db.prepare("SELECT status FROM tasks WHERE id = 'held'").get()).toMatchObject({ status: 'cancelled' })
  })
  it('protects accepted product registration and task inputs without affecting unrelated historical tasks', () => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file, [...historical, migration])
    expect(() => db.prepare("UPDATE artifacts SET sha256 = 'changed' WHERE id = 'app'").run()).toThrow('immutable')
    expect(() => db.prepare("UPDATE tasks SET platform = 'android' WHERE id = 'held'").run()).toThrow('immutable')
    expect(() => db.prepare("UPDATE tasks SET execution_mode = 'ipa' WHERE id = 'held'").run()).toThrow('immutable')
    db.prepare("UPDATE tasks SET name = 'renamed history' WHERE id = 'android'").run()
    expect(db.prepare("SELECT name FROM tasks WHERE id = 'android'").get()).toMatchObject({ name: 'renamed history' })
  })
})
