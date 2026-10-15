/** Stage generated output identity with its immutable result receipt. */
export const iosXcodeOutputArtifactsMigration = `
  ALTER TABLE ios_xcode_result_receipts ADD COLUMN output_storage_path TEXT;
  ALTER TABLE ios_xcode_result_receipts ADD COLUMN output_size_bytes INTEGER;
  ALTER TABLE ios_xcode_result_receipts ADD COLUMN output_sha256 TEXT;
  CREATE TRIGGER ios_xcode_output_receipt_tuple_valid
    BEFORE INSERT ON ios_xcode_result_receipts
    WHEN (NEW.output_storage_path IS NULL) <> (NEW.output_size_bytes IS NULL)
      OR (NEW.output_storage_path IS NULL) <> (NEW.output_sha256 IS NULL)
    BEGIN SELECT RAISE(ABORT, 'output artifact identity must be complete'); END;
`
