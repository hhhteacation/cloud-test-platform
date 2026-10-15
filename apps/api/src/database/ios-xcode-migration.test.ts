import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { PlatformDatabase } from '../database.js'
import { iosXcodeProjectMigration } from './migrations/020-ios-xcode-project.js'
import {
  DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations,
  type DatabaseMigration,
} from './migrations/index.js'

// Recovered verbatim from the original operation record. Do not replace this
// with a redesigned schema: deployed databases already have this checksum.
const migration: DatabaseMigration = {
  id: '020-ios-xcode-project',
  definition: iosXcodeProjectMigration,
  up: (db) => db.exec(iosXcodeProjectMigration),
}
const historical = DATABASE_MIGRATIONS.filter(({ id }) => id < migration.id)
const candidate = [...historical, migration]
const directories: string[] = []
const connections: DatabaseSync[] = []
afterEach(async () => {
  for (const db of connections.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'ios-xcode-migration-gate-'))
  directories.push(directory)
  const databasePath = path.join(directory, 'cloud-test.sqlite')
  const db = new DatabaseSync(databasePath)
  connections.push(db)
  db.exec('PRAGMA foreign_keys = ON')
  return { db, databasePath }
}

function taskColumns(db: DatabaseSync) {
  return db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name)
}

function seedLegacyTasks(db: DatabaseSync) {
  // Insert at schema 001, then let 008/009 create the historical video matrix.
  db.exec(`
    INSERT INTO artifacts (id, kind, original_name, mime_type, storage_path, size_bytes, sha256, created_at)
    VALUES ('legacy-apk', 'apk', 'legacy.apk', 'application/octet-stream', '/fixture/app.apk', 12, 'apk-hash', '2026-10-08T00:00:00Z'),
           ('legacy-ipa', 'ipa', 'legacy.ipa', 'application/octet-stream', '/fixture/app.ipa', 13, 'ipa-hash', '2026-10-08T00:00:00Z'),
           ('legacy-video', 'video', 'clip.mp4', 'video/mp4', '/fixture/clip.mp4', 14, 'video-hash', '2026-10-08T00:00:00Z');
    INSERT INTO devices (id, name, manufacturer, os_version, api_level, architecture, execution_mode, platform)
    VALUES ('legacy-android', 'Android fixture', 'Example', 'Android 15', 35, 'arm64-v8a', 'adb', 'android'),
           ('legacy-ios', 'iOS fixture', 'Example', 'iOS 18', 0, 'arm64', 'ios', 'ios');
    INSERT INTO tasks (id, name, apk_artifact_id, video_artifact_id, status, created_at, updated_at, platform)
    VALUES ('android-task', 'Android history', 'legacy-apk', 'legacy-video', 'passed', '2026-10-08T00:00:00Z', '2026-10-08T00:00:01Z', 'android'),
           ('ios-task', 'iOS history', 'legacy-ipa', 'legacy-video', 'passed', '2026-10-08T00:00:00Z', '2026-10-08T00:00:01Z', 'ios');
    INSERT INTO device_runs (id, task_id, device_id, status)
    VALUES ('android-run', 'android-task', 'legacy-android', 'passed'),
           ('ios-run', 'ios-task', 'legacy-ios', 'passed');
  `)
}

function legacySnapshot(db: DatabaseSync) {
  return Object.fromEntries(['artifacts', 'devices', 'device_runs', 'task_videos', 'video_run_results', 'task_logs', 'task_outputs']
    .map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
}

async function historyFixture() {
  const f = await fixture()
  runDatabaseMigrations(f.db, f.databasePath, historical.slice(0, 1))
  seedLegacyTasks(f.db)
  runDatabaseMigrations(f.db, f.databasePath, historical)
  return f
}

describe('020 original migration recovery gate (isolated SQLite only)', () => {
  it('原始定义与已部署 checksum 精确一致', () => {
    expect(migrationChecksum(migration)).toBe('a83e30c4dabaf2a5d49c659d575b72d99a7c32a9e1511ee85baa1844256a3693')
    expect(historical).toHaveLength(19)
    expect(DATABASE_MIGRATIONS.find(({ id }) => id === migration.id)).toMatchObject({ id: migration.id })
    expect(migrationChecksum(DATABASE_MIGRATIONS.find(({ id }) => id === migration.id)!)).toBe(migrationChecksum(migration))
  })

  it('全新数据库按 001–020 顺序建库，并且重跑不再执行 ALTER TABLE', async () => {
    const { db, databasePath } = await fixture()
    expect(runDatabaseMigrations(db, databasePath, candidate).appliedMigrationIds).toEqual(candidate.map(({ id }) => id))
    expect(runDatabaseMigrations(db, databasePath, candidate).appliedMigrationIds).toEqual([])
    expect(db.prepare('SELECT count(*) AS count FROM schema_migrations').get()).toEqual({ count: 20 })
    expect(taskColumns(db)).toEqual(expect.arrayContaining([
      'execution_mode', 'xcode_scheme', 'xcode_configuration',
      'xcode_project_relative_path', 'xcode_workspace_relative_path',
    ]))
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('019 历史库只升级 020，保留 Android/iOS 任务、视频矩阵和原有数据', async () => {
    const { db, databasePath } = await historyFixture()
    const before = legacySnapshot(db)
    const tasksBefore = db.prepare('SELECT id, name, platform, status, apk_artifact_id, video_artifact_id FROM tasks ORDER BY id').all()
    const result = runDatabaseMigrations(db, databasePath, candidate)
    expect(result.appliedMigrationIds).toEqual([migration.id])
    expect(legacySnapshot(db)).toEqual(before)
    expect(db.prepare('SELECT id, name, platform, status, apk_artifact_id, video_artifact_id FROM tasks ORDER BY id').all()).toEqual(tasksBefore)
    // This historical default also appears on Android rows; platform remains
    // authoritative. It must not be interpreted as selecting an iOS runner.
    expect(db.prepare('SELECT platform, execution_mode, xcode_configuration FROM tasks ORDER BY id').all()).toEqual([
      { platform: 'android', execution_mode: 'ipa', xcode_configuration: 'Debug' },
      { platform: 'ios', execution_mode: 'ipa', xcode_configuration: 'Debug' },
    ])
    expect(result.backupPath).toBeTruthy()
    const backup = new DatabaseSync(result.backupPath!, { readOnly: true })
    try {
      expect(taskColumns(backup)).not.toContain('execution_mode')
      expect(legacySnapshot(backup)).toEqual(before)
      expect(backup.prepare('SELECT count(*) AS count FROM schema_migrations').get()).toEqual({ count: 19 })
    } finally { backup.close() }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('已应用 020 的历史任务仍可通过现有 facade 读取，平台不会因 ipa 默认值串线', async () => {
    const { db, databasePath } = await historyFixture()
    runDatabaseMigrations(db, databasePath, candidate)
    const platform = new PlatformDatabase({ databasePath, seedDevice: false, markInterruptedTasks: false })
    try {
      const tasks = platform.listTasks()
      expect(tasks).toHaveLength(2)
      for (const expected of [
        { id: 'android-task', platform: 'android', name: 'Android history' },
        { id: 'ios-task', platform: 'ios', name: 'iOS history' },
      ]) {
        const task = platform.getTask(expected.id)
        expect(task).toMatchObject({ ...expected, status: 'passed' })
        expect(task?.videos).toHaveLength(1)
        expect(Object.keys(task!.runs)).toHaveLength(1)
      }
    } finally { platform.close() }
  })

  it('020 执行后抛错会回滚全部新增列和迁移记录，并可用原定义重试', async () => {
    const { db, databasePath } = await historyFixture()
    const before = legacySnapshot(db)
    expect(() => runDatabaseMigrations(db, databasePath, [...historical, {
      ...migration,
      up: (connection) => { connection.exec(iosXcodeProjectMigration); throw new Error('injected 020 failure') },
    }])).toThrow(/020-ios-xcode-project.*迁移前备份：.*injected 020 failure/)
    expect(taskColumns(db)).not.toContain('execution_mode')
    expect(legacySnapshot(db)).toEqual(before)
    expect(db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get(migration.id)).toBeUndefined()
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(runDatabaseMigrations(db, databasePath, candidate).appliedMigrationIds).toEqual([migration.id])
  })

  it('已应用定义发生 checksum 冲突时在任何待处理迁移之前拒绝写入', async () => {
    const { db, databasePath } = await fixture()
    runDatabaseMigrations(db, databasePath, candidate)
    expect(() => runDatabaseMigrations(db, databasePath, [
      ...historical, { ...migration, definition: `${iosXcodeProjectMigration}\n-- changed` },
      { id: 'test-pending', definition: 'must not run', up: (connection) => connection.exec('CREATE TABLE must_not_exist (id TEXT)') },
    ])).toThrow('checksum 已变化')
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'must_not_exist'").get()).toBeUndefined()
    expect(db.prepare('SELECT checksum FROM schema_migrations WHERE id = ?').get(migration.id)).toEqual({ checksum: migrationChecksum(migration) })
  })

  it('迁移账本被篡改也会拒绝启动，不会覆盖原记录', async () => {
    const { db, databasePath } = await fixture()
    runDatabaseMigrations(db, databasePath, candidate)
    db.prepare('UPDATE schema_migrations SET checksum = ? WHERE id = ?').run('conflict-fixture', migration.id)
    expect(() => runDatabaseMigrations(db, databasePath, candidate)).toThrow('checksum 已变化')
    expect(db.prepare('SELECT checksum FROM schema_migrations WHERE id = ?').get(migration.id)).toEqual({ checksum: 'conflict-fixture' })
  })

  it('有新增列但无 020 账本时不猜测接纳，失败后保留原库和备份', async () => {
    const { db, databasePath } = await fixture()
    runDatabaseMigrations(db, databasePath, historical)
    db.exec("ALTER TABLE tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ipa'")
    let failure: Error | undefined
    try { runDatabaseMigrations(db, databasePath, candidate) }
    catch (error) { failure = error as Error }
    expect(failure?.message).toContain('duplicate column name: execution_mode')
    const backupPath = failure?.message.match(/迁移前备份：(.+?)：/)?.[1]
    expect(backupPath && existsSync(backupPath)).toBe(true)
    expect(taskColumns(db)).toContain('execution_mode')
    expect(taskColumns(db)).not.toContain('xcode_scheme')
    expect(db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get(migration.id)).toBeUndefined()
  })
})
