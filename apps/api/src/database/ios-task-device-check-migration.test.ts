import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(item => item.id === '025-ios-task-device-checks')!
const historical = DATABASE_MIGRATIONS.filter(item => item.id < migration.id)
// This regression suite exercises 025 alone, not every future migration.
const through025 = [...historical, migration]
const fixtures: { db: DatabaseSync; directory: string }[] = []
afterEach(() => { for (const { db, directory } of fixtures.splice(0)) { db.close(); rmSync(directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-check-migration-')), file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ db, directory }); db.exec('PRAGMA foreign_keys=ON'); runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts(id,kind,original_name,mime_type,storage_path,size_bytes,sha256,created_at)
    VALUES ('app','ios_app','Demo.app','application/x-ios-app-directory','/isolated/Demo.app',1,'app','2026-10-13');
    INSERT INTO tasks(id,name,apk_artifact_id,video_artifact_id,status,created_at,updated_at,platform,execution_mode)
    VALUES ('held','Engineering','app','app','awaiting_gates','2026-10-13','2026-10-13','ios','xcode_project');`)
  return { db, file }
}
const snapshot = (db: DatabaseSync) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(row => [row.name, db.prepare(`SELECT * FROM "${String(row.name).replaceAll('"', '""')}"`).all()]))

describe('025 additive device-check history and fail-closed probe reservations', () => {
  it('preserves all historical rows/checksums, backups can restore and replay is idempotent', () => {
    const { db, file } = fixture(), before = snapshot(db), result = runDatabaseMigrations(db, file, through025)
    expect(result.appliedMigrationIds).toEqual([migration.id]); expect(result.backupPath).toBeTruthy()
    for (const [name, rows] of Object.entries(before)) if (name !== 'schema_migrations') expect(db.prepare(`SELECT * FROM "${name}"`).all()).toEqual(rows)
    expect(db.prepare('SELECT * FROM schema_migrations WHERE id <> ? ORDER BY id').all(migration.id)).toEqual(before.schema_migrations)
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before) } finally { backup.close() }
    expect(runDatabaseMigrations(db, file, through025).appliedMigrationIds).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(migrationChecksum(historical.find(item => item.id.startsWith('023-'))!)).toBe('4557b536924fa8b19a85e884fd1406bce6a952e3928e17afdf68f1d86c538cf5')
    expect(migrationChecksum(historical.find(item => item.id.startsWith('024-'))!)).toBe('7dc302596ffe04eae7d9b5358430c87975ee27ff5d569a154282bef2a7c2fefd')
  })
  it('rolls back tables, indexes, triggers and version on failure without changing history', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) { migration.up(connection); throw new Error('injected 025 failure') } }])).toThrow(/迁移前备份.*injected 025 failure/)
    expect(snapshot(db)).toEqual(before)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ios_task_device_check%' OR name LIKE 'ios_device_probe%'").all()).toEqual([])
    expect(runDatabaseMigrations(db, file, through025).appliedMigrationIds).toEqual([migration.id])
  })
  it.each(['queued', 'running'])('does not relax task activation guard for %s', status => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file, through025)
    expect(() => db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, 'held')).toThrow('gates are not connected')
    db.prepare("UPDATE tasks SET status='cancelled' WHERE id='held'").run()
  })
  it('retains append-only audit and immutable probe identity, refuses terminal rewrites', () => {
    const { db, file } = fixture(); runDatabaseMigrations(db, file, through025)
    db.exec(`INSERT INTO ios_task_device_checks(id,request_id,task_id,device_id,target_key,owner_id,fencing_token,specification_sha256,product_sha256,status,created_at,deadline_at)
      VALUES ('check','request','held','iphone','key','owner',1,'spec','product','checking','now','later')`)
    expect(() => db.exec("UPDATE ios_task_device_checks SET target_key='other'")).toThrow('immutable')
    expect(() => db.exec('DELETE FROM ios_task_device_checks')).toThrow('audit is retained')
    db.exec("UPDATE ios_task_device_checks SET status='blocked',finished_at='finished'")
    expect(() => db.exec("UPDATE ios_task_device_checks SET status='observed'")).toThrow('terminal')
  })
})
