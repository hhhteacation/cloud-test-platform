/** Additive preparation admission only. No changes to historical tasks or device lanes. */
export const iosXcodePreparationsMigration = `
  CREATE TABLE ios_xcode_preparations (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_sha256 TEXT NOT NULL,
    specification_sha256 TEXT NOT NULL,
    specification_json TEXT NOT NULL,
    blockers_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('awaiting_execution_gates', 'cancelled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE ios_xcode_preparation_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    preparation_id TEXT NOT NULL REFERENCES ios_xcode_preparations(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL CHECK (event_type IN ('configuration_accepted', 'preparation_cancelled')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX ios_xcode_preparations_created ON ios_xcode_preparations(created_at DESC, id DESC);
  CREATE TRIGGER ios_xcode_preparation_snapshot_immutable
  BEFORE UPDATE OF id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, created_at
  ON ios_xcode_preparations
  BEGIN SELECT RAISE(ABORT, 'preparation snapshot is immutable'); END;
  CREATE TRIGGER ios_xcode_preparation_cancel_terminal
  BEFORE UPDATE OF status ON ios_xcode_preparations
  WHEN OLD.status = 'cancelled' AND NEW.status <> 'cancelled'
  BEGIN SELECT RAISE(ABORT, 'cancelled preparation is terminal'); END;
`;
