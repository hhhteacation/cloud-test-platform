export const iosXcodeProjectMigration = `
  ALTER TABLE tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'ipa';
  ALTER TABLE tasks ADD COLUMN xcode_scheme TEXT;
  ALTER TABLE tasks ADD COLUMN xcode_configuration TEXT DEFAULT 'Debug';
  ALTER TABLE tasks ADD COLUMN xcode_project_relative_path TEXT;
  ALTER TABLE tasks ADD COLUMN xcode_workspace_relative_path TEXT;
`;
