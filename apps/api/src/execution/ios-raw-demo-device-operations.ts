import type { IosDemoRunClaim, IosDemoRunPhase } from '../database/stores/ios-demo-sdk-run-store.js'
import type { IosDemoSdkRunStore } from '../database/stores/ios-demo-sdk-run-store.js'
import type { ProcessRunner } from '../process.js'
import { IosDemoBaselineClient } from './ios-demo-baseline-client.js'
import { IosDemoProcessControl, type IosDemoProcessObservation } from './ios-demo-process-control.js'
import type { IosRawDemoHost } from './ios-demo-sdk-run-coordinator.js'
import { IosDevicectlLauncher } from './ios-devicectl-launch.js'
import type { IosDeviceFence } from './ios-device-fence.js'

export interface IosRawDemoDeviceOperationsOptions {
  store: IosDemoSdkRunStore
  fence: IosDeviceFence
  runner: ProcessRunner
  pythonPath: string
  baselineHelperPath: string
  stagingRoot: string
  now?: () => string
}
/** Real device-operation part of the Host port. Does NOT implement capture or
 * collection; cannot be used as a complete IosRawDemoHost or enable the UI yet.
 * Invoke ONLY within the coordinator's runExclusive callback (not a new fence
 * callback here). No HTTP claims, recovery adoption, stop or upload operations.
 */
export class IosRawDemoDeviceOperations implements Pick<IosRawDemoHost, 'observe' | 'verifyBaseline' | 'launchOnce'> {
  private readonly process: IosDemoProcessControl
  private readonly baseline: IosDemoBaselineClient
  private readonly launcher: IosDevicectlLauncher
  private readonly prelaunch = new Map<string, IosDemoProcessObservation>()
  private readonly verifiedBaseline = new Set<string>()
  constructor(private readonly options: IosRawDemoDeviceOperationsOptions) {
    const target = options.store.application
    this.process = new IosDemoProcessControl(target, options.runner, options.now)
    this.baseline = new IosDemoBaselineClient({ target, pythonPath: options.pythonPath, helperPath: options.baselineHelperPath,
      runner: options.runner, assertAuthorized: claim => { this.authorize(claim, ['reserved']) } })
    this.launcher = new IosDevicectlLauncher({ target, stagingRoot: options.stagingRoot, runner: options.runner,
      now: options.now, assertAuthorized: claim => { this.authorize(claim, ['launch_requested']) } })
  }
  private authorize(claim: IosDemoRunClaim, phases: readonly IosDemoRunPhase[]) {
    this.options.fence.assertHeld(claim)
    return this.options.store.assertHostOperation(claim, phases)
  }
  async observe(input: IosDemoRunClaim, signal: AbortSignal) {
    const claim = structuredClone(input)
    this.prelaunch.delete(claim.leaseId)
    this.authorize(claim, ['reserved', 'waiting_for_exit'])
    const observation = await this.process.observe(signal)
    const phase = this.authorize(claim, ['reserved', 'waiting_for_exit'])
    if (phase === 'reserved' && this.verifiedBaseline.has(claim.leaseId)) this.prelaunch.set(claim.leaseId, structuredClone(observation))
    return observation
  }
  async verifyBaseline(claim: IosDemoRunClaim, signal: AbortSignal) {
    // Baseline readback can take time. Never reuse an observation from before it.
    const snapshot = structuredClone(claim)
    this.prelaunch.delete(snapshot.leaseId)
    this.verifiedBaseline.delete(snapshot.leaseId)
    await this.baseline.verifyBaseline(snapshot, signal)
    this.verifiedBaseline.add(snapshot.leaseId)
  }
  async launchOnce(input: IosDemoRunClaim, signal: AbortSignal) {
    const claim = structuredClone(input)
    this.authorize(claim, ['launch_requested'])
    const observation = this.prelaunch.get(claim.leaseId)
    this.prelaunch.delete(claim.leaseId)
    this.verifiedBaseline.delete(claim.leaseId)
    if (!observation) throw new Error('IOS_DEMO_RUN_PRELAUNCH_OBSERVATION_REQUIRED')
    return (await this.launcher.launchOnce(claim, observation, signal)).processId
  }
}
