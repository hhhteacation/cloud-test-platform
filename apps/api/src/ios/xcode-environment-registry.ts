import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { IosExecutionLeaseClaim } from '../database/stores/ios-task-execution-lease-store.js'
import { assertIosExecutionEnvironment, type IosExecutionEnvironment } from '../execution/ios-result-contract.js'
import { describeXcodeTemplate, type RegisteredXcodeTemplate } from './xcode-catalog.js'
import type { IosXcodePreflight } from './xcode-contract.js'

export interface IosXcodeEnvironmentPolicy {
  template: RegisteredXcodeTemplate
  /** Exact reviewed input registration. Never recompute this approval after editing inputs. */
  reviewedRegistrationSha256: string
  /** Explicit mapping, not parsing a display label or guessing the Demo protocol. */
  sdkVersion: string
  protocol: IosExecutionEnvironment['protocol']
  testPlan: IosExecutionEnvironment['testPlan']
}

type LeaseBinding = Pick<IosExecutionLeaseClaim,
  'leaseId' | 'requestId' | 'taskId' | 'runId' | 'deviceId' | 'bundleId' | 'targetKey' |
  'ownerId' | 'fencingToken' | 'specificationSha256' | 'productSha256'>

/** Captured by a trusted operator host AFTER independent signed-product and
 * physical connection checks. Not an HTTP request, readiness DTO, manifest or
 * Demo reply. The host must persist this SAME-lease binding through finalization
 * and reject stale observations before capturing it. Version comes from the
 * verified signed product, not a default or an input template label. */
export interface IosXcodeHostEnvironmentSnapshot {
  binding: LeaseBinding
  application: IosExecutionEnvironment['application']
  actualConnection: IosExecutionEnvironment['actualConnection']
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function binding(claim: IosExecutionLeaseClaim): LeaseBinding {
  const { leaseId, requestId, taskId, runId, deviceId, bundleId, targetKey, ownerId,
    fencingToken, specificationSha256, productSha256 } = claim
  return { leaseId, requestId, taskId, runId, deviceId, bundleId, targetKey, ownerId,
    fencingToken, specificationSha256, productSha256 }
}

/** Synchronous registration resolver for formal result transactions. It resolves
 * identities, NOT physical readiness or signing/install permission. No device or
 * filesystem I/O here: the real host still must verify files/signatures, enforce
 * cross-process exclusion, and supply durable observations. Missing authority
 * fails closed; this module never manufactures an observed connection. */
export class IosXcodeEnvironmentRegistry {
  private readonly policies: IosXcodeEnvironmentPolicy[]
  constructor(policies: IosXcodeEnvironmentPolicy[],
    private readonly snapshotFor: (claim: IosExecutionLeaseClaim) => IosXcodeHostEnvironmentSnapshot | undefined) {
    this.policies = structuredClone(policies)
    const keys = new Set<string>()
    for (const policy of this.policies) {
      const template = policy.template
      const key = JSON.stringify([template.id, template.version])
      if (!/^[a-f0-9]{64}$/.test(policy.reviewedRegistrationSha256)
        || digest(template) !== policy.reviewedRegistrationSha256) throw new Error('IOS_XCODE_REGISTRY_PIN_MISMATCH')
      if (keys.has(key)) throw new Error('IOS_XCODE_REGISTRY_DUPLICATE_POLICY')
      keys.add(key)
      const paths = template.files.map(file => file.path)
      if (!paths.length || new Set(paths).size !== paths.length
        || template.files.some(file => !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256))
        || !paths.some(file => file.startsWith(`${template.sdkName}/`))
        || new Set(template.resourcePaths).size !== template.resourcePaths.length
        || template.resourcePaths.some(file => !paths.includes(file) || file.startsWith(`${template.sdkName}/`))) {
        throw new Error('IOS_XCODE_REGISTRY_INPUTS_INVALID')
      }
    }
  }

  /** Arrow function is safe to inject directly as ResultStore.environmentFor. */
  readonly environmentFor = (specification: IosXcodePreflight['specification'], applicationArtifactId: string,
    claim: IosExecutionLeaseClaim): IosExecutionEnvironment => {
    const spec = structuredClone(specification)
    const policy = this.policies.find(p => p.template.id === spec.template.id && p.template.version === spec.template.version)
    if (!policy) throw new Error('IOS_XCODE_REGISTRY_POLICY_MISSING')
    const template = policy.template, registered = describeXcodeTemplate(template)
    if (digest(spec) !== claim.specificationSha256 || spec.schemaVersion !== 1 || spec.preparationMode !== 'xcode_project'
      || spec.deviceId !== claim.deviceId || spec.build.bundleId !== claim.bundleId
      || !isDeepStrictEqual(spec.template, { id: registered.id, version: registered.version, snapshotSha256: registered.snapshotSha256 })
      || !isDeepStrictEqual(spec.build, { scheme: registered.scheme, configuration: registered.configuration, bundleId: registered.bundleId })
      || !isDeepStrictEqual(spec.sdk, registered.sdk) || !isDeepStrictEqual(spec.resources, registered.resources)
      || spec.protocolId !== registered.protocolId) throw new Error('IOS_XCODE_REGISTRY_SPECIFICATION_MISMATCH')

    const observed = this.snapshotFor(structuredClone(claim))
    if (!observed) throw new Error('IOS_XCODE_HOST_ENVIRONMENT_MISSING')
    const snapshot = structuredClone(observed)
    if (!isDeepStrictEqual(snapshot.binding, binding(claim))) throw new Error('IOS_XCODE_HOST_ENVIRONMENT_BINDING_MISMATCH')
    if (snapshot.application.artifactId !== applicationArtifactId || snapshot.application.sha256 !== claim.productSha256
      || snapshot.application.bundleId !== claim.bundleId || snapshot.application.preparationMode !== 'xcode_project') {
      throw new Error('IOS_XCODE_HOST_APPLICATION_MISMATCH')
    }
    // Resource order follows the pinned file inventory (same ordering as catalog
    // aggregate). IDs include their template/path identity; same bytes at two
    // paths cannot accidentally become one resource. Revision is the registered
    // template revision, not an invented vendor resource version.
    const resources = template.files.filter(file => template.resourcePaths.includes(file.path)).map(file => ({
      artifactId: `resource-${digest({ templateId: template.id, path: file.path, sha256: file.sha256 })}`,
      sha256: file.sha256, version: template.version,
    }))
    const environment: IosExecutionEnvironment = {
      application: snapshot.application,
      sdk: { artifactId: `sdk-${registered.sdk.sha256}`, sha256: registered.sdk.sha256, version: policy.sdkVersion },
      resources, template: { id: template.id, version: template.version },
      protocol: structuredClone(policy.protocol), testPlan: structuredClone(policy.testPlan), actualConnection: snapshot.actualConnection,
    }
    assertIosExecutionEnvironment(environment)
    return environment
  }
}
