/**
 * Extends the already applied 026 execution lease with the immutable app
 * identity needed to bind install, AFC transfer, launch and result collection
 * to the same Xcode product.
 *
 * Migration 026 is historical and must not be edited after deployment. Existing
 * rows receive an empty value because their bundle identity was not persisted;
 * those legacy rows remain non-releasable until a trusted recovery process has
 * dealt with them. New leases always write the concrete Bundle ID.
 */
export const iosTaskExecutionLeaseBundleIdMigration = `
  ALTER TABLE ios_task_execution_leases
    ADD COLUMN bundle_id TEXT NOT NULL DEFAULT '';
  DROP TRIGGER ios_task_execution_lease_identity_immutable;
  CREATE TRIGGER ios_task_execution_lease_identity_immutable
    BEFORE UPDATE OF lease_id, request_id, task_id, run_id, device_id, bundle_id, target_key,
      owner_id, fencing_token, specification_sha256, product_sha256, created_at
    ON ios_task_execution_leases
    BEGIN SELECT RAISE(ABORT, 'execution lease identity is immutable'); END;
`;
