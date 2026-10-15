/** Explicit administrator command. Does not load the production DB, API, .env.local, or devices. */
import path from 'node:path'
import { IosUnsignedBuildService } from '../apps/api/src/ios/unsigned-build.ts'
import { videoStabilizerUnsignedBuildPolicy } from '../apps/api/src/ios/templates/video-stabilizer-build-policy.ts'
import { BoundedProcessRunner } from '../apps/api/src/process.ts'

if (process.argv.length !== 2) {
  console.error('No CLI build parameters are accepted. Configure the three administrator environment paths instead.')
  process.exitCode = 2
} else {
  const required = ['IOS_XCODE_TEMPLATES_DIR', 'IOS_XCODE_BUILDS_DIR', 'IOS_XCODE_DEVELOPER_DIR']
  const invalid = required.filter(name => !process.env[name] || !path.isAbsolute(process.env[name]))
  if (invalid.length) {
    console.error(`Explicit absolute administrator paths required: ${invalid.join(', ')}`)
    process.exitCode = 2
  } else {
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
    try {
      const service = new IosUnsignedBuildService({
        templatesRoot: process.env.IOS_XCODE_TEMPLATES_DIR,
        buildsRoot: process.env.IOS_XCODE_BUILDS_DIR,
        developerDirectory: process.env.IOS_XCODE_DEVELOPER_DIR,
      }, videoStabilizerUnsignedBuildPolicy, new BoundedProcessRunner())
      const evidence = await service.build(abort.signal)
      console.log(JSON.stringify({
        status: evidence.status, signing: evidence.signing, installAuthorized: evidence.installAuthorized,
        stage: evidence.stage, failure: evidence.failure,
        evidencePath: path.join(evidence.runDirectory, 'build-evidence.json'),
        appPath: evidence.product?.path, productSha256: evidence.product?.sha256,
      }, null, 2))
      process.exitCode = evidence.status === 'succeeded' ? 0 : 1
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1
    } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
  }
}
