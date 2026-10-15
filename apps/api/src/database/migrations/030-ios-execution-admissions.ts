/** Deliberately NOT registered in migrations/index.ts yet. Rehearse in isolated
 * databases before production activation. Installation authority is not SDK
 * execution authority; the latter requires same-lease post-install evidence. */
export const iosExecutionAdmissionsMigration = `
  CREATE TABLE ios_task_execution_admissions (
    lease_id TEXT PRIMARY KEY REFERENCES ios_task_execution_leases(lease_id),
    check_id TEXT NOT NULL REFERENCES ios_task_device_checks(id),
    stage TEXT NOT NULL CHECK (stage IN ('installation', 'execution')),
    created_at TEXT NOT NULL,
    installation_json TEXT NOT NULL CHECK (json_valid(installation_json)),
    installation_completed_at TEXT,
    confirmed_at TEXT,
    confirmation_json TEXT,
    CHECK ((stage = 'installation' AND confirmed_at IS NULL AND confirmation_json IS NULL)
      OR (stage = 'execution' AND installation_completed_at IS NOT NULL AND confirmed_at IS NOT NULL AND confirmation_json IS NOT NULL
        AND json_valid(confirmation_json)))
  );
  CREATE TRIGGER ios_execution_admission_identity_immutable
    BEFORE UPDATE OF lease_id, check_id, created_at, installation_json ON ios_task_execution_admissions
    BEGIN SELECT RAISE(ABORT, 'installation admission identity is immutable'); END;
  CREATE TRIGGER ios_execution_admission_completion_immutable
    BEFORE UPDATE OF installation_completed_at ON ios_task_execution_admissions
    WHEN OLD.installation_completed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'installation completion is immutable'); END;
  CREATE TRIGGER ios_execution_admission_confirmation_immutable
    BEFORE UPDATE ON ios_task_execution_admissions WHEN OLD.stage = 'execution'
    BEGIN SELECT RAISE(ABORT, 'execution admission is terminal'); END;
  CREATE TRIGGER ios_execution_admission_audit_retained
    BEFORE DELETE ON ios_task_execution_admissions
    BEGIN SELECT RAISE(ABORT, 'execution admission audit is retained'); END;
`
