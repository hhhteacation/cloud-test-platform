import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DATABASE_MIGRATIONS, migrationChecksum, runDatabaseMigrations } from './migrations/index.js'

const migration026 = DATABASE_MIGRATIONS.find(item => item.id === '026-ios-task-execution-leases')!
const migration027 = DATABASE_MIGRATIONS.find(item => item.id === '027-ios-task-execution-lease-bundle-id')!
const resources: Array<{ db: DatabaseSync; directory: string }> = []

afterEach(() => {
  for (const { db, directory } of resources.splice(0)) {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('iOS execution lease Bundle ID migration', () => {
  it('keeps 026 historical checksum unchanged and adds 027 additively', () => {
    expect(migrationChecksum(migration026)).toBe('4aa2b38fa28d74aad1c345c1c321d26780bd126454cad5b28d5cc57f667a2e61')

    const directory = mkdtempSync(path.join(tmpdir(), 'ios-lease-bundle-migration-'))
    const file = path.join(directory, 'isolated.sqlite')
    const db = new DatabaseSync(file)
    resources.push({ db, directory })
    db.exec('PRAGMA foreign_keys = ON')
    runDatabaseMigrations(db, file, DATABASE_MIGRATIONS.slice(0, 26))
    db.prepare(`INSERT INTO ios_task_execution_leases
      (lease_id, request_id, task_id, run_id, device_id, target_key, owner_id, fencing_token,
       specification_sha256, product_sha256, phase, lease_deadline_at, created_at, updated_at)
      VALUES ('legacy-lease', 'legacy-request', 'legacy-task', 'legacy-run', 'legacy-device', 'legacy-target',
       'legacy-owner', 1, 'spec', 'product', 'recovery_required', '2026-10-12T00:00:00.000Z',
       '2026-10-12T00:00:00.000Z', '2026-10-12T00:00:00.000Z')`).run()

    expect(runDatabaseMigrations(db, file, DATABASE_MIGRATIONS.filter(m => m.id <= migration027.id)).appliedMigrationIds).toEqual(['027-ios-task-execution-lease-bundle-id'])
    expect(db.prepare("SELECT checksum FROM schema_migrations WHERE id = '026-ios-task-execution-leases'").get()).toEqual({ checksum: '4aa2b38fa28d74aad1c345c1c321d26780bd126454cad5b28d5cc57f667a2e61' })
    expect(db.prepare("SELECT checksum FROM schema_migrations WHERE id = '027-ios-task-execution-lease-bundle-id'").get()).toEqual({ checksum: migrationChecksum(migration027) })
    expect(db.prepare("SELECT bundle_id FROM ios_task_execution_leases WHERE lease_id = 'legacy-lease'").get()).toEqual({ bundle_id: '' })

    expect(() => db.prepare("UPDATE ios_task_execution_leases SET bundle_id = 'com.example.changed' WHERE lease_id = 'legacy-lease'").run()).toThrow('identity is immutable')
    db.prepare(`INSERT INTO ios_task_execution_leases
      (lease_id, request_id, task_id, run_id, device_id, bundle_id, target_key, owner_id, fencing_token,
       specification_sha256, product_sha256, phase, lease_deadline_at, created_at, updated_at)
      VALUES ('new-lease', 'new-request', 'new-task', 'new-run', 'new-device', 'com.example.demo', 'new-target',
       'new-owner', 1, 'spec', 'product', 'reserved', '2026-10-12T00:00:00.000Z',
       '2026-10-12T00:00:00.000Z', '2026-10-12T00:00:00.000Z')`).run()
    expect(db.prepare("SELECT bundle_id FROM ios_task_execution_leases WHERE lease_id = 'new-lease'").get()).toEqual({ bundle_id: 'com.example.demo' })
  })
})
