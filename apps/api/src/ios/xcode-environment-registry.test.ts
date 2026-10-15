import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { createIosExecutionManifest } from '../execution/ios-result-contract.js'
import { describeXcodeTemplate } from './xcode-catalog.js'
import type { IosXcodePreflight } from './xcode-contract.js'
import { IosXcodeEnvironmentRegistry, type IosXcodeHostEnvironmentSnapshot } from './xcode-environment-registry.js'
import { videoStabilizerExecutionEnvironmentPolicy } from './templates/video-stabilizer-execution-policy.js'

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
/** Real pinned registration metadata; simulated host observations. No phone,
 * product verification, signing or physical connection is exercised here. */
function fixture() {
  const policy = structuredClone(videoStabilizerExecutionEnvironmentPolicy)
  const registered = describeXcodeTemplate(policy.template)
  const spec: IosXcodePreflight['specification'] = {
    schemaVersion: 1, preparationMode: 'xcode_project',
    template: { id: registered.id, version: registered.version, snapshotSha256: registered.snapshotSha256 },
    build: { scheme: registered.scheme, configuration: registered.configuration, bundleId: registered.bundleId },
    sdk: registered.sdk, resources: registered.resources, protocolId: registered.protocolId, deviceId: 'iphone',
    videos: [{ artifactId: 'video-1', sha256: 'a'.repeat(64), sizeBytes: 4 }],
  }
  const claim: IosExecutionLeaseClaim = {
    leaseId: 'lease-1', requestId: 'request-1', taskId: 'task-1', runId: 'run-1', deviceId: spec.deviceId,
    bundleId: registered.bundleId, targetKey: 'b'.repeat(64), ownerId: 'operator-1', fencingToken: 1,
    specificationSha256: digest(spec), productSha256: 'e'.repeat(64), leaseDeadlineAt: '2026-10-13T01:05:00.000Z',
  }
  const { leaseDeadlineAt: _deadline, ...binding } = claim
  let snapshot: IosXcodeHostEnvironmentSnapshot | undefined = {
    binding, application: { artifactId: 'app-1', sha256: claim.productSha256, version: '1.0',
      bundleId: registered.bundleId, preparationMode: 'xcode_project' }, actualConnection: 'wired',
  }
  const registry = new IosXcodeEnvironmentRegistry([policy], () => snapshot)
  return { policy, spec, claim, registry, get snapshot() { return snapshot! },
    removeSnapshot: () => { snapshot = undefined }, resolve: () => registry.environmentFor(spec, 'app-1', claim) }
}

describe('formal Xcode environment registration', () => {
  it('maps the exact registered SDK label/protocol to a valid Demo manifest without altering approval pins', () => {
    const f = fixture(), environment = f.resolve()
    expect(f.spec.sdk.version).toBe('2.0.12 · 20261009')
    expect(f.spec.protocolId).toBe('morpho-stabilizer-manifest-v1')
    expect(environment.sdk).toEqual({ artifactId: `sdk-${f.spec.sdk.sha256}`, sha256: f.spec.sdk.sha256, version: '2.0.12+20261009' })
    expect(environment.protocol).toEqual({ id: 'morpho-video-stabilizer-manifest-ios', version: '1' })
    expect(environment.testPlan).toEqual({ id: 'compatibility', version: '1' })
    expect(environment.resources).toHaveLength(5)
    const resources = f.policy.template.files.filter(file => f.policy.template.resourcePaths.includes(file.path))
    expect(environment.resources.map(r => r.sha256)).toEqual(resources.map(r => r.sha256))
    expect(environment.resources.every(r => r.version === f.spec.template.version)).toBe(true)
    expect(new Set(environment.resources.map(r => r.artifactId)).size).toBe(5)
    expect(createIosExecutionManifest({ taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone', attemptId: 'attempt-1',
      leaseId: 'lease-1', fencingToken: 1, createdAt: '2026-10-13T01:00:00.000Z', deadlineAt: '2026-10-13T01:04:00.000Z',
      environment, videos: [{ taskVideoId: 'tv-1', artifactId: 'video-1', sequence: 1, inputSha256: f.spec.videos[0].sha256, sizeBytes: 4 }] }).manifest.environment).toEqual(environment)
    expect(digest(f.policy.template)).toBe(videoStabilizerExecutionEnvironmentPolicy.reviewedRegistrationSha256)
  })
  it('requires explicit authority and never defaults to wired', () => {
    const f = fixture(); f.removeSnapshot()
    expect(f.resolve).toThrow('IOS_XCODE_HOST_ENVIRONMENT_MISSING')
  })
  it('uses the host-observed network connection even with the same input specification', () => {
    const f = fixture(); f.snapshot.actualConnection = 'network'
    expect(f.resolve().actualConnection).toBe('network')
  })
  it.each(['unknown', 'usb', undefined])('rejects an unobserved/unsupported connection %s', value => {
    const f = fixture(); Object.assign(f.snapshot, { actualConnection: value })
    expect(f.resolve).toThrow('Invalid iOS execution contract')
  })
  it.each(['leaseId', 'requestId', 'taskId', 'runId', 'deviceId', 'bundleId', 'targetKey', 'ownerId',
    'fencingToken', 'specificationSha256', 'productSha256'] as const)('rejects a snapshot bound to a different %s', key => {
    const f = fixture(); Object.assign(f.snapshot.binding, { [key]: key === 'fencingToken' ? 2 : 'other' })
    expect(f.resolve).toThrow('IOS_XCODE_HOST_ENVIRONMENT_BINDING_MISMATCH')
  })
  it('does not mistake lease renewal for a changed stable execution binding', () => {
    const f = fixture(); f.claim.leaseDeadlineAt = '2026-10-13T01:06:00.000Z'
    expect(f.resolve().application.artifactId).toBe('app-1')
  })
  it.each(['artifactId', 'sha256', 'bundleId', 'preparationMode'] as const)('rejects changed application %s', key => {
    const f = fixture(); Object.assign(f.snapshot.application, { [key]: key === 'preparationMode' ? 'ipa' : 'other' })
    expect(f.resolve).toThrow('IOS_XCODE_HOST_APPLICATION_MISMATCH')
  })
  it.each(['', '1 · fake', undefined])('does not invent an application version for %s', version => {
    const f = fixture(); Object.assign(f.snapshot.application, { version })
    expect(f.resolve).toThrow('Invalid iOS execution contract')
  })
  it.each(['template', 'build', 'sdk', 'resources', 'protocolId', 'deviceId', 'schemaVersion', 'preparationMode'] as const)(
    'rejects a changed formal %s even when its spec hash has been recomputed', key => {
      const f = fixture()
      if (key === 'template') f.spec.template.snapshotSha256 = 'd'.repeat(64)
      else if (key === 'build') f.spec.build.scheme = 'Other'
      else if (key === 'sdk') f.spec.sdk.version = 'other'
      else if (key === 'resources') f.spec.resources.count--
      else Object.assign(f.spec, { [key]: 'other' })
      f.claim.specificationSha256 = digest(f.spec)
      f.snapshot.binding.specificationSha256 = f.claim.specificationSha256
      expect(f.resolve).toThrow('IOS_XCODE_REGISTRY_SPECIFICATION_MISMATCH')
    })
  it('rejects a changed specification hash before consulting host evidence', () => {
    const f = fixture(); f.claim.specificationSha256 = 'd'.repeat(64); f.removeSnapshot()
    expect(f.resolve).toThrow('IOS_XCODE_REGISTRY_SPECIFICATION_MISMATCH')
  })
  it('rejects an unregistered template instead of guessing a protocol', () => {
    const f = fixture(); f.spec.template.version = 'unregistered'
    expect(f.resolve).toThrow('IOS_XCODE_REGISTRY_POLICY_MISSING')
  })
  it('rejects changed registered files with the old reviewed approval pin', () => {
    const f = fixture(); f.policy.template.files[0].sha256 = 'd'.repeat(64)
    expect(() => new IosXcodeEnvironmentRegistry([f.policy], () => f.snapshot)).toThrow('IOS_XCODE_REGISTRY_PIN_MISMATCH')
  })
  it('rejects duplicate policies with ambiguous identity mappings', () => {
    const f = fixture()
    expect(() => new IosXcodeEnvironmentRegistry([f.policy, f.policy], () => f.snapshot)).toThrow('IOS_XCODE_REGISTRY_DUPLICATE_POLICY')
  })
  it.each(['sdk', 'resource', 'duplicate-file', 'duplicate-resource'])(
    'rejects a reviewed-but-incomplete registration (%s)', kind => {
      const f = fixture()
      if (kind === 'sdk') f.policy.template.files = f.policy.template.files.filter(file => !file.path.startsWith(`${f.policy.template.sdkName}/`))
      if (kind === 'resource') f.policy.template.files = f.policy.template.files.filter(file => file.path !== f.policy.template.resourcePaths[0])
      if (kind === 'duplicate-file') f.policy.template.files.push(f.policy.template.files[0])
      if (kind === 'duplicate-resource') f.policy.template.resourcePaths.push(f.policy.template.resourcePaths[0])
      f.policy.reviewedRegistrationSha256 = digest(f.policy.template) // TEST ONLY: models a defective operator registration.
      expect(() => new IosXcodeEnvironmentRegistry([f.policy], () => f.snapshot)).toThrow('IOS_XCODE_REGISTRY_INPUTS_INVALID')
    })
  it('does not retain mutable policy, host snapshot, returned environment or caller claim references', () => {
    const f = fixture(); const first = f.resolve()
    f.policy.protocol.id = 'mutated-policy'; f.policy.template.files[0].sha256 = 'd'.repeat(64)
    first.resources[0].sha256 = 'd'.repeat(64); first.application.version = 'changed'; first.protocol.id = 'changed'
    expect(f.resolve().application.version).toBe('1.0')
    expect(f.resolve().protocol.id).toBe('morpho-video-stabilizer-manifest-ios')
    expect(f.resolve().resources[0].sha256).not.toBe('d'.repeat(64))
    const registry = new IosXcodeEnvironmentRegistry([videoStabilizerExecutionEnvironmentPolicy], claim => {
      claim.deviceId = 'mutated'; return f.snapshot
    })
    expect(registry.environmentFor(f.spec, 'app-1', f.claim).application.artifactId).toBe('app-1')
    expect(f.claim.deviceId).toBe('iphone')
  })
})
