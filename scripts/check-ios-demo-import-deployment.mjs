/** Explicit deployment snapshot. Does not load .env.local or change target data. */
import { checkDemoImportDeployment } from '../apps/api/src/ios/demo-video-import-preflight.ts'

const databasePath = process.env.IOS_DEMO_IMPORT_DATABASE_PATH
const fenceRoot = process.env.IOS_DEMO_IMPORT_FENCE_ROOT
if (process.argv.length !== 2 || !databasePath || !fenceRoot) {
  console.error('Set explicit IOS_DEMO_IMPORT_DATABASE_PATH and IOS_DEMO_IMPORT_FENCE_ROOT to existing absolute paths; no CLI arguments accepted.')
  process.exitCode = 2
} else {
  try {
    const report = await checkDemoImportDeployment({ databasePath, fenceRoot })
    console.log(JSON.stringify(report, null, 2))
    // Zero is only a point-in-time schema snapshot, never device/run authority.
    process.exitCode = report.status === 'blocked' ? 1 : 0
  } catch {
    console.error('DEPLOYMENT_INSPECTION_FAILED')
    process.exitCode = 2
  }
}
