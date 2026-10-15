/** Controlled 031 deployment. Defaults to dry-run; never loads .env.local. */
import { deployIosDemoImportMigration } from '../apps/api/src/maintenance/ios-demo-import-deployment.ts'
const databasePath = process.env.IOS_DEMO_IMPORT_DATABASE_PATH
const fenceRoot = process.env.IOS_DEMO_IMPORT_FENCE_ROOT
const backupPath = process.env.IOS_DEMO_IMPORT_BACKUP_PATH
const apply = process.env.IOS_DEMO_IMPORT_APPLY === 'true'
if (process.argv.length !== 2 || !databasePath || !fenceRoot || !backupPath) {
  console.error('Set explicit IOS_DEMO_IMPORT_DATABASE_PATH, IOS_DEMO_IMPORT_FENCE_ROOT and IOS_DEMO_IMPORT_BACKUP_PATH; use IOS_DEMO_IMPORT_APPLY=true only for reviewed deployment.')
  process.exitCode = 2
} else {
  try {
    const result = await deployIosDemoImportMigration({ databasePath, fenceRoot, backupPath, apply })
    console.log(JSON.stringify({ ...result, apply, phoneOperation: false, startupMigrationRegistration: false }, null, 2))
  } catch {
    console.error('IOS_DEMO_IMPORT_DEPLOYMENT_FAILED: maintenance lock retained; inspect database and backup before retry.')
    process.exitCode = 1
  }
}
