import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from '../database/migrations/index.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { checkDemoImportDeployment, demoImportCandidateMigration } from '../ios/demo-video-import-preflight.js'
import { platformMaintenanceLockPath } from './platform-maintenance-lock.js'
import { deployIosDemoImportMigration } from './ios-demo-import-deployment.js'

let root: string, databasePath: string, fenceRoot: string, backupPath: string, db: DatabaseSync
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'demo-deploy-')))
  databasePath = path.join(root, 'platform.sqlite'); fenceRoot = path.join(root, 'fences'); backupPath = path.join(root, 'backup.sqlite')
  await mkdir(fenceRoot, { mode: 0o700 }); db = new DatabaseSync(databasePath); await (await import('node:fs/promises')).chmod(databasePath, 0o600); runDatabaseMigrations(db, databasePath)
})
afterEach(async () => { db?.close(); await rm(root, { recursive: true, force: true }) })
const lock = () => platformMaintenanceLockPath(databasePath)

describe('controlled iOS Demo import migration deployment', () => {
  it('dry-runs without changing DB, backup or fence', async () => {
    const before = await readFile(databasePath)
    const result = await deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: false })
    expect(result).toMatchObject({ status: 'dry_run_ready', migrationId: '031-ios-demo-video-imports', backupPath })
    expect(await readFile(databasePath)).toEqual(before)
    await expect(stat(backupPath)).rejects.toThrow()
    expect(await readdir(fenceRoot)).toEqual([])
    await expect(stat(lock())).rejects.toThrow()
  })
  it('applies only 031 after an online backup and post-check', async () => {
    const result = await deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: true })
    expect(result.status).toBe('deployed')
    expect((await checkDemoImportDeployment({ databasePath, fenceRoot })).status).toBe('schema_present')
    expect((new DatabaseSync(databasePath)).prepare("SELECT checksum FROM schema_migrations WHERE id = '031-ios-demo-video-imports'").get()).toEqual({ checksum: migrationChecksum(demoImportCandidateMigration) })
    const backup = new DatabaseSync(backupPath)
    try { expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_demo_video_imports'").get()).toBeUndefined() }
    finally { backup.close() }
    expect((await stat(backupPath)).mode & 0o077).toBe(0)
    expect(await stat(lock()).catch(() => undefined)).toBeUndefined()
  })
  it('does not retain a lock for a precondition blocker', async () => {
    await writeFile(path.join(fenceRoot, 'retained.lock'), 'manual')
    await expect(deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: true })).rejects.toThrow('IOS_DEMO_IMPORT_DEPLOYMENT_BLOCKED')
    await expect(stat(lock())).rejects.toThrow()
    expect(await readFile(path.join(fenceRoot, 'retained.lock'), 'utf8')).toBe('manual')
  })
  it('retains maintenance lock and backup if migration transaction fails', async () => {
    // Force the candidate SQL to fail without touching production schema.
    db.exec("CREATE TRIGGER reject_demo_import BEFORE INSERT ON schema_migrations WHEN NEW.id = '031-ios-demo-video-imports' BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    await expect(deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: true })).rejects.toThrow()
    expect((await stat(lock())).isDirectory()).toBe(true)
    expect((await stat(backupPath)).isFile()).toBe(true)
  })
  it('is idempotent after successful deployment', async () => {
    await deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: true })
    const secondBackup = path.join(root, 'second.sqlite')
    const result = await deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath: secondBackup, apply: true })
    expect(result.status).toBe('already_deployed')
    await expect(stat(secondBackup)).rejects.toThrow()
  })
  it('refuses a live server maintenance lock', async () => {
    const owner = await import('./platform-maintenance-lock.js').then(({ acquirePlatformMaintenanceLock }) => acquirePlatformMaintenanceLock(databasePath, 'server'))
    try { await expect(deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply: true })).rejects.toThrow('PLATFORM_MAINTENANCE_BUSY') }
    finally { await owner.release() }
  })
})
