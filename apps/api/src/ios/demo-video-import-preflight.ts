import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DATABASE_MIGRATIONS, migrationChecksum, type DatabaseMigration } from '../database/migrations/index.js'
import { iosExecutionAdmissionsMigration } from '../database/migrations/030-ios-execution-admissions.js'
import { iosDemoVideoImportsMigration } from '../database/migrations/031-ios-demo-video-imports.js'

// Candidate definitions only; importing this module does not register or deploy them.
export const demoImportCandidateMigration: DatabaseMigration = {
  id: '031-ios-demo-video-imports', definition: iosDemoVideoImportsMigration,
  up: db => db.exec(iosDemoVideoImportsMigration),
}
const admissionCandidate: DatabaseMigration = {
  id: '030-ios-execution-admissions', definition: iosExecutionAdmissionsMigration,
  up: db => db.exec(iosExecutionAdmissionsMigration),
}
export interface DemoImportDeploymentCheck {
  scope: 'deployment_snapshot_only'
  status: 'blocked' | 'candidate_schema_ready' | 'schema_present'
  blockers: string[]
  pendingMigrationIds: string[]
  occupancy: { imports: number; probes: number; executionLeases: number; legacyIosRuns: number; diskEntries: number }
  runtimeReady: false
  deviceObserved: false
}
const prerequisites = ['devices', 'artifacts', 'tasks', 'device_runs', 'ios_device_probe_reservations', 'ios_task_execution_leases']
// Preserve whitespace inside SQL literals: it can change guard semantics.
const normalizedSql = (sql: string) => sql.trim()
interface SchemaObject { name: string; type: string; sql: string | null }
function schema(db: DatabaseSync): SchemaObject[] {
  return db.prepare("SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as unknown as SchemaObject[]
}
function columns(db: DatabaseSync, table: string) {
  // table is always an internal allowlisted/schema-generated identifier.
  return db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as Array<{ name: string; type: string; notnull: number; pk: number }>
}

/** Read-only administrative snapshot, NOT permission to migrate or operate a
 * phone. No PlatformDatabase, environment loading, subprocesses, mkdir, lock
 * takeover, deletion, pairing or AFC. Recheck under maintenance exclusivity.
 * A read-only SQLite connection may participate in SQLite WAL coordination. */
export async function checkDemoImportDeployment(input: { databasePath: string; fenceRoot: string }): Promise<DemoImportDeploymentCheck> {
  const report: DemoImportDeploymentCheck = {
    scope: 'deployment_snapshot_only', status: 'blocked', blockers: [], pendingMigrationIds: [],
    occupancy: { imports: 0, probes: 0, executionLeases: 0, legacyIosRuns: 0, diskEntries: 0 },
    runtimeReady: false, deviceObserved: false,
  }
  const block = (code: string) => { if (!report.blockers.includes(code)) report.blockers.push(code) }
  const canonical = async (value: string, directory: boolean) => {
    if (!path.isAbsolute(value) || path.resolve(value) !== value) return false
    const info = await lstat(value)
    return !info.isSymbolicLink() && (directory ? info.isDirectory() : info.isFile()) && await realpath(value) === value
  }
  try {
    if (!await canonical(input.databasePath, false)) block('DATABASE_PATH_UNSAFE')
  } catch { block('DATABASE_NOT_ACCESSIBLE') }
  try {
    if (!await canonical(input.fenceRoot, true)) block('FENCE_ROOT_UNSAFE')
    else {
      const info = await lstat(input.fenceRoot)
      if ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) block('FENCE_ROOT_UNSAFE')
      const entries = await readdir(input.fenceRoot)
      report.occupancy.diskEntries = entries.length
      // Partial/unknown files also block; never infer idle from owner metadata.
      if (entries.length) block('DISK_FENCE_OR_UNREVIEWED_ENTRY_PRESENT')
    }
  } catch { block('FENCE_ROOT_NOT_ACCESSIBLE') }
  if (report.blockers.some(code => code.startsWith('DATABASE_'))) return report

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(input.databasePath, { readOnly: true })
    db.exec('PRAGMA query_only = ON; BEGIN')
    const inspected = inspectDemoImportDatabase(db)
    report.blockers.push(...inspected.blockers)
    report.pendingMigrationIds = inspected.pendingMigrationIds
    report.occupancy = { ...inspected.occupancy, diskEntries: report.occupancy.diskEntries }
    report.status = inspected.status
  } catch { block('DATABASE_INSPECTION_FAILED') }
  finally {
    try { db?.exec('ROLLBACK') } catch { block('DATABASE_TRANSACTION_CLOSE_FAILED') }
    finally { db?.close() }
  }
  if (report.blockers.length) report.status = 'blocked'
  return report
}

/** Inspect a caller-owned transaction, including uncommitted candidate DDL.
 * Never begins/commits/rolls back or closes the supplied connection. */
export function inspectDemoImportDatabase(db: DatabaseSync): DemoImportDeploymentCheck {
  const report: DemoImportDeploymentCheck = {
    scope: 'deployment_snapshot_only', status: 'blocked', blockers: [], pendingMigrationIds: [],
    occupancy: { imports: 0, probes: 0, executionLeases: 0, legacyIosRuns: 0, diskEntries: 0 },
    runtimeReady: false, deviceObserved: false,
  }
  const block = (code: string) => { if (!report.blockers.includes(code)) report.blockers.push(code) }
  let expected: DatabaseSync | undefined
  try {
    const actual = new Map(schema(db).map(item => [item.name, item]))
    if (!actual.has('schema_migrations')) { block('MIGRATION_LEDGER_MISSING'); return report }
    const ledger = db.prepare('SELECT id, checksum FROM schema_migrations').all() as Array<{ id: string; checksum: string }>
    const applied = new Map(ledger.map(row => [row.id, row.checksum]))
    const known = new Map([...DATABASE_MIGRATIONS, admissionCandidate, demoImportCandidateMigration].map(item => [item.id, item]))
    for (const row of ledger) {
      const migration = known.get(row.id)
      if (!migration) block('UNKNOWN_APPLIED_MIGRATION')
      else if (migrationChecksum(migration) !== row.checksum) block('MIGRATION_CHECKSUM_MISMATCH')
    }
    report.pendingMigrationIds = DATABASE_MIGRATIONS.filter(item => !applied.has(item.id)).map(item => item.id)
    if (report.pendingMigrationIds.length) block('HISTORICAL_MIGRATIONS_PENDING')
    const deployed = applied.has(demoImportCandidateMigration.id)
    if (!deployed) report.pendingMigrationIds.push(demoImportCandidateMigration.id)

    // Build reference ONLY in memory, never rehearse against the target file.
    expected = new DatabaseSync(':memory:')
    for (const migration of DATABASE_MIGRATIONS) migration.up(expected)
    const baseNames = new Set(schema(expected).map(item => item.name))
    admissionCandidate.up(expected)
    const admissionObjects = schema(expected).filter(item => !baseNames.has(item.name))
    const beforeImport = new Set(schema(expected).map(item => item.name))
    demoImportCandidateMigration.up(expected)
    const importObjects = schema(expected).filter(item => !beforeImport.has(item.name))
    const checkCandidate = (objects: SchemaObject[], registered: boolean, label: string) => {
      if (!registered) {
        if (objects.some(item => actual.has(item.name))) block(`${label}_UNLEDGERED_SCHEMA`)
        return
      }
      for (const item of objects) {
        const found = actual.get(item.name)
        if (!found || found.type !== item.type || normalizedSql(found.sql ?? '') !== normalizedSql(item.sql ?? '')) block(`${label}_SCHEMA_MISMATCH`)
      }
    }
    checkCandidate(admissionObjects, applied.has(admissionCandidate.id), 'ADMISSION')
    checkCandidate(importObjects, deployed, 'IMPORT')
    // 031 references 025/026 and legacy runs, not 030. Do not enable SDK
    // execution admission merely to deploy the independent file-only feature.
    for (const table of prerequisites) {
      if (actual.get(table)?.type !== 'table') { block('PREREQUISITE_SCHEMA_MISSING'); continue }
      const found = new Map(columns(db, table).map(item => [item.name, item]))
      for (const item of columns(expected, table)) {
        const existing = found.get(item.name)
        if (!existing || existing.type !== item.type || existing.notnull !== item.notnull || existing.pk !== item.pk) block('PREREQUISITE_SCHEMA_MISMATCH')
      }
    }
    if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok')) block('DATABASE_INTEGRITY_FAILED')
    if (db.prepare('PRAGMA foreign_key_check').all().length) block('DATABASE_FOREIGN_KEY_VIOLATION')
    const count = (sql: string) => Number(db.prepare(sql).get()?.count ?? 0)
    if (actual.has('ios_demo_video_imports')) report.occupancy.imports = count('SELECT COUNT(*) AS count FROM ios_demo_video_imports WHERE completed_at IS NULL')
    if (actual.has('ios_device_probe_reservations')) report.occupancy.probes = count('SELECT COUNT(*) AS count FROM ios_device_probe_reservations')
    if (actual.has('ios_task_execution_leases')) report.occupancy.executionLeases = count('SELECT COUNT(*) AS count FROM ios_task_execution_leases WHERE released_at IS NULL')
    if (prerequisites.every(table => actual.has(table))) report.occupancy.legacyIosRuns = count(`SELECT COUNT(*) AS count FROM device_runs r
      JOIN tasks t ON t.id = r.task_id JOIN devices d ON d.id = r.device_id
      WHERE (t.platform = 'ios' OR d.platform = 'ios') AND r.status IN ('queued', 'running') AND t.status IN ('queued', 'running')`)
    if (Object.entries(report.occupancy).some(([key, value]) => key !== 'diskEntries' && value > 0)) block('ACTIVE_DATABASE_OCCUPANCY')
    if (!report.blockers.length) report.status = deployed ? 'schema_present' : 'candidate_schema_ready'
  } catch { block('DATABASE_INSPECTION_FAILED') }
  finally { expected?.close() }
  if (report.blockers.length) report.status = 'blocked'
  return report
}
