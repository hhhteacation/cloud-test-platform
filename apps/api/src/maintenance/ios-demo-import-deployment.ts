import { backup, DatabaseSync } from 'node:sqlite'
import { chmod, lstat, mkdir, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { DATABASE_MIGRATIONS, migrationChecksum } from '../database/migrations/index.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'
import { checkDemoImportDeployment, demoImportCandidateMigration } from '../ios/demo-video-import-preflight.js'
import { acquirePlatformMaintenanceLock } from './platform-maintenance-lock.js'

const fail = (code: string): never => { throw new Error(code) }
const absolute = (value: string) => path.isAbsolute(value) && path.resolve(value) === value && !/[\x00-\x1f\x7f\\]/.test(value)
async function privateExisting(value: string, directory: boolean) {
  if (!absolute(value)) fail('IOS_DEMO_IMPORT_DEPLOYMENT_PATH_INVALID')
  const info = await lstat(value)
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || (directory && (info.mode & 0o077) !== 0)
    || (process.getuid && info.uid !== process.getuid()) || (!directory && info.nlink !== 1) || await realpath(value) !== value) fail('IOS_DEMO_IMPORT_DEPLOYMENT_PATH_INVALID')
}
async function privateDestination(value: string) {
  if (!absolute(value)) fail('IOS_DEMO_IMPORT_BACKUP_PATH_INVALID')
  const parent = await realpath(path.dirname(value))
  const parentInfo = await lstat(parent)
  if (!parentInfo.isDirectory() || (parentInfo.mode & 0o077) !== 0 || (process.getuid && parentInfo.uid !== process.getuid())) fail('IOS_DEMO_IMPORT_BACKUP_PATH_INVALID')
  if (path.join(parent, path.basename(value)) !== value) fail('IOS_DEMO_IMPORT_BACKUP_PATH_INVALID')
  try { await lstat(value); fail('IOS_DEMO_IMPORT_BACKUP_EXISTS') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export interface IosDemoImportDeploymentOptions {
  readonly databasePath: string
  readonly fenceRoot: string
  readonly backupPath: string
  readonly apply: boolean
}
export interface IosDemoImportDeploymentResult {
  readonly status: 'dry_run_ready' | 'already_deployed' | 'deployed'
  readonly migrationId: string
  readonly backupPath?: string
  readonly blockers: readonly string[]
}

/**
 * Controlled, explicit 031 deployment. It never registers 031 in the normal
 * startup migration list, never creates fences, and never talks to a device.
 * A failed deployment intentionally retains the maintenance lock for review.
 */
export async function deployIosDemoImportMigration(options: IosDemoImportDeploymentOptions): Promise<IosDemoImportDeploymentResult> {
  await privateExisting(options.databasePath, false)
  await privateExisting(options.fenceRoot, true)
  await privateDestination(options.backupPath)
  const maintenance = await acquirePlatformMaintenanceLock(options.databasePath, 'deployment')
  let retained = true
  try {
    await maintenance.assertOwned()
    const before = await checkDemoImportDeployment({ databasePath: options.databasePath, fenceRoot: options.fenceRoot })
    if (before.status === 'blocked') { retained = false; await maintenance.release(); fail('IOS_DEMO_IMPORT_DEPLOYMENT_BLOCKED') }
    if (before.status === 'schema_present') {
      retained = false
      await maintenance.release()
      return { status: 'already_deployed', migrationId: demoImportCandidateMigration.id, blockers: [] }
    }
    if (before.status !== 'candidate_schema_ready') { retained = false; await maintenance.release(); fail('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_CANDIDATE') }
    if (!options.apply) {
      retained = false
      await maintenance.release()
      return { status: 'dry_run_ready', migrationId: demoImportCandidateMigration.id, blockers: [], backupPath: options.backupPath }
    }

    const source = new DatabaseSync(options.databasePath, { readOnly: true })
    try { await backup(source, options.backupPath) } finally { source.close() }
    await chmod(options.backupPath, 0o600)
    const backupCheck = await checkDemoImportDeployment({ databasePath: options.backupPath, fenceRoot: options.fenceRoot })
    if (backupCheck.status !== 'candidate_schema_ready') fail('IOS_DEMO_IMPORT_BACKUP_INVALID')

    const db = new DatabaseSync(options.databasePath)
    try {
      db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const applied = db.prepare('SELECT checksum FROM schema_migrations WHERE id = ?').get(demoImportCandidateMigration.id) as { checksum: string } | undefined
      if (applied) fail(applied.checksum === migrationChecksum(demoImportCandidateMigration) ? 'IOS_DEMO_IMPORT_ALREADY_DEPLOYED' : 'MIGRATION_CHECKSUM_MISMATCH')
      demoImportCandidateMigration.up(db)
      db.prepare('INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)').run(
        demoImportCandidateMigration.id, migrationChecksum(demoImportCandidateMigration), new Date().toISOString())
      if (db.prepare('PRAGMA foreign_key_check').all().length) fail('IOS_DEMO_IMPORT_FOREIGN_KEY_VIOLATION')
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* retain lock and backup for operator review */ }
      throw error
    } finally { db.close() }
    const after = await checkDemoImportDeployment({ databasePath: options.databasePath, fenceRoot: options.fenceRoot })
    if (after.status !== 'schema_present') fail('IOS_DEMO_IMPORT_POSTCHECK_FAILED')
    retained = false
    await maintenance.release()
    return { status: 'deployed', migrationId: demoImportCandidateMigration.id, backupPath: options.backupPath, blockers: [] }
  } finally {
    // Do not remove a lock after an exception: partial migration/unknown state
    // must block startup until an operator reviews the retained backup and DB.
    if (!retained) { /* released above */ }
  }
}
