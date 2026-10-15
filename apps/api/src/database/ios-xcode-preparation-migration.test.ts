import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const historical = DATABASE_MIGRATIONS.filter(migration => migration.id < '021-ios-xcode-preparations')
const migration = DATABASE_MIGRATIONS.find(migration => migration.id === '021-ios-xcode-preparations')!
function fixture() {
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys = ON')
  runDatabaseMigrations(db, ':memory:', historical)
  db.exec(`INSERT INTO artifacts (id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('app', 'apk', 'app.apk', 'application/octet-stream', '/isolated/app.apk', 1, 'app', '2026-10-12T00:00:00Z'),
           ('clip', 'video', 'clip.mp4', 'video/mp4', '/isolated/clip.mp4', 1, 'video', '2026-10-12T00:00:00Z');
    INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
    VALUES ('legacy', 'History', 'app', 'clip', 'passed', '2026-10-12T00:00:00Z', '2026-10-12T00:00:00Z', 'android');`)
  return db
}
describe('021 additive iOS preparation migration', () => {
  it('upgrades 020 without changing existing business rows or deployed migration checksums', () => {
    const db = fixture()
    try {
      const tasks = db.prepare('SELECT * FROM tasks').all(), artifacts = db.prepare('SELECT * FROM artifacts').all(), ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY id').all()
      expect(migrationChecksum(historical.at(-1)!)).toBe('a83e30c4dabaf2a5d49c659d575b72d99a7c32a9e1511ee85baa1844256a3693')
      expect(runDatabaseMigrations(db, ':memory:', [...historical, migration]).appliedMigrationIds).toEqual(['021-ios-xcode-preparations'])
      expect(db.prepare('SELECT * FROM tasks').all()).toEqual(tasks); expect(db.prepare('SELECT * FROM artifacts').all()).toEqual(artifacts)
      expect(db.prepare("SELECT * FROM schema_migrations WHERE id <> '021-ios-xcode-preparations' ORDER BY id").all()).toEqual(ledger)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(runDatabaseMigrations(db, ':memory:', [...historical, migration]).appliedMigrationIds).toEqual([])
    } finally { db.close() }
  })
  it('rolls back the entire new schema on failure and allows retry with the original definition', () => {
    const db = fixture()
    try {
      expect(() => runDatabaseMigrations(db, ':memory:', [...historical, { ...migration, up(connection) { migration.up(connection); throw new Error('injected migration failure') } }])).toThrow('injected migration failure')
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ios_xcode_preparation%'").all()).toEqual([])
      expect(db.prepare("SELECT id FROM schema_migrations WHERE id = '021-ios-xcode-preparations'").get()).toBeUndefined()
      expect(runDatabaseMigrations(db, ':memory:', [...historical, migration]).appliedMigrationIds).toEqual(['021-ios-xcode-preparations'])
    } finally { db.close() }
  })
  it('rejects a changed applied definition instead of rewriting history', () => {
    const db = fixture()
    try {
      runDatabaseMigrations(db, ':memory:', [...historical, migration])
      expect(() => runDatabaseMigrations(db, ':memory:', [...historical, { ...migration, definition: 'modified-schema' }])).toThrow(/checksum|校验/)
      expect(db.prepare('SELECT count(*) AS n FROM tasks').get()!.n).toBe(1)
    } finally { db.close() }
  })
})
