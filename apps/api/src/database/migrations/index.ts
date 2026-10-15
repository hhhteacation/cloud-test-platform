import { iosXcodeOutputArtifactsMigration } from './029-ios-xcode-output-artifacts.js'
import { iosXcodeResultReceiptsMigration } from './028-ios-xcode-result-receipts.js'
import { iosTaskDeviceChecksMigration } from './025-ios-task-device-checks.js'
import { iosTaskExecutionLeasesMigration } from './026-ios-task-execution-leases.js'
import { iosTaskExecutionLeaseBundleIdMigration } from './027-ios-task-execution-lease-bundle-id.js'
import { iosXcodeTaskPromotionMigration } from './023-ios-xcode-task-promotion.js'
import { iosXcodeExecutionGuardsMigration } from './024-ios-xcode-execution-guards.js'
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { initialSchemaSql } from "./001-initial-schema.js";
import { compatibilityColumns } from "./002-compatibility-columns.js";
import { deviceEndpointsMigration } from "./003-device-endpoints.js";
import { taskExecutionEndpointColumns } from "./004-task-execution-endpoint-columns.js";
import { structuredExecutionFailureColumns } from "./005-structured-execution-failure.js";
import { networkConnectionOperationsMigration } from "./006-network-connection-operations.js";
import {
  preserveNetworkConnectionSnapshots,
  preserveNetworkConnectionSnapshotsMigration,
} from "./007-preserve-network-connection-snapshots.js";
import { taskVideosMigration } from "./008-task-videos.js";
import {
  migrateVideoRunResults,
  videoRunResultsDefinition,
} from "./009-video-run-results.js";
// 010/011 已应用到生产库（checksum 必须与 schema_migrations 一致），不可改名。
import { executionTimelineMigration } from "./010-execution-timeline.js";
import { taskIdempotencyMigration } from "./011-task-idempotency.js";
import { deviceConnectionControlMigration } from "./012-device-connection-control.js";
import {
  addAttemptConnectionSnapshot,
  attemptConnectionSnapshotDefinition,
} from "./013-attempt-connection-snapshot.js";
import { networkTransportMetadataMigration } from "./014-network-transport-metadata.js";
import { multipleNetworkEndpointsMigration } from "./015-multiple-network-endpoints.js";
import {
  endpointLogicalIdentityMigration,
  migrateEndpointLogicalIdentity,
} from "./016-endpoint-logical-identity.js";
import { endpointHealthColumns } from "./017-endpoint-health.js";
import { endpointObservationFreshnessColumns } from "./018-endpoint-observation-freshness.js";
import {
  networkConnectionOperationTransportSnapshotColumns,
} from "./019-network-connection-operation-transport-snapshot.js";
import { iosXcodeProjectMigration } from "./020-ios-xcode-project.js";
import { iosXcodeBuildsMigration } from "./022-ios-xcode-builds.js";
import { iosXcodePreparationsMigration } from "./021-ios-xcode-preparations.js";

export interface DatabaseMigration {
  id: string;
  definition: unknown;
  up(db: DatabaseSync): void;
  /**
   * Table-rebuild migrations must disable FK actions before BEGIN so dropping
   * the parent table does not null/delete historical child references.
   */
  foreignKeysOffDuringMigration?: boolean;
}

function ensureColumns(
  db: DatabaseSync,
  table: string,
  columns: readonly (readonly [string, string])[],
) {
  const existing = new Set(
    (
      db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    ).map((column) => column.name),
  );
  for (const [name, definition] of columns) {
    if (!existing.has(name))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

export const DATABASE_MIGRATIONS: DatabaseMigration[] = [
  {
    id: "001-initial-schema",
    definition: initialSchemaSql,
    up: (db) => db.exec(initialSchemaSql),
  },
  {
    id: "002-compatibility-columns",
    definition: compatibilityColumns,
    up: (db) => {
      for (const [table, columns] of Object.entries(compatibilityColumns))
        ensureColumns(db, table, columns);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS devices_serial_unique
        ON devices(serial)
        WHERE serial IS NOT NULL AND serial <> '';
      `);
    },
  },
  {
    id: "003-device-endpoints",
    definition: deviceEndpointsMigration,
    up: (db) => {
      ensureColumns(db, "tasks", [
        ["connection_mode", "TEXT NOT NULL DEFAULT 'auto'"],
      ]);
      ensureColumns(db, "device_runs", [
        ["endpoint_id", "TEXT"],
        ["connection_kind", "TEXT"],
        ["adb_serial", "TEXT"],
      ]);
      db.exec(deviceEndpointsMigration);
      const timestamp = new Date().toISOString();
      db.prepare(
        `
        INSERT OR IGNORE INTO device_endpoints
          (id, device_id, kind, adb_serial, status, last_seen_at, created_at, updated_at)
        SELECT 'endpoint-usb-' || id, id, 'usb', serial,
               CASE WHEN last_seen_at IS NULL THEN 'unknown' ELSE 'online' END,
               last_seen_at, COALESCE(registered_at, ?), ?
        FROM devices
        WHERE serial IS NOT NULL AND trim(serial) <> ''
      `,
      ).run(timestamp, timestamp);
    },
  },
  {
    id: "004-task-execution-endpoint-columns",
    definition: taskExecutionEndpointColumns,
    up: (db) => {
      for (const [table, columns] of Object.entries(
        taskExecutionEndpointColumns,
      )) {
        ensureColumns(db, table, columns);
      }
    },
  },
  {
    id: "005-structured-execution-failure",
    definition: structuredExecutionFailureColumns,
    up: (db) => {
      for (const [table, columns] of Object.entries(
        structuredExecutionFailureColumns,
      )) {
        ensureColumns(db, table, columns);
      }
    },
  },
  {
    id: "006-network-connection-operations",
    definition: networkConnectionOperationsMigration,
    up: (db) => db.exec(networkConnectionOperationsMigration),
  },
  {
    id: "007-preserve-network-connection-snapshots",
    definition: preserveNetworkConnectionSnapshotsMigration,
    up: preserveNetworkConnectionSnapshots,
  },
  {
    id: "008-task-videos",
    definition: taskVideosMigration,
    up: (db) => db.exec(taskVideosMigration),
  },
  {
    id: "009-video-run-results",
    definition: videoRunResultsDefinition,
    up: migrateVideoRunResults,
  },
  {
    id: "010-execution-timeline",
    definition: executionTimelineMigration,
    up: (db) => {
      ensureColumns(db, "device_runs", executionTimelineMigration.deviceRuns);
      ensureColumns(
        db,
        "video_run_attempts",
        executionTimelineMigration.videoRunAttempts,
      );
    },
  },
  {
    id: "011-task-idempotency",
    definition: taskIdempotencyMigration,
    up: (db) => db.exec(taskIdempotencyMigration),
  },
  {
    id: "012-device-connection-control",
    definition: deviceConnectionControlMigration,
    up: (db) => db.exec(deviceConnectionControlMigration),
  },
  {
    id: "013-attempt-connection-snapshot",
    definition: attemptConnectionSnapshotDefinition,
    up: addAttemptConnectionSnapshot,
  },
  {
    id: "014-network-transport-metadata",
    definition: networkTransportMetadataMigration,
    up: (db) =>
      ensureColumns(
        db,
        "device_endpoints",
        Object.entries(networkTransportMetadataMigration),
      ),
  },
  {
    id: "015-multiple-network-endpoints",
    definition: multipleNetworkEndpointsMigration,
    up: (db) => db.exec(multipleNetworkEndpointsMigration),
    foreignKeysOffDuringMigration: true,
  },
  {
    id: "016-endpoint-logical-identity",
    definition: endpointLogicalIdentityMigration,
    up: migrateEndpointLogicalIdentity,
    foreignKeysOffDuringMigration: true,
  },
  {
    id: "017-endpoint-health",
    definition: endpointHealthColumns,
    up: (db) =>
      ensureColumns(
        db,
        "device_endpoints",
        Object.entries(endpointHealthColumns),
      ),
  },
  {
    id: "018-endpoint-observation-freshness",
    definition: endpointObservationFreshnessColumns,
    up: (db) =>
      ensureColumns(
        db,
        "device_endpoints",
        Object.entries(endpointObservationFreshnessColumns),
      ),
  },
  {
    id: "019-network-connection-operation-transport-snapshot",
    definition: networkConnectionOperationTransportSnapshotColumns,
    up: (db) =>
      ensureColumns(
        db,
        "network_connection_operation_items",
        Object.entries(networkConnectionOperationTransportSnapshotColumns),
      ),
  },
  {
    id: "020-ios-xcode-project",
    definition: iosXcodeProjectMigration,
    up: (db) => db.exec(iosXcodeProjectMigration),
  },
  {
    id: "021-ios-xcode-preparations",
    definition: iosXcodePreparationsMigration,
    up: (db) => db.exec(iosXcodePreparationsMigration),
  },

  {
    id: "022-ios-xcode-builds",
    definition: iosXcodeBuildsMigration,
    up: (db) => db.exec(iosXcodeBuildsMigration),
  },
  { id: '023-ios-xcode-task-promotion', definition: iosXcodeTaskPromotionMigration, up: db => db.exec(iosXcodeTaskPromotionMigration) },
  { id: '024-ios-xcode-execution-guards', definition: iosXcodeExecutionGuardsMigration, up: db => db.exec(iosXcodeExecutionGuardsMigration) },
  { id: '025-ios-task-device-checks', definition: iosTaskDeviceChecksMigration, up: db => db.exec(iosTaskDeviceChecksMigration) },
  { id: '026-ios-task-execution-leases', definition: iosTaskExecutionLeasesMigration, up: db => db.exec(iosTaskExecutionLeasesMigration) },
  { id: '027-ios-task-execution-lease-bundle-id', definition: iosTaskExecutionLeaseBundleIdMigration, up: db => db.exec(iosTaskExecutionLeaseBundleIdMigration) },
  { id: '028-ios-xcode-result-receipts', definition: iosXcodeResultReceiptsMigration, up: db => db.exec(iosXcodeResultReceiptsMigration) },
  { id: '029-ios-xcode-output-artifacts', definition: iosXcodeOutputArtifactsMigration, up: db => db.exec(iosXcodeOutputArtifactsMigration) },
];

export function migrationChecksum(migration: DatabaseMigration) {
  return createHash("sha256")
    .update(
      JSON.stringify({ id: migration.id, definition: migration.definition }),
    )
    .digest("hex");
}

function quoteSqliteString(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function backupBeforeMigration(db: DatabaseSync, databasePath: string) {
  if (!existsSync(databasePath) || statSync(databasePath).size === 0)
    return undefined;
  const directory = path.join(path.dirname(databasePath), "backups", "schema");
  mkdirSync(directory, { recursive: true });
  const timestamp = new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replaceAll(".", "-");
  const backupPath = path.join(
    directory,
    `before-migration-${timestamp}.sqlite`,
  );
  db.exec(`VACUUM INTO ${quoteSqliteString(backupPath)}`);
  return backupPath;
}

export function runDatabaseMigrations(
  db: DatabaseSync,
  databasePath: string,
  migrations: DatabaseMigration[] = DATABASE_MIGRATIONS,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Map(
    (
      db
        .prepare("SELECT id, checksum FROM schema_migrations ORDER BY id")
        .all() as Array<{ id: string; checksum: string }>
    ).map((row) => [row.id, row.checksum]),
  );

  for (const migration of migrations) {
    const expected = migrationChecksum(migration);
    const existing = applied.get(migration.id);
    if (existing && existing !== expected) {
      throw new Error(
        `数据库迁移 ${migration.id} 的 checksum 已变化，禁止继续启动`,
      );
    }
  }

  const pending = migrations.filter((migration) => !applied.has(migration.id));
  const backupPath =
    pending.length > 0 ? backupBeforeMigration(db, databasePath) : undefined;
  for (const migration of pending) {
    const foreignKeysOff = migration.foreignKeysOffDuringMigration === true;
    if (foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      if (foreignKeysOff) {
        const violations = db.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) {
          throw new Error(
            `外键检查失败：${JSON.stringify(violations.slice(0, 20))}`,
          );
        }
      }
      db.prepare(
        "INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)",
      ).run(
        migration.id,
        migrationChecksum(migration),
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `数据库迁移 ${migration.id} 失败${backupPath ? `，迁移前备份：${backupPath}` : ""}：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (foreignKeysOff) db.exec("PRAGMA foreign_keys = ON");
    }
  }
  return {
    appliedMigrationIds: pending.map((migration) => migration.id),
    backupPath,
  };
}
