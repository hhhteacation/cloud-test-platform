/** Formal task observation reservations; does not relax 024 execution guards. */
export const iosTaskDeviceChecksMigration = `
  CREATE TABLE ios_task_device_checks (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    target_key TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
    specification_sha256 TEXT NOT NULL,
    product_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('checking', 'observed', 'blocked', 'cancelled')),
    created_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    finished_at TEXT,
    failure_code TEXT,
    observation_json TEXT
  );
  CREATE INDEX ios_task_device_checks_history ON ios_task_device_checks(task_id, created_at);
  CREATE TABLE ios_device_probe_fences (
    target_key TEXT PRIMARY KEY,
    token INTEGER NOT NULL CHECK (token > 0)
  );
  CREATE TABLE ios_device_probe_reservations (
    target_key TEXT PRIMARY KEY,
    check_id TEXT NOT NULL UNIQUE REFERENCES ios_task_device_checks(id),
    owner_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
    deadline_at TEXT NOT NULL
  );
  CREATE TRIGGER ios_task_device_check_identity_immutable
    BEFORE UPDATE OF id, request_id, task_id, device_id, target_key, owner_id, fencing_token,
      specification_sha256, product_sha256, created_at, deadline_at ON ios_task_device_checks
    BEGIN SELECT RAISE(ABORT, 'device check identity is immutable'); END;
  CREATE TRIGGER ios_task_device_check_terminal_immutable BEFORE UPDATE ON ios_task_device_checks
    WHEN OLD.status <> 'checking'
    BEGIN SELECT RAISE(ABORT, 'device check is terminal'); END;
  CREATE TRIGGER ios_task_device_check_audit_retained BEFORE DELETE ON ios_task_device_checks
    BEGIN SELECT RAISE(ABORT, 'device check audit is retained'); END;
`;
