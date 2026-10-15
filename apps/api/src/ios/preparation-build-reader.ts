import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DATABASE_MIGRATIONS, migrationChecksum } from '../database/migrations/index.js'
import { ArtifactStore } from '../database/stores/artifact-store.js'
import { DeviceStore } from '../database/stores/device-store.js'
import { IosXcodePreparationStore } from '../database/stores/ios-xcode-preparation-store.js'
import { checkedRoot } from './xcode-inputs.js'

/** Administrator build CLI: read-only existing schema, no migrations, seed, recovery or scheduler. */
export async function openReadOnlyPreparationDatabase(databasePath: string) {
  if (!path.isAbsolute(databasePath)) throw new Error('An explicit absolute preparation database path is required.')
  await checkedRoot(path.dirname(databasePath))
  const stat = await lstat(databasePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe preparation database file.')
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON')
    const applied = new Map((db.prepare('SELECT id, checksum FROM schema_migrations').all() as { id: string; checksum: string }[]).map(row => [row.id, row.checksum]))
    if (applied.size !== DATABASE_MIGRATIONS.length) throw new Error('Preparation schema is missing or newer; the build CLI will never apply migrations.')
    for (const migration of DATABASE_MIGRATIONS) {
      if (applied.get(migration.id) !== migrationChecksum(migration)) throw new Error('Preparation schema is missing or changed; the build CLI will never apply migrations.')
    }
    const artifacts = new ArtifactStore(db), devices = new DeviceStore(db)
    return {
      preparations: new IosXcodePreparationStore(db),
      catalogDatabase: {
        getArtifact: (id: string) => artifacts.get(id), listVideoArtifacts: () => artifacts.listVideos(),
        getDevice: (id: string) => devices.get(id), listDevices: () => devices.list(),
      },
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}
