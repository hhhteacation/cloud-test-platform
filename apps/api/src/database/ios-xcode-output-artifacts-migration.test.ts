import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const migration = DATABASE_MIGRATIONS.find(m => m.id === '029-ios-xcode-output-artifacts')!
const historical = DATABASE_MIGRATIONS.filter(m => m.id < migration.id)
const fixtures: { db: DatabaseSync; directory: string }[] = []
afterEach(() => { for (const f of fixtures.splice(0)) { f.db.close(); rmSync(f.directory, { recursive: true, force: true }) } })
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-output-migration-'))
  const file = path.join(directory, 'isolated.sqlite'), db = new DatabaseSync(file)
  fixtures.push({ db, directory })
  db.exec('PRAGMA foreign_keys = ON')
  runDatabaseMigrations(db, file, historical)
  db.exec(`INSERT INTO artifacts(id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'ios_app', 'Demo.app', 'application/x-ios-app-directory', '/isolated/Demo.app', 1, 'app', '2026-10-13'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'clip', '2026-10-13');
    INSERT INTO tasks(id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform, execution_mode)
    VALUES ('held', 'Engineering', 'app', 'clip', 'awaiting_gates', '2026-10-13', '2026-10-13', 'ios', 'xcode_project'),
           ('android', 'History', 'app', 'clip', 'passed', '2026-10-13', '2026-10-13', 'android', 'ipa');
    INSERT INTO task_videos(id, task_id, artifact_id, sequence, display_name, created_at)
    VALUES ('legacy-video', 'held', 'clip', 0, 'clip.mp4', '2026-10-13');`)
  for (const lease of ['legacy-lease', 'complete']) {
    db.prepare(`INSERT INTO ios_task_execution_leases
      (lease_id, request_id, task_id, run_id, device_id, target_key, owner_id, fencing_token,
       specification_sha256, product_sha256, phase, lease_deadline_at, created_at, updated_at)
      VALUES (?, ?, 'held', ?, 'device', ?, 'operator', 1, 'spec', 'app', 'collecting', 'later', 'now', 'now')`).run(lease, lease, lease, lease)
    db.prepare(`INSERT INTO ios_xcode_result_sessions
      (lease_id, attempt_id, manifest_sha256, manifest_json, video_attempts_json, created_at)
      VALUES (?, ?, 'hash', '{}', '{}', 'now')`).run(lease, lease)
  }
  db.prepare(`INSERT INTO ios_xcode_result_receipts
    (lease_id, task_video_id, outcome, result_sha256, result_base64, completion_base64, accepted_at)
    VALUES ('legacy-lease', 'legacy-video', 'passed', 'hash', 'e30=', 'e30=', '2026-10-13')`).run()
  return { db, file }
}
function snapshot(db: DatabaseSync) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables.map(r => [String(r.name), db.prepare(`SELECT * FROM "${r.name}"`).all()]))
}

describe('029 additive iOS output artifacts migration', () => {
  it('preserves 028 receipts/checksums, backs up, keeps the gate closed and is idempotent', () => {
    const { db, file } = fixture(), before = snapshot(db)
    const result = runDatabaseMigrations(db, file, [...historical, migration])
    expect(result.appliedMigrationIds).toEqual([migration.id])
    expect(result.backupPath).toBeTruthy()
    const oldReceipt = db.prepare('SELECT * FROM ios_xcode_result_receipts').get() as Record<string, unknown>
    expect(oldReceipt).toMatchObject({ lease_id: 'legacy-lease', output_storage_path: null, output_size_bytes: null, output_sha256: null })
    for (const [table, rows] of Object.entries(before)) {
      const actual = table === 'schema_migrations' ? db.prepare('SELECT * FROM schema_migrations WHERE id <> ?').all(migration.id)
        : db.prepare(`SELECT * FROM "${table}"`).all()
      const preserved = table === 'ios_xcode_result_receipts' ? actual.map(row => {
        const { output_storage_path: _path, output_size_bytes: _size, output_sha256: _hash, ...oldColumns } = row
        return oldColumns
      }) : actual
      expect(preserved).toEqual(rows)
    }
    expect(db.prepare('SELECT checksum FROM schema_migrations WHERE id = ?').get(migration.id)).toMatchObject({ checksum: migrationChecksum(migration) })
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try { expect(snapshot(backup)).toEqual(before) } finally { backup.close() }
    expect(() => db.exec("UPDATE tasks SET status = 'queued' WHERE platform = 'ios'")).toThrow('gates are not connected')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([])
  })

  it('requires output identity to be all-null or complete and leaves receipt identity immutable', () => {
    const { db, file } = fixture()
    runDatabaseMigrations(db, file, [...historical, migration])
    const insert = db.prepare(`INSERT INTO ios_xcode_result_receipts
      (lease_id, task_video_id, outcome, result_sha256, result_base64, completion_base64, accepted_at,
       output_storage_path, output_size_bytes, output_sha256)
      VALUES ('complete', 'legacy-video', 'passed', 'hash', 'e30=', 'e30=', 'now', ?, ?, ?)`)
    for (let mask = 1; mask < 7; mask++) {
      expect(() => insert.run(mask & 1 ? '/store/a' : null, mask & 2 ? 1 : null, mask & 4 ? 'sha' : null))
        .toThrow('output artifact identity must be complete')
    }
    insert.run('/store/a', 1, 'sha')
    for (const [column, value] of [['output_storage_path', '/changed'], ['output_size_bytes', 2], ['output_sha256', 'changed']] as const) {
      expect(() => db.prepare(`UPDATE ios_xcode_result_receipts SET ${column}=? WHERE lease_id='complete'`).run(value)).toThrow('result receipt is immutable')
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('rolls back all new columns/triggers on migration failure', () => {
    const { db, file } = fixture(), before = snapshot(db)
    expect(() => runDatabaseMigrations(db, file, [...historical, { ...migration, up(connection) {
      migration.up(connection); throw new Error('injected 029 failure')
    } }])).toThrow(/迁移前备份.*injected 029 failure/)
    expect(snapshot(db)).toEqual(before)
    expect(db.prepare("SELECT name FROM pragma_table_info('ios_xcode_result_receipts') WHERE name IN ('output_storage_path', 'output_size_bytes', 'output_sha256')").all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_xcode_output_receipt_tuple_valid'").get()).toBeUndefined()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_xcode_task_activation_closed'").get()).toBeTruthy()
    expect(runDatabaseMigrations(db, file, [...historical, migration]).appliedMigrationIds).toEqual([migration.id])
  })
})
