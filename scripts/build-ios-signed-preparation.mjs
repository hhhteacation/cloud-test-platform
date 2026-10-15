/** Explicit, expiring admin approval only. Never loads .env.local, migrates DB or starts a worker. */
import path from 'node:path'
import { IosSignedBuildService } from '../apps/api/src/ios/signed-build.ts'
import { IosXcodeCatalogService } from '../apps/api/src/ios/xcode-catalog.ts'
import { openReadOnlyPreparationDatabase } from '../apps/api/src/ios/preparation-build-reader.ts'
import { videoStabilizerUnsignedBuildPolicy } from '../apps/api/src/ios/templates/video-stabilizer-build-policy.ts'
import { BoundedProcessRunner } from '../apps/api/src/process.ts'

const preparationId = process.argv[2]
if (process.argv.length !== 3 || !/^ios-preparation-[a-f0-9-]{36}$/.test(preparationId ?? '')) {
  console.error('Usage: npm run build:ios:signed -- ios-preparation-<UUID>; explicit administrator environment required.')
  process.exitCode = 2
} else if (!process.env.IOS_SIGNED_BUILD_APPROVAL_RELATIVE_PATH || !process.env.IOS_SIGNED_BUILD_APPROVAL_SHA256) {
  console.log(JSON.stringify({ status: 'not_configured', code: 'SIGNING_BUILD_APPROVAL_REQUIRED', executionEnabled: false, installAuthorized: false, keychainAccessed: false }))
  process.exitCode = 2
} else {
  let reader
  const controller = new AbortController(), cancel = () => controller.abort()
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
  try {
    const required = name => {
      const value = process.env[name]
      if (!value) throw new Error(`Explicit ${name} required.`)
      return value
    }
    const absolute = name => {
      const value = required(name)
      if (!path.isAbsolute(value)) throw new Error(`Absolute ${name} required.`)
      return value
    }
    const dataDir = absolute('IOS_SIGNED_BUILD_DATA_DIR'), artifactsDir = absolute('IOS_SIGNED_BUILD_ARTIFACTS_DIR')
    const options = {
      templatesRoot: absolute('IOS_XCODE_TEMPLATES_DIR'), buildsRoot: absolute('IOS_SIGNED_BUILD_OUTPUT_DIR'), developerDirectory: absolute('IOS_SIGNED_BUILD_DEVELOPER_DIR'),
      materialsRoot: absolute('IOS_SIGNING_MATERIALS_DIR'), materialsPolicyRelativePath: required('IOS_SIGNING_POLICY_RELATIVE_PATH'), reviewedMaterialsPolicySha256: required('IOS_SIGNING_POLICY_SHA256'),
      approvalRelativePath: required('IOS_SIGNED_BUILD_APPROVAL_RELATIVE_PATH'), reviewedApprovalSha256: required('IOS_SIGNED_BUILD_APPROVAL_SHA256'), scratchRoot: absolute('IOS_SIGNING_CHECK_SCRATCH_DIR'),
    }
    reader = await openReadOnlyPreparationDatabase(absolute('IOS_SIGNED_BUILD_DATABASE_PATH'))
    const catalog = new IosXcodeCatalogService({ dataDir, artifactsDir, iosXcodeTemplatesDir: options.templatesRoot, maxVideoBytes: 1024 ** 3, maxTaskVideos: 32, maxTaskInputVideoBytes: 4 * 1024 ** 3 }, reader.catalogDatabase, [videoStabilizerUnsignedBuildPolicy.template])
    const evidence = await new IosSignedBuildService(options, videoStabilizerUnsignedBuildPolicy, reader.preparations, catalog, new BoundedProcessRunner()).build(preparationId, controller.signal)
    // Full command output, private paths and certificates stay in 0600 local evidence, not HTTP.
    console.log(JSON.stringify({ status: evidence.status, stage: evidence.stage, preparationId, specificationSha256: evidence.specificationSha256,
      executionEnabled: false, installAuthorized: false, signingAttempted: evidence.signingAttempted, signingPerformed: evidence.signingPerformed, keychainAccessed: evidence.keychainAccessed,
      productSha256: evidence.product?.sha256, effectiveProfileAuthorization: evidence.effectiveProfileAuthorization,
      failure: evidence.failure, remainingGates: evidence.remainingGates }, null, 2))
    process.exitCode = evidence.status === 'accepted' ? 0 : evidence.status === 'not_configured' ? 2 : 1
  } catch {
    console.error('Signed build input/database check failed. No migration, queue or install was performed; inspect administrator configuration.')
    process.exitCode = 1
  } finally { reader?.close(); process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}
