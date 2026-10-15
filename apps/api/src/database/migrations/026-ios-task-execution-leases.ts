/**
 * Durable execution ownership for formal iOS Xcode tasks.
 *
 * This is intentionally separate from the short-lived device-probe reservation
 * introduced in 025. An execution lease is held across install, AFC transfer,
 * launch, SDK execution, result collection and physical cleanup. Expiry or a
 * process restart never makes the device available automatically.
 */
export const iosTaskExecutionLeasesMigration = `
  CREATE TABLE ios_task_execution_leases (
    lease_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    target_key TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
    specification_sha256 TEXT NOT NULL,
    product_sha256 TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN (
      'reserved', 'installing', 'transferring', 'launching',
      'executing', 'collecting', 'releasing', 'recovery_required',
      'released'
    )),
    lease_deadline_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    released_at TEXT,
    recovery_required INTEGER NOT NULL DEFAULT 0 CHECK (recovery_required IN (0, 1)),
    failure_code TEXT
  );
  CREATE UNIQUE INDEX ios_task_execution_leases_active_target
    ON ios_task_execution_leases(target_key) WHERE released_at IS NULL;
  CREATE INDEX ios_task_execution_leases_task
    ON ios_task_execution_leases(task_id, created_at DESC, lease_id DESC);
  CREATE TABLE ios_task_execution_lease_fences (
    target_key TEXT PRIMARY KEY,
    token INTEGER NOT NULL CHECK (token > 0)
  );
  CREATE TABLE ios_task_execution_lease_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    lease_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN (
      'acquired', 'renewed', 'phase_changed', 'recovery_required', 'released'
    )),
    phase TEXT NOT NULL,
    created_at TEXT NOT NULL,
    detail TEXT
  );
  CREATE TRIGGER ios_task_execution_lease_identity_immutable
    BEFORE UPDATE OF lease_id, request_id, task_id, run_id, device_id, target_key,
      owner_id, fencing_token, specification_sha256, product_sha256, created_at
    ON ios_task_execution_leases
    BEGIN SELECT RAISE(ABORT, 'execution lease identity is immutable'); END;
  CREATE TRIGGER ios_task_execution_lease_terminal_immutable
    BEFORE UPDATE ON ios_task_execution_leases
    WHEN OLD.released_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'execution lease is terminal'); END;
  CREATE TRIGGER ios_task_execution_lease_audit_retained
    BEFORE DELETE ON ios_task_execution_leases
    BEGIN SELECT RAISE(ABORT, 'execution lease audit is retained'); END;
  CREATE TRIGGER ios_task_execution_lease_event_audit_retained
    BEFORE DELETE ON ios_task_execution_lease_events
    BEGIN SELECT RAISE(ABORT, 'execution lease events are retained'); END;
`;