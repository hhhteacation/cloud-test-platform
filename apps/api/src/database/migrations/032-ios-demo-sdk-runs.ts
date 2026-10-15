/** Raw Demo acceptance runs, NOT formal manifest-based SDK tasks.
 * Explicit deployment only: do not register in normal startup migrations.
 * Requires 031. SQL occupancy survives failures, deadlines and process restarts.
 */
export const iosDemoSdkRunsMigration = `
  CREATE TABLE ios_demo_sdk_runs (
    run_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    import_id TEXT NOT NULL REFERENCES ios_demo_video_imports(import_id),
    device_id TEXT NOT NULL,
    udid_snapshot TEXT NOT NULL,
    target_key TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    application_json TEXT NOT NULL CHECK (json_valid(application_json)),
    input_path TEXT NOT NULL,
    input_bytes INTEGER NOT NULL CHECK (input_bytes BETWEEN 1 AND 268435456),
    input_sha256 TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
    phase TEXT NOT NULL CHECK (phase IN (
      'reserved', 'launch_requested', 'running', 'waiting_for_exit',
      'releasing', 'completed', 'recovery_required'
    )),
    deadline_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    failure_code TEXT,
    process_id INTEGER CHECK (process_id BETWEEN 1 AND 2147483647),
    evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json)),
    idle_proof_json TEXT CHECK (idle_proof_json IS NULL OR json_valid(idle_proof_json)),
    CHECK ((phase = 'completed') = (completed_at IS NOT NULL)),
    CHECK (phase NOT IN ('running', 'waiting_for_exit', 'releasing', 'completed') OR process_id IS NOT NULL),
    CHECK (phase NOT IN ('waiting_for_exit', 'releasing', 'completed') OR evidence_json IS NOT NULL),
    CHECK (phase NOT IN ('releasing', 'completed') OR idle_proof_json IS NOT NULL)
  );
  CREATE UNIQUE INDEX ios_demo_sdk_runs_active_target ON ios_demo_sdk_runs(target_key) WHERE completed_at IS NULL;
  CREATE TABLE ios_demo_sdk_run_fences (
    target_key TEXT PRIMARY KEY,
    token INTEGER NOT NULL CHECK (token > 0)
  );
  CREATE TABLE ios_demo_sdk_run_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES ios_demo_sdk_runs(run_id),
    phase TEXT NOT NULL,
    created_at TEXT NOT NULL,
    failure_code TEXT
  );
  CREATE TRIGGER ios_demo_sdk_run_identity BEFORE UPDATE OF run_id, request_id, import_id,
    device_id, udid_snapshot, target_key, bundle_id, application_json,
    input_path, input_bytes, input_sha256, owner_id, fencing_token, deadline_at, created_at
    ON ios_demo_sdk_runs
    BEGIN SELECT RAISE(ABORT, 'raw Demo run identity is immutable'); END;
  CREATE TRIGGER ios_demo_sdk_run_terminal BEFORE UPDATE ON ios_demo_sdk_runs WHEN OLD.completed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'raw Demo run is terminal'); END;
  CREATE TRIGGER ios_demo_sdk_run_pid BEFORE UPDATE OF process_id ON ios_demo_sdk_runs
    WHEN OLD.process_id IS NOT NULL AND NEW.process_id IS NOT OLD.process_id
    BEGIN SELECT RAISE(ABORT, 'raw Demo process identity is immutable'); END;
  CREATE TRIGGER ios_demo_sdk_run_evidence BEFORE UPDATE OF evidence_json ON ios_demo_sdk_runs
    WHEN OLD.evidence_json IS NOT NULL AND NEW.evidence_json IS NOT OLD.evidence_json
    BEGIN SELECT RAISE(ABORT, 'raw Demo evidence is immutable'); END;
  CREATE TRIGGER ios_demo_sdk_run_idle BEFORE UPDATE OF idle_proof_json ON ios_demo_sdk_runs
    WHEN OLD.idle_proof_json IS NOT NULL AND NEW.idle_proof_json IS NOT OLD.idle_proof_json
    BEGIN SELECT RAISE(ABORT, 'raw Demo idle proof is immutable'); END;
  CREATE TRIGGER ios_demo_sdk_run_phase BEFORE UPDATE OF phase ON ios_demo_sdk_runs
    WHEN NEW.phase <> OLD.phase AND NOT (
      (OLD.phase = 'reserved' AND NEW.phase IN ('launch_requested', 'recovery_required'))
      OR (OLD.phase = 'launch_requested' AND NEW.phase IN ('running', 'recovery_required'))
      OR (OLD.phase = 'running' AND NEW.phase IN ('waiting_for_exit', 'recovery_required'))
      OR (OLD.phase = 'waiting_for_exit' AND NEW.phase IN ('releasing', 'recovery_required'))
      OR (OLD.phase = 'releasing' AND NEW.phase IN ('completed', 'recovery_required')))
    BEGIN SELECT RAISE(ABORT, 'raw Demo run phase transition is invalid'); END;
  CREATE TRIGGER ios_demo_sdk_run_retained BEFORE DELETE ON ios_demo_sdk_runs
    BEGIN SELECT RAISE(ABORT, 'raw Demo run is retained'); END;
  CREATE TRIGGER ios_demo_sdk_event_update BEFORE UPDATE ON ios_demo_sdk_run_events
    BEGIN SELECT RAISE(ABORT, 'raw Demo events are immutable'); END;
  CREATE TRIGGER ios_demo_sdk_event_delete BEFORE DELETE ON ios_demo_sdk_run_events
    BEGIN SELECT RAISE(ABORT, 'raw Demo events are retained'); END;

  CREATE TRIGGER ios_demo_sdk_run_import BEFORE INSERT ON ios_demo_sdk_runs
    WHEN NOT EXISTS (SELECT 1 FROM ios_demo_video_imports i WHERE i.import_id = NEW.import_id
      AND i.phase = 'completed' AND i.completed_at IS NOT NULL AND i.receipt_json IS NOT NULL
      AND i.device_id = NEW.device_id AND i.udid_snapshot = NEW.udid_snapshot
      AND i.target_key = NEW.target_key AND i.bundle_id = NEW.bundle_id
      AND i.remote_path = NEW.input_path AND i.byte_length = NEW.input_bytes AND i.sha256 = NEW.input_sha256)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_IMPORT_NOT_VERIFIED'); END;
  CREATE TRIGGER ios_demo_sdk_run_admission BEFORE INSERT ON ios_demo_sdk_runs
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE target_key = NEW.target_key AND completed_at IS NULL)
      OR EXISTS (SELECT 1 FROM ios_device_probe_reservations WHERE target_key = NEW.target_key)
      OR EXISTS (SELECT 1 FROM ios_task_execution_leases WHERE target_key = NEW.target_key AND released_at IS NULL)
      OR EXISTS (SELECT 1 FROM device_runs r JOIN tasks t ON t.id = r.task_id JOIN devices d ON d.id = r.device_id
        WHERE UPPER(d.serial) = UPPER(NEW.udid_snapshot) AND r.status IN ('queued', 'running') AND t.status IN ('queued', 'running'))
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;

  CREATE TRIGGER ios_demo_sdk_run_import_admission BEFORE INSERT ON ios_demo_video_imports
    WHEN EXISTS (SELECT 1 FROM ios_demo_sdk_runs WHERE target_key = NEW.target_key AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;
  ${(['INSERT', 'UPDATE'] as const).map(operation => `
  CREATE TRIGGER ios_demo_sdk_probe_${operation.toLowerCase()} BEFORE ${operation} ON ios_device_probe_reservations
    WHEN EXISTS (SELECT 1 FROM ios_demo_sdk_runs WHERE target_key = NEW.target_key AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_sdk_execution_${operation.toLowerCase()} BEFORE ${operation} ON ios_task_execution_leases
    WHEN NEW.released_at IS NULL AND EXISTS (SELECT 1 FROM ios_demo_sdk_runs WHERE target_key = NEW.target_key AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_sdk_legacy_run_${operation.toLowerCase()} BEFORE ${operation} ON device_runs
    WHEN NEW.status IN ('queued', 'running') AND EXISTS (
      SELECT 1 FROM ios_demo_sdk_runs s JOIN devices d ON UPPER(d.serial) = UPPER(s.udid_snapshot)
        JOIN tasks t ON t.id = NEW.task_id
      WHERE d.id = NEW.device_id AND s.completed_at IS NULL AND t.status IN ('queued', 'running'))
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;
  `).join('\n')}
  CREATE TRIGGER ios_demo_sdk_task_activation BEFORE UPDATE OF status ON tasks
    WHEN NEW.status IN ('queued', 'running') AND EXISTS (
      SELECT 1 FROM device_runs r JOIN devices d ON d.id = r.device_id
        JOIN ios_demo_sdk_runs s ON UPPER(s.udid_snapshot) = UPPER(d.serial)
      WHERE r.task_id = NEW.id AND r.status IN ('queued', 'running') AND s.completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_RUN_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_sdk_device_identity BEFORE UPDATE OF id, serial, platform ON devices
    WHEN EXISTS (SELECT 1 FROM ios_demo_sdk_runs WHERE completed_at IS NULL AND (
      device_id = OLD.id OR UPPER(udid_snapshot) = UPPER(OLD.serial) OR UPPER(udid_snapshot) = UPPER(NEW.serial)))
    BEGIN SELECT RAISE(ABORT, 'active raw Demo device identity is retained'); END;
  CREATE TRIGGER ios_demo_sdk_device_delete BEFORE DELETE ON devices
    WHEN EXISTS (SELECT 1 FROM ios_demo_sdk_runs WHERE completed_at IS NULL AND (
      device_id = OLD.id OR UPPER(udid_snapshot) = UPPER(OLD.serial)))
    BEGIN SELECT RAISE(ABORT, 'active raw Demo device is retained'); END;
`
