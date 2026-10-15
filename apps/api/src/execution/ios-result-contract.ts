import { createHash } from 'node:crypto'

/** iOS business-result identities shared by manifest, host and result validation. */
export interface IosArtifactIdentity {
  artifactId: string
  sha256: string
  version: string
}

export interface IosExecutionEnvironment {
  application: IosArtifactIdentity & { bundleId: string; preparationMode: 'ipa' | 'xcode_project' }
  sdk: IosArtifactIdentity
  resources: IosArtifactIdentity[]
  template: { id: string; version: string } | null
  protocol: { id: string; version: string }
  testPlan: { id: string; version: string }
  actualConnection: 'wired' | 'network'
}

export interface IosManifestSpec {
  taskId: string
  deviceRunId: string
  attemptId: string
  deviceId: string
  leaseId: string
  fencingToken: number
  createdAt: string
  deadlineAt: string
  environment: IosExecutionEnvironment
  videos: { taskVideoId: string; artifactId: string; inputSha256: string; sizeBytes: number; sequence: number }[]
}

export interface IosExecutionManifest extends IosManifestSpec {
  schemaVersion: 'ios-execution@1'
  videos: (IosManifestSpec['videos'][number] & { inputPath: string; outputPath: string; resultPath: string })[]
}

export interface FrozenIosManifest {
  readonly manifest: Readonly<IosExecutionManifest>
  readonly json: string
  readonly sha256: string
}

/** Trusted control-plane snapshot; never populate this from Demo JSON. */
export interface IosResultAuthority {
  taskId: string
  deviceRunId: string
  attemptId: string
  deviceId: string
  leaseId: string
  fencingToken: number
  leaseExpiresAt: string
  lifecycle: 'running' | 'cancelled' | 'timed_out' | 'completed'
  acceptedTaskVideoIds: readonly string[]
  protocolSupported: boolean
  now: string
}

/** Trusted adapter evidence about the SAME copied bytes, not SDK claims. */
export type IosOutputObservation = { status: 'failed' } | {
  status: 'observed'
  relativePath: string
  sha256: string
  sizeBytes: number
  confinement: 'verified' | 'unsafe' | 'unknown'
  fileType: 'regular' | 'symlink' | 'other'
  mediaIntegrity: 'passed' | 'failed' | 'unknown'
  planChecks: 'passed' | 'failed' | 'unknown'
}

export interface IosResultEvaluationInput {
  manifest: FrozenIosManifest
  authority: IosResultAuthority
  resultBytes?: Uint8Array
  completionBytes?: Uint8Array
  observationFailed?: boolean
  outputObservation?: IosOutputObservation
}

export type IosResultRejectionCode =
  | 'MANIFEST_INVALID' | 'AUTHORITY_INVALID' | 'RESULT_INVALID' | 'RESULT_IDENTITY_MISMATCH'
  | 'COMPLETION_MARKER_MISSING' | 'COMPLETION_MARKER_INVALID' | 'RESULT_HASH_MISMATCH'
  | 'PROTOCOL_UNSUPPORTED' | 'ATTEMPT_CANCELLED' | 'ATTEMPT_TERMINAL'
  | 'EXECUTION_TIMEOUT' | 'LEASE_EXPIRED' | 'FENCING_MISMATCH' | 'RESULT_DUPLICATE'
  | 'FILE_OBSERVATION_FAILED' | 'OUTPUT_UNSAFE' | 'OUTPUT_MISMATCH' | 'OUTPUT_CHECK_FAILED'

export type IosResultDecision = { decision: 'reject'; code: IosResultRejectionCode } | {
  decision: 'candidate'
  outcome: 'passed' | 'failed'
  taskVideoId: string
  errorCode: string | null
  manifestSha256: string
  resultSha256: string
  fencingToken: number
}

const LIMITS = { manifestBytes: 256 * 1024, resultBytes: 64 * 1024, markerBytes: 4096, videos: 256, resources: 32 }
const IDENTITY_KEYS = ['taskId', 'deviceRunId', 'attemptId', 'deviceId', 'leaseId', 'fencingToken'] as const
const SPEC_KEYS = [...IDENTITY_KEYS, 'createdAt', 'deadlineAt', 'environment', 'videos']
const VIDEO_KEYS = ['taskVideoId', 'artifactId', 'inputSha256', 'sizeBytes', 'sequence']
const PATH_KEYS = ['inputPath', 'outputPath', 'resultPath']

type JsonObject = Record<string, unknown>

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid iOS execution contract')
}

function object(value: unknown, keys: readonly string[]): JsonObject {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value))
  requireValid(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  const record = value as JsonObject
  requireValid(Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key)))
  return record
}

function id(value: unknown): void {
  requireValid(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value))
}

function version(value: unknown): void {
  requireValid(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value))
}

function sha(value: unknown): void {
  requireValid(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
}

function positiveInteger(value: unknown): void {
  requireValid(typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

function timestamp(value: unknown): number {
  requireValid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
  const milliseconds = Date.parse(value)
  requireValid(Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value)
  return milliseconds
}

function artifact(value: unknown, extraKeys: readonly string[] = []): JsonObject {
  const record = object(value, ['artifactId', 'sha256', 'version', ...extraKeys])
  id(record.artifactId)
  sha(record.sha256)
  version(record.version)
  return record
}

function namedVersion(value: unknown): void {
  const record = object(value, ['id', 'version'])
  id(record.id)
  version(record.version)
}

/** Strict shared validation; this validates shape, NOT provenance or device readiness. */
export function assertIosExecutionEnvironment(value: unknown): asserts value is IosExecutionEnvironment {
  const record = object(value, ['application', 'sdk', 'resources', 'template', 'protocol', 'testPlan', 'actualConnection'])
  const app = artifact(record.application, ['bundleId', 'preparationMode'])
  requireValid(typeof app.bundleId === 'string' && app.bundleId.length <= 255
    && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(app.bundleId))
  requireValid(app.preparationMode === 'ipa' || app.preparationMode === 'xcode_project')
  artifact(record.sdk)
  requireValid(Array.isArray(record.resources) && record.resources.length <= LIMITS.resources)
  const resourceIds = new Set<unknown>()
  for (const resource of record.resources) {
    const entry = artifact(resource)
    requireValid(!resourceIds.has(entry.artifactId))
    resourceIds.add(entry.artifactId)
  }
  if (app.preparationMode === 'xcode_project') namedVersion(record.template)
  else requireValid(record.template === null)
  namedVersion(record.protocol)
  namedVersion(record.testPlan)
  requireValid(record.actualConnection === 'wired' || record.actualConnection === 'network')
}

/** Object keys are sorted; array order is part of the execution identity. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    const record = value as JsonObject
    return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

export function createIosExecutionManifest(spec: IosManifestSpec): FrozenIosManifest {
  const record = object(spec, SPEC_KEYS)
  for (const key of IDENTITY_KEYS) key === 'fencingToken' ? positiveInteger(record[key]) : id(record[key])
  requireValid(timestamp(record.deadlineAt) > timestamp(record.createdAt))
  assertIosExecutionEnvironment(record.environment)
  requireValid(Array.isArray(record.videos) && record.videos.length > 0 && record.videos.length <= LIMITS.videos)
  const videoIds = new Set<unknown>()
  for (const [index, video] of record.videos.entries()) {
    const entry = object(video, VIDEO_KEYS)
    id(entry.taskVideoId)
    id(entry.artifactId)
    sha(entry.inputSha256)
    positiveInteger(entry.sizeBytes)
    requireValid(entry.sequence === index + 1 && !videoIds.has(entry.taskVideoId))
    videoIds.add(entry.taskVideoId)
  }
  // Clone only after runtime validation: no caller references remain in the snapshot.
  const snapshot = structuredClone(spec)
  const manifest: IosExecutionManifest = {
    ...snapshot,
    schemaVersion: 'ios-execution@1',
    videos: snapshot.videos.map(video => ({
      ...video,
      inputPath: `attempts/${snapshot.attemptId}/inputs/${video.taskVideoId}.mp4`,
      outputPath: `attempts/${snapshot.attemptId}/outputs/${video.taskVideoId}.mp4`,
      resultPath: `attempts/${snapshot.attemptId}/results/${video.taskVideoId}.json`,
    })),
  }
  const json = canonicalJson(manifest) + '\n'
  requireValid(Buffer.byteLength(json, 'utf8') <= LIMITS.manifestBytes)
  return freeze({ manifest, json, sha256: hash(json) })
}

export interface IosVideoResult {
  schemaVersion: 'ios-video-result@1'
  taskId: string
  deviceRunId: string
  attemptId: string
  deviceId: string
  leaseId: string
  fencingToken: number
  manifestSha256: string
  taskVideoId: string
  inputSha256: string
  environment: IosExecutionEnvironment
  startedAt: string
  completedAt: string
  sdkResult: { status: 'passed' | 'failed'; errorCode: string | null }
  output: { path: string; sizeBytes: number; sha256: string } | null
}

export interface IosResultCompletionMarker {
  schemaVersion: 'ios-result-complete@1'
  attemptId: string
  taskVideoId: string
  manifestSha256: string
  resultPath: string
  resultSha256: string
}

/** Run after JSON.parse has checked grammar; track only object keys, skipping string contents. */
function checkJsonKeys(text: string): void {
  const containers: (Set<string> | null)[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '{' || char === '[') {
      containers.push(char === '{' ? new Set() : null)
      requireValid(containers.length <= 16)
    } else if (char === '}' || char === ']') {
      containers.pop()
    } else if (char === '"') {
      const start = index
      for (index++; index < text.length; index++) {
        if (text[index] === '\\') index++
        else if (text[index] === '"') break
      }
      let next = index + 1
      while (/\s/.test(text[next] ?? '') && next < text.length) next++
      if (text[next] === ':') {
        const keys = containers[containers.length - 1]
        requireValid(keys instanceof Set)
        const key = JSON.parse(text.slice(start, index + 1)) as string
        requireValid(!keys.has(key))
        keys.add(key)
      }
    }
  }
}

function parseBytes(value: Uint8Array | undefined, limit: number): unknown {
  requireValid(value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= limit)
  requireValid(!(value.buffer instanceof SharedArrayBuffer))
  // Preserve BOM so JSON.parse rejects it. Never silently strip or replace bytes.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value)
  const result: unknown = JSON.parse(text)
  checkJsonKeys(text)
  return result
}

/** Validate the descriptor too, rather than trusting its TypeScript brand or hash string. */
function validatedManifest(value: FrozenIosManifest): IosExecutionManifest {
  const descriptor = object(value, ['manifest', 'json', 'sha256'])
  requireValid(typeof descriptor.json === 'string' && Buffer.byteLength(descriptor.json) <= LIMITS.manifestBytes)
  sha(descriptor.sha256)
  const manifest = object(descriptor.manifest, [...SPEC_KEYS, 'schemaVersion'])
  requireValid(manifest.schemaVersion === 'ios-execution@1' && Array.isArray(manifest.videos))
  const { schemaVersion: _schema, ...spec } = manifest
  const rebuilt = createIosExecutionManifest({
    ...spec,
    videos: manifest.videos.map(video => {
      const entry = object(video, [...VIDEO_KEYS, ...PATH_KEYS])
      const { inputPath: _input, outputPath: _output, resultPath: _result, ...identity } = entry
      return identity
    }),
  } as IosManifestSpec)
  requireValid(rebuilt.json === descriptor.json && rebuilt.sha256 === descriptor.sha256
    && canonicalJson(manifest) + '\n' === rebuilt.json)
  return rebuilt.manifest
}

function parseResult(value: Uint8Array | undefined): IosVideoResult {
  const record = object(parseBytes(value, LIMITS.resultBytes), [
    'schemaVersion', ...IDENTITY_KEYS, 'manifestSha256', 'taskVideoId', 'inputSha256',
    'environment', 'startedAt', 'completedAt', 'sdkResult', 'output',
  ])
  requireValid(record.schemaVersion === 'ios-video-result@1')
  for (const key of IDENTITY_KEYS) key === 'fencingToken' ? positiveInteger(record[key]) : id(record[key])
  id(record.taskVideoId)
  sha(record.manifestSha256)
  sha(record.inputSha256)
  assertIosExecutionEnvironment(record.environment)
  timestamp(record.startedAt)
  timestamp(record.completedAt)
  const sdk = object(record.sdkResult, ['status', 'errorCode'])
  requireValid(sdk.status === 'passed' || sdk.status === 'failed')
  if (sdk.status === 'passed') {
    requireValid(sdk.errorCode === null)
    const output = object(record.output, ['path', 'sizeBytes', 'sha256'])
    requireValid(typeof output.path === 'string' && output.path.length <= 512)
    positiveInteger(output.sizeBytes)
    sha(output.sha256)
  } else {
    requireValid(typeof sdk.errorCode === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sdk.errorCode))
    requireValid(record.output === null)
  }
  return record as unknown as IosVideoResult
}

function parseMarker(value: Uint8Array): IosResultCompletionMarker {
  const record = object(parseBytes(value, LIMITS.markerBytes), [
    'schemaVersion', 'attemptId', 'taskVideoId', 'manifestSha256', 'resultPath', 'resultSha256',
  ])
  requireValid(record.schemaVersion === 'ios-result-complete@1')
  id(record.attemptId)
  id(record.taskVideoId)
  sha(record.manifestSha256)
  sha(record.resultSha256)
  requireValid(typeof record.resultPath === 'string' && record.resultPath.length <= 512)
  return record as unknown as IosResultCompletionMarker
}

function validateAuthority(value: IosResultAuthority): void {
  const record = object(value, [
    ...IDENTITY_KEYS, 'leaseExpiresAt', 'lifecycle', 'acceptedTaskVideoIds', 'protocolSupported', 'now',
  ])
  for (const key of IDENTITY_KEYS) key === 'fencingToken' ? positiveInteger(record[key]) : id(record[key])
  timestamp(record.leaseExpiresAt)
  timestamp(record.now)
  requireValid(['running', 'cancelled', 'timed_out', 'completed'].includes(record.lifecycle as string))
  requireValid(typeof record.protocolSupported === 'boolean')
  requireValid(Array.isArray(record.acceptedTaskVideoIds) && record.acceptedTaskVideoIds.length <= LIMITS.videos)
  for (const videoId of record.acceptedTaskVideoIds) id(videoId)
  requireValid(new Set(record.acceptedTaskVideoIds).size === record.acceptedTaskVideoIds.length)
}

const reject = (code: IosResultRejectionCode): IosResultDecision => ({ decision: 'reject', code })

/** Offline preflight only. A later durable commit MUST recheck current authority in a transaction. */
export function evaluateIosResult(input: IosResultEvaluationInput): IosResultDecision {
  let manifest: IosExecutionManifest
  try { manifest = validatedManifest(input.manifest) } catch { return reject('MANIFEST_INVALID') }
  try { validateAuthority(input.authority) } catch { return reject('AUTHORITY_INVALID') }
  const authority = input.authority
  if (!authority.protocolSupported) return reject('PROTOCOL_UNSUPPORTED')
  if (authority.lifecycle === 'cancelled') return reject('ATTEMPT_CANCELLED')
  if (authority.lifecycle === 'timed_out') return reject('EXECUTION_TIMEOUT')
  if (authority.lifecycle === 'completed') return reject('ATTEMPT_TERMINAL')
  if (IDENTITY_KEYS.some(key => authority[key] !== manifest[key])) return reject('FENCING_MISMATCH')
  const now = timestamp(authority.now)
  if (now < timestamp(manifest.createdAt)) return reject('AUTHORITY_INVALID')
  if (now >= timestamp(manifest.deadlineAt)) return reject('EXECUTION_TIMEOUT')
  if (now >= timestamp(authority.leaseExpiresAt)) return reject('LEASE_EXPIRED')
  if (input.observationFailed) return reject('FILE_OBSERVATION_FAILED')
  let result: IosVideoResult
  try { result = parseResult(input.resultBytes) } catch { return reject('RESULT_INVALID') }
  const startedAt = timestamp(result.startedAt)
  const completedAt = timestamp(result.completedAt)
  if (startedAt < timestamp(manifest.createdAt) || completedAt < startedAt
    || completedAt > now || completedAt >= timestamp(manifest.deadlineAt)) return reject('RESULT_INVALID')
  const video = manifest.videos.find(entry => entry.taskVideoId === result.taskVideoId)
  if (!video || result.manifestSha256 !== input.manifest.sha256
    || IDENTITY_KEYS.some(key => result[key] !== manifest[key])
    || result.inputSha256 !== video.inputSha256
    || canonicalJson(result.environment) !== canonicalJson(manifest.environment)) {
    return reject('RESULT_IDENTITY_MISMATCH')
  }
  if (authority.acceptedTaskVideoIds.includes(result.taskVideoId)) return reject('RESULT_DUPLICATE')
  if (!input.completionBytes) return reject('COMPLETION_MARKER_MISSING')
  let marker: IosResultCompletionMarker
  try { marker = parseMarker(input.completionBytes) } catch { return reject('COMPLETION_MARKER_INVALID') }
  if (marker.attemptId !== result.attemptId || marker.taskVideoId !== result.taskVideoId
    || marker.manifestSha256 !== input.manifest.sha256 || marker.resultPath !== video.resultPath) {
    return reject('COMPLETION_MARKER_INVALID')
  }
  const resultSha256 = hash(input.resultBytes!)
  if (marker.resultSha256 !== resultSha256) return reject('RESULT_HASH_MISMATCH')
  if (result.output) {
    if (result.output.path !== video.outputPath) return reject('OUTPUT_UNSAFE')
    const observed = input.outputObservation
    if (!observed || observed.status !== 'observed') return reject('FILE_OBSERVATION_FAILED')
    if (observed.confinement !== 'verified' || observed.fileType !== 'regular') return reject('OUTPUT_UNSAFE')
    if (observed.relativePath !== video.outputPath || observed.sha256 !== result.output.sha256
      || observed.sizeBytes !== result.output.sizeBytes) return reject('OUTPUT_MISMATCH')
    if (observed.mediaIntegrity !== 'passed' || observed.planChecks !== 'passed') return reject('OUTPUT_CHECK_FAILED')
  }
  return {
    decision: 'candidate', outcome: result.sdkResult.status, taskVideoId: result.taskVideoId,
    errorCode: result.sdkResult.errorCode, manifestSha256: input.manifest.sha256, resultSha256,
    fencingToken: manifest.fencingToken,
  }
}
