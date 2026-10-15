/** Explicit public-material inspection. No .env.local, keychain discovery, DB, build or device access. */
import path from 'node:path'
import { IosSigningMaterialsService } from '../apps/api/src/ios/signing-materials.ts'
import { registrationDigest } from '../apps/api/src/ios/unsigned-build.ts'
import { videoStabilizerUnsignedBuildPolicy } from '../apps/api/src/ios/templates/video-stabilizer-build-policy.ts'
import { BoundedProcessRunner } from '../apps/api/src/process.ts'

if (process.argv.length !== 2) {
  console.error('No CLI parameters accepted; configure explicit administrator paths and policy digest.')
  process.exitCode = 2
} else {
  const { template, reviewedRegistrationSha256 } = videoStabilizerUnsignedBuildPolicy
  if (registrationDigest(template) !== reviewedRegistrationSha256) {
    console.error('Reviewed template registration has changed; explicit review is required.')
    process.exitCode = 2
  } else if (!process.env.IOS_SIGNING_CHECK_SCRATCH_DIR || !path.isAbsolute(process.env.IOS_SIGNING_CHECK_SCRATCH_DIR)) {
    console.error('Explicit absolute IOS_SIGNING_CHECK_SCRATCH_DIR required.')
    process.exitCode = 2
  } else {
    const abort = new AbortController(), cancel = () => abort.abort()
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
    try {
      const service = new IosSigningMaterialsService({
        materialsRoot: process.env.IOS_SIGNING_MATERIALS_DIR,
        policyRelativePath: process.env.IOS_SIGNING_POLICY_RELATIVE_PATH,
        reviewedPolicySha256: process.env.IOS_SIGNING_POLICY_SHA256,
        scratchRoot: process.env.IOS_SIGNING_CHECK_SCRATCH_DIR,
      }, { id: template.id, version: template.version, bundleId: template.bundleId, registrationSha256: reviewedRegistrationSha256 }, new BoundedProcessRunner())
      const result = await service.check(abort.signal)
      console.log(JSON.stringify(result, null, 2))
      // Exit zero means metadata agreement ONLY, never private-key availability or install permission.
      process.exitCode = result.status === 'metadata_matches' ? 0 : result.status === 'not_configured' ? 2 : 1
    } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
  }
}
