/** Register accepted .app directories without impersonating an uploaded IPA; keep promotion tombstones. */
export const iosXcodeTaskPromotionMigration = `
  CREATE TABLE ios_xcode_products (
    build_id TEXT PRIMARY KEY REFERENCES ios_xcode_builds(id),
    artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(id),
    product_sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TRIGGER ios_xcode_product_immutable BEFORE UPDATE ON ios_xcode_products
    BEGIN SELECT RAISE(ABORT, 'accepted product is immutable'); END;
  CREATE TABLE ios_xcode_task_promotions (
    preparation_id TEXT PRIMARY KEY REFERENCES ios_xcode_preparations(id),
    build_id TEXT NOT NULL UNIQUE REFERENCES ios_xcode_products(build_id),
    request_id TEXT NOT NULL UNIQUE,
    specification_sha256 TEXT NOT NULL,
    product_sha256 TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  -- task_id deliberately retains its identity after audited task deletion. Replays must not resurrect a task.
  CREATE TRIGGER ios_xcode_promotion_immutable BEFORE UPDATE ON ios_xcode_task_promotions
    BEGIN SELECT RAISE(ABORT, 'promotion is immutable'); END;
  CREATE TRIGGER ios_xcode_promotion_retained BEFORE DELETE ON ios_xcode_task_promotions
    BEGIN SELECT RAISE(ABORT, 'promotion tombstone is retained'); END;
  CREATE TRIGGER ios_xcode_product_retained BEFORE DELETE ON ios_xcode_products
    BEGIN SELECT RAISE(ABORT, 'accepted product registration is retained'); END;
`;
