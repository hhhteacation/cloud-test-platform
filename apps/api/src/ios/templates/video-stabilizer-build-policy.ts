import type { UnsignedBuildPolicy } from '../unsigned-build.js'
import { videoStabilizerTemplate } from './video-stabilizer-v1.js'

/**
 * Administrative approval for this exact input registration, limited to unsigned compilation.
 * Reviewed project: one application target, Sources/Resources/Frameworks/Embed Frameworks,
 * no shell/build-rule/legacy target, no package or xcconfig, no scheme pre/post actions.
 * Original Team ID is NOT authorized: the unsigned command clears team/identity/profile.
 * Never recalculate this pin automatically after changing SDK, resources, sources or settings.
 * This approval does NOT authorize signing, installation or execution on any device.
 */
export const videoStabilizerUnsignedBuildPolicy: UnsignedBuildPolicy = {
  template: videoStabilizerTemplate,
  reviewedRegistrationSha256: '25ff72c97f695951c2636c1236b610c85391e85d8855933df12192e77732ff22',
  productName: 'VideoStabilizerDemo',
}
