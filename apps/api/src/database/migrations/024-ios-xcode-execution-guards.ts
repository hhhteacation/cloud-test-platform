/** Add execution and immutable-input guards without changing the already applied 023 checksum. */
export const iosXcodeExecutionGuardsMigration = `
  CREATE TRIGGER ios_xcode_task_activation_closed BEFORE UPDATE OF status ON tasks
    WHEN NEW.platform = 'ios' AND NEW.execution_mode = 'xcode_project' AND NEW.status IN ('queued', 'running')
    BEGIN SELECT RAISE(ABORT, 'xcode execution gates are not connected'); END;
  CREATE TRIGGER ios_xcode_task_initial_gate BEFORE INSERT ON tasks
    WHEN NEW.platform = 'ios' AND NEW.execution_mode = 'xcode_project' AND NEW.status <> 'awaiting_gates'
    BEGIN SELECT RAISE(ABORT, 'xcode task must await execution gates'); END;
  CREATE TRIGGER ios_xcode_product_artifact_immutable BEFORE UPDATE ON artifacts
    WHEN EXISTS (SELECT 1 FROM ios_xcode_products WHERE artifact_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'accepted app artifact is immutable'); END;
  CREATE TRIGGER ios_xcode_task_snapshot_immutable
    BEFORE UPDATE OF platform, execution_mode, apk_artifact_id, video_artifact_id, xcode_scheme, xcode_configuration ON tasks
    WHEN EXISTS (SELECT 1 FROM ios_xcode_task_promotions WHERE task_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'promoted task inputs are immutable'); END;
`;
