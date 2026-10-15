/**
 * Standalone Documents imports. Deliberately NOT registered for deployment.
 * Apply only in isolated tests until the trusted host/recovery path is wired.
 * No historical migration is changed. SQL admission is symmetric with probes,
 * execution leases and legacy runs; external Xcode/iMazing are not fenced.
 */
export const iosDemoVideoImportsMigration = `
  CREATE TABLE ios_demo_video_imports (
    import_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    udid_snapshot TEXT NOT NULL,
    target_key TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    original_name TEXT NOT NULL,
    source_path TEXT NOT NULL,
    byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 268435456),
    sha256 TEXT NOT NULL,
    remote_path TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
    phase TEXT NOT NULL CHECK (phase IN (
      'reserved', 'transferring', 'verified', 'releasing', 'completed', 'recovery_required', 'recovery_releasing', 'recovered'
    )),
    deadline_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    failure_code TEXT,
    receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
    idle_proof_json TEXT CHECK (idle_proof_json IS NULL OR json_valid(idle_proof_json)),
    CHECK ((phase IN ('completed', 'recovered')) = (completed_at IS NOT NULL)),
    CHECK (phase NOT IN ('verified', 'releasing', 'completed') OR receipt_json IS NOT NULL),
    CHECK (phase NOT IN ('releasing', 'completed') OR idle_proof_json IS NOT NULL)
  );
  CREATE UNIQUE INDEX ios_demo_video_imports_active_target
    ON ios_demo_video_imports(target_key) WHERE completed_at IS NULL;
  CREATE TABLE ios_demo_video_import_fences (
    target_key TEXT PRIMARY KEY,
    token INTEGER NOT NULL CHECK (token > 0)
  );
  CREATE TABLE ios_demo_video_import_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id TEXT NOT NULL REFERENCES ios_demo_video_imports(import_id),
    phase TEXT NOT NULL,
    created_at TEXT NOT NULL,
    failure_code TEXT
  );
  -- Recovery observations are append-only and separate from the immutable
  -- original release proof. Each retry must persist a NEW fresh observation.
  CREATE TABLE ios_demo_video_import_recovery_proofs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id TEXT NOT NULL REFERENCES ios_demo_video_imports(import_id),
    created_at TEXT NOT NULL,
    proof_json TEXT NOT NULL CHECK (json_valid(proof_json))
  );
  CREATE TRIGGER ios_demo_import_recovery_proof_update_retained BEFORE UPDATE ON ios_demo_video_import_recovery_proofs
    BEGIN SELECT RAISE(ABORT, 'import recovery proofs are immutable'); END;
  CREATE TRIGGER ios_demo_import_recovery_proof_delete_retained BEFORE DELETE ON ios_demo_video_import_recovery_proofs
    BEGIN SELECT RAISE(ABORT, 'import recovery proofs are retained'); END;
  CREATE TRIGGER ios_demo_import_recovery_release_proof BEFORE UPDATE OF phase ON ios_demo_video_imports
    WHEN NEW.phase IN ('recovery_releasing', 'recovered') AND NOT EXISTS (
      SELECT 1 FROM ios_demo_video_import_recovery_proofs WHERE import_id = NEW.import_id
    )
    BEGIN SELECT RAISE(ABORT, 'import recovery proof is required'); END;
  CREATE TRIGGER ios_demo_import_identity_immutable
    BEFORE UPDATE OF import_id, request_id, device_id, udid_snapshot, target_key,
      bundle_id, artifact_id, original_name, source_path, byte_length, sha256,
      remote_path, owner_id, fencing_token, deadline_at, created_at
    ON ios_demo_video_imports
    BEGIN SELECT RAISE(ABORT, 'import identity is immutable'); END;
  CREATE TRIGGER ios_demo_import_terminal_immutable
    BEFORE UPDATE ON ios_demo_video_imports WHEN OLD.completed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'import is terminal'); END;
  CREATE TRIGGER ios_demo_import_receipt_immutable
    BEFORE UPDATE OF receipt_json ON ios_demo_video_imports
    WHEN OLD.receipt_json IS NOT NULL AND NEW.receipt_json IS NOT OLD.receipt_json
    BEGIN SELECT RAISE(ABORT, 'import receipt is immutable'); END;
  CREATE TRIGGER ios_demo_import_idle_proof_immutable
    BEFORE UPDATE OF idle_proof_json ON ios_demo_video_imports
    WHEN OLD.idle_proof_json IS NOT NULL AND NEW.idle_proof_json IS NOT OLD.idle_proof_json
    BEGIN SELECT RAISE(ABORT, 'import idle proof is immutable'); END;
  CREATE TRIGGER ios_demo_import_phase_forward BEFORE UPDATE OF phase ON ios_demo_video_imports
    WHEN OLD.completed_at IS NULL AND NEW.phase <> OLD.phase AND NOT (
      (OLD.phase = 'reserved' AND NEW.phase IN ('transferring', 'recovery_required'))
      OR (OLD.phase = 'transferring' AND NEW.phase IN ('verified', 'recovery_required'))
      OR (OLD.phase = 'verified' AND NEW.phase IN ('releasing', 'recovery_required'))
      OR (OLD.phase = 'releasing' AND NEW.phase IN ('completed', 'recovery_required'))
      OR (OLD.phase = 'recovery_required' AND NEW.phase = 'recovery_releasing')
      OR (OLD.phase = 'recovery_releasing' AND NEW.phase IN ('recovered', 'recovery_required')))
    BEGIN SELECT RAISE(ABORT, 'import phase transition is invalid'); END;
  CREATE TRIGGER ios_demo_import_audit_retained BEFORE DELETE ON ios_demo_video_imports
    BEGIN SELECT RAISE(ABORT, 'import audit is retained'); END;
  CREATE TRIGGER ios_demo_import_event_update_retained BEFORE UPDATE ON ios_demo_video_import_events
    BEGIN SELECT RAISE(ABORT, 'import events are immutable'); END;
  CREATE TRIGGER ios_demo_import_event_delete_retained BEFORE DELETE ON ios_demo_video_import_events
    BEGIN SELECT RAISE(ABORT, 'import events are retained'); END;

  CREATE TRIGGER ios_demo_import_admission BEFORE INSERT ON ios_demo_video_imports
    WHEN EXISTS (SELECT 1 FROM ios_device_probe_reservations WHERE target_key = NEW.target_key)
      OR EXISTS (SELECT 1 FROM ios_task_execution_leases WHERE target_key = NEW.target_key AND released_at IS NULL)
      OR EXISTS (SELECT 1 FROM device_runs r JOIN tasks t ON t.id = r.task_id
        JOIN devices d ON d.id = r.device_id
        WHERE UPPER(d.serial) = UPPER(NEW.udid_snapshot)
          AND r.status IN ('queued', 'running') AND t.status IN ('queued', 'running'))
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_IMPORT_DEVICE_BUSY'); END;

  ${(['INSERT', 'UPDATE'] as const).map(operation => `
  CREATE TRIGGER ios_demo_import_probe_${operation.toLowerCase()} BEFORE ${operation} ON ios_device_probe_reservations
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE target_key = NEW.target_key AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_IMPORT_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_import_execution_${operation.toLowerCase()} BEFORE ${operation} ON ios_task_execution_leases
    WHEN NEW.released_at IS NULL AND EXISTS (
      SELECT 1 FROM ios_demo_video_imports WHERE target_key = NEW.target_key AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_IMPORT_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_import_run_${operation.toLowerCase()} BEFORE ${operation} ON device_runs
    WHEN NEW.status IN ('queued', 'running') AND EXISTS (
      SELECT 1 FROM ios_demo_video_imports i JOIN devices d ON UPPER(d.serial) = UPPER(i.udid_snapshot)
        JOIN tasks t ON t.id = NEW.task_id
      WHERE d.id = NEW.device_id AND i.completed_at IS NULL AND t.status IN ('queued', 'running'))
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_IMPORT_DEVICE_BUSY'); END;
  `).join('\n')}
  CREATE TRIGGER ios_demo_import_task_activation BEFORE UPDATE OF status ON tasks
    WHEN NEW.status IN ('queued', 'running') AND EXISTS (
      SELECT 1 FROM device_runs r JOIN devices d ON d.id = r.device_id
        JOIN ios_demo_video_imports i ON UPPER(i.udid_snapshot) = UPPER(d.serial)
      WHERE r.task_id = NEW.id AND r.status IN ('queued', 'running') AND i.completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'IOS_DEMO_IMPORT_DEVICE_BUSY'); END;
  CREATE TRIGGER ios_demo_import_device_identity BEFORE UPDATE OF id, serial, platform ON devices
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE completed_at IS NULL
      AND (device_id = OLD.id OR UPPER(udid_snapshot) = UPPER(OLD.serial) OR UPPER(udid_snapshot) = UPPER(NEW.serial)))
    BEGIN SELECT RAISE(ABORT, 'active import device identity is retained'); END;
  CREATE TRIGGER ios_demo_import_device_delete BEFORE DELETE ON devices
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE completed_at IS NULL
      AND (device_id = OLD.id OR UPPER(udid_snapshot) = UPPER(OLD.serial)))
    BEGIN SELECT RAISE(ABORT, 'active import device is retained'); END;
  CREATE TRIGGER ios_demo_import_source_update BEFORE UPDATE OF id, kind, original_name, mime_type, storage_path, size_bytes, sha256 ON artifacts
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE artifact_id = OLD.id AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'active import source is retained'); END;
  CREATE TRIGGER ios_demo_import_source_delete BEFORE DELETE ON artifacts
    WHEN EXISTS (SELECT 1 FROM ios_demo_video_imports WHERE artifact_id = OLD.id AND completed_at IS NULL)
    BEGIN SELECT RAISE(ABORT, 'active import source is retained'); END;
`
