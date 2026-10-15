/** Add result evidence without opening the 024 execution activation gate. */
export const iosXcodeResultReceiptsMigration = `
  CREATE TABLE ios_xcode_result_sessions (
    lease_id TEXT PRIMARY KEY REFERENCES ios_task_execution_leases(lease_id),
    attempt_id TEXT NOT NULL UNIQUE,
    manifest_sha256 TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    video_attempts_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finalized_at TEXT
  );
  CREATE TABLE ios_xcode_result_receipts (
    lease_id TEXT NOT NULL REFERENCES ios_xcode_result_sessions(lease_id),
    task_video_id TEXT NOT NULL REFERENCES task_videos(id),
    outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed')),
    error_code TEXT,
    result_sha256 TEXT NOT NULL,
    result_base64 TEXT NOT NULL,
    completion_base64 TEXT NOT NULL,
    output_observation_json TEXT,
    accepted_at TEXT NOT NULL,
    PRIMARY KEY (lease_id, task_video_id)
  );
  CREATE TRIGGER ios_xcode_result_session_identity_immutable
    BEFORE UPDATE OF lease_id, attempt_id, manifest_sha256, manifest_json, video_attempts_json, created_at
    ON ios_xcode_result_sessions
    BEGIN SELECT RAISE(ABORT, 'result session identity is immutable'); END;
  CREATE TRIGGER ios_xcode_result_session_terminal_immutable BEFORE UPDATE ON ios_xcode_result_sessions
    WHEN OLD.finalized_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'result session is terminal'); END;
  CREATE TRIGGER ios_xcode_result_session_audit_retained BEFORE DELETE ON ios_xcode_result_sessions
    BEGIN SELECT RAISE(ABORT, 'result session audit is retained'); END;
  CREATE TRIGGER ios_xcode_result_receipt_immutable BEFORE UPDATE ON ios_xcode_result_receipts
    BEGIN SELECT RAISE(ABORT, 'result receipt is immutable'); END;
  CREATE TRIGGER ios_xcode_result_receipt_audit_retained BEFORE DELETE ON ios_xcode_result_receipts
    BEGIN SELECT RAISE(ABORT, 'result receipt audit is retained'); END;
`;
