/** Additive, durable platform build stage. Does not grant device execution or alter historical migrations. */
export const iosXcodeBuildsMigration = `
  CREATE TABLE ios_xcode_builds (
    id TEXT PRIMARY KEY,
    preparation_id TEXT NOT NULL REFERENCES ios_xcode_preparations(id),
    request_id TEXT NOT NULL UNIQUE,
    specification_sha256 TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'cancel_requested', 'accepted', 'blocked', 'cancelled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    failure_code TEXT,
    private_result_json TEXT
  );
  CREATE UNIQUE INDEX ios_xcode_builds_single_active ON ios_xcode_builds((1))
    WHERE status IN ('queued', 'running', 'cancel_requested');
  CREATE INDEX ios_xcode_builds_preparation ON ios_xcode_builds(preparation_id, created_at DESC, id DESC);

  CREATE TABLE ios_xcode_build_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    build_id TEXT NOT NULL REFERENCES ios_xcode_builds(id),
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TRIGGER ios_xcode_build_snapshot_immutable
    BEFORE UPDATE OF id, preparation_id, request_id, specification_sha256, created_at ON ios_xcode_builds
    BEGIN SELECT RAISE(ABORT, 'build snapshot is immutable'); END;
  CREATE TRIGGER ios_xcode_build_terminal
    BEFORE UPDATE ON ios_xcode_builds WHEN OLD.status IN ('accepted', 'blocked', 'cancelled')
    BEGIN SELECT RAISE(ABORT, 'build outcome is terminal'); END;
`;
