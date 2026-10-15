export interface IosXcodeTemplateOption {
  id: string
  name: string
  version: string
  integrity: 'verified' | 'unavailable'
  unavailableReason?: string
  snapshotSha256: string
  scheme: string
  configuration: string
  bundleId: string
  protocolId: string
  sdk: { name: string; version: string; sha256: string }
  resources: { count: number; sha256: string }
}
export interface IosXcodeBlocker { code: string; message: string }
export interface IosXcodeCatalog {
  templates: IosXcodeTemplateOption[]
  videos: { id: string; name: string; sizeBytes: number; sha256: string }[]
  devices: { id: string; name: string; osVersion: string; readiness: 'unknown' }[]
  executionEnabled: false
  blockers: IosXcodeBlocker[]
}
export interface IosXcodePreflightInput {
  templateId: string
  templateVersion: string
  videoArtifactIds: string[]
  deviceId: string
}
export interface IosXcodePreflight {
  configurationValid: true
  executionEnabled: false
  checkedAt: string
  specificationSha256: string
  specification: {
    schemaVersion: 1
    preparationMode: 'xcode_project'
    template: { id: string; version: string; snapshotSha256: string }
    build: { scheme: string; configuration: string; bundleId: string }
    sdk: { name: string; version: string; sha256: string }
    resources: { count: number; sha256: string }
    protocolId: string
    deviceId: string
    videos: { artifactId: string; sha256: string; sizeBytes: number }[]
  }
  blockers: IosXcodeBlocker[]
}

/** A durable preparation record, NOT a queued/running test or an installation authorization. */
export interface IosXcodePreparation {
  id: string
  requestId: string
  status: 'awaiting_execution_gates' | 'cancelled'
  executionEnabled: false
  promotionAvailable?: boolean
  promotedTaskId?: string
  buildConfigured?: boolean
  latestBuild?: IosXcodeBuild
  signingAuthorized: false
  installAuthorized: false
  specificationSha256: string
  specification: IosXcodePreflight['specification']
  blockers: IosXcodeBlocker[]
  createdAt: string
  updatedAt: string
  events: { sequence: number; type: 'configuration_accepted' | 'preparation_cancelled'; createdAt: string }[]
}
export interface CreateIosXcodePreparation extends IosXcodePreflightInput {
  requestId: string
  expectedSpecificationSha256: string
}

/** A platform build stage, never a device test or an installation grant. */
export interface IosXcodeBuild {
  id: string
  preparationId: string
  requestId: string
  specificationSha256: string
  status: 'queued' | 'running' | 'cancel_requested' | 'accepted' | 'blocked' | 'cancelled'
  createdAt: string
  updatedAt: string
  productSha256?: string
  bundleId?: string
  failureCode?: string
  executionEnabled: false
  installAuthorized: false
  events: { sequence: number; type: string; createdAt: string }[]
}
export interface CreateIosXcodeBuild {
  requestId: string
  expectedSpecificationSha256: string
}

/** Promotion registers a held formal task; it is never an install/execute grant. */
export interface CreateIosXcodeTaskPromotion {
  requestId: string
  expectedSpecificationSha256: string
  expectedProductSha256: string
}
