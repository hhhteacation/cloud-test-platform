import type { IosXcodeEnvironmentPolicy } from '../xcode-environment-registry.js'
import { videoStabilizerTemplate } from './video-stabilizer-v1.js'

/** Identity mapping for the reviewed Manifest-v1 Demo registration only. This
 * does NOT grant signing, installation, a device lease or task activation.
 * The SDK version is a contract-safe revision label for the exact pinned SDK,
 * explicitly mapped from the catalog's "2.0.12 · 20261009" display label. */
export const videoStabilizerExecutionEnvironmentPolicy: IosXcodeEnvironmentPolicy = {
  template: videoStabilizerTemplate,
  reviewedRegistrationSha256: '25ff72c97f695951c2636c1236b610c85391e85d8855933df12192e77732ff22',
  sdkVersion: '2.0.12+20261009',
  protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' },
  testPlan: { id: 'compatibility', version: '1' },
}
