import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  createIosExecutionManifest, evaluateIosResult,
  type IosManifestSpec, type IosResultAuthority, type IosOutputObservation, type IosVideoResult,
} from './ios-result-contract.js'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value))

function spec(): IosManifestSpec {
  return {
    taskId: 'task-1', deviceRunId: 'run-1', attemptId: 'attempt-1', deviceId: 'iphone-1',
    leaseId: 'lease-1', fencingToken: 7,
    createdAt: '2026-10-10T10:00:00.000Z', deadlineAt: '2026-10-10T10:10:00.000Z',
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.example.demo', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' },
      resources: [{ artifactId: 'resource-1', sha256: hash('resource'), version: '1' }],
      template: { id: 'template-1', version: '1' }, protocol: { id: 'ios-demo', version: '1' },
      testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    },
    videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 123, sequence: 1 }],
  }
}

function fixture(source = spec()) {
  const manifest = createIosExecutionManifest(source)
  const authority: IosResultAuthority = {
    taskId: 'task-1', deviceRunId: 'run-1', attemptId: 'attempt-1', deviceId: 'iphone-1',
    leaseId: 'lease-1', fencingToken: 7, leaseExpiresAt: '2026-10-10T10:06:00.000Z',
    lifecycle: 'running', acceptedTaskVideoIds: [], protocolSupported: true,
    now: '2026-10-10T10:05:00.000Z',
  }
  const result: IosVideoResult = {
    schemaVersion: 'ios-video-result@1', taskId: 'task-1', deviceRunId: 'run-1',
    attemptId: 'attempt-1', deviceId: 'iphone-1', leaseId: 'lease-1', fencingToken: 7,
    manifestSha256: manifest.sha256, taskVideoId: 'video-1', inputSha256: hash('input'),
    environment: structuredClone(manifest.manifest.environment),
    startedAt: '2026-10-10T10:01:00.000Z', completedAt: '2026-10-10T10:04:00.000Z',
    sdkResult: { status: 'passed', errorCode: null },
    output: { path: manifest.manifest.videos[0].outputPath, sizeBytes: 42, sha256: hash('output') },
  }
  const outputObservation: IosOutputObservation = {
    status: 'observed', relativePath: result.output!.path, sizeBytes: 42, sha256: hash('output'),
    confinement: 'verified', fileType: 'regular', mediaIntegrity: 'passed', planChecks: 'passed',
  }
  const bundle = () => {
    const resultBytes = bytes(result)
    return {
      resultBytes,
      completionBytes: bytes({
        schemaVersion: 'ios-result-complete@1', attemptId: result.attemptId,
        taskVideoId: result.taskVideoId, manifestSha256: manifest.sha256,
        resultPath: (manifest.manifest.videos.find(video => video.taskVideoId === result.taskVideoId) ?? manifest.manifest.videos[0]).resultPath, resultSha256: hash(resultBytes),
      }),
    }
  }
  return { manifest, authority, result, outputObservation, bundle }
}

describe('iOS offline execution/result contract', () => {
  it('freezes an isolated manifest with content identity independent of object key order', () => {
    const source = spec()
    const first = createIosExecutionManifest(source)
    const reordered = createIosExecutionManifest(Object.fromEntries(Object.entries(source).reverse()) as IosManifestSpec)
    expect(first.sha256).toBe(reordered.sha256)
    expect(hash(first.json)).toBe(first.sha256)
    expect(first.manifest.videos[0]).toMatchObject({
      inputPath: 'attempts/attempt-1/inputs/video-1.mp4',
      outputPath: 'attempts/attempt-1/outputs/video-1.mp4',
      resultPath: 'attempts/attempt-1/results/video-1.json',
    })
    source.environment.sdk.version = 'mutated'
    expect(first.manifest.environment.sdk.version).toBe('1')
    expect(Object.isFrozen(first.manifest.environment.sdk)).toBe(true)
  })

  it('accepts only a candidate after identity, completion hash and observed checks all pass', () => {
    const f = fixture()
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({
      decision: 'candidate', outcome: 'passed', taskVideoId: 'video-1', errorCode: null,
      manifestSha256: f.manifest.sha256, resultSha256: hash(f.bundle().resultBytes), fencingToken: 7,
    })
  })
})


describe('current control-plane authority', () => {
  it.each([
    ['cancelled', { lifecycle: 'cancelled' }, 'ATTEMPT_CANCELLED'],
    ['timed out', { lifecycle: 'timed_out' }, 'EXECUTION_TIMEOUT'],
    ['completed', { lifecycle: 'completed' }, 'ATTEMPT_TERMINAL'],
    ['unsupported protocol', { protocolSupported: false }, 'PROTOCOL_UNSUPPORTED'],
    ['deadline equality', { now: '2026-10-10T10:10:00.000Z' }, 'EXECUTION_TIMEOUT'],
    ['lease equality', { now: '2026-10-10T10:06:00.000Z' }, 'LEASE_EXPIRED'],
    ['newer fencing token', { fencingToken: 8 }, 'FENCING_MISMATCH'],
    ['older fencing token', { fencingToken: 6 }, 'FENCING_MISMATCH'],
    ['another task', { taskId: 'task-2' }, 'FENCING_MISMATCH'],
    ['another run', { deviceRunId: 'run-2' }, 'FENCING_MISMATCH'],
    ['another attempt', { attemptId: 'attempt-2' }, 'FENCING_MISMATCH'],
    ['another device', { deviceId: 'iphone-2' }, 'FENCING_MISMATCH'],
    ['another lease', { leaseId: 'lease-2' }, 'FENCING_MISMATCH'],
    ['persistently committed video', { acceptedTaskVideoIds: ['video-1'] }, 'RESULT_DUPLICATE'],
    ['invalid trusted time', { now: 'not-a-date' }, 'AUTHORITY_INVALID'],
    ['unknown lifecycle', { lifecycle: 'ready' }, 'AUTHORITY_INVALID'],
    ['invalid lease time', { leaseExpiresAt: 'not-a-date' }, 'AUTHORITY_INVALID'],
  ])('rejects %s even when result and completion marker are valid', (_name, changes, code) => {
    const f = fixture()
    Object.assign(f.authority, changes)
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code })
  })

  it('does not turn an offline candidate into a remembered commit', () => {
    const f = fixture()
    const input = { ...f, ...f.bundle() }
    expect(evaluateIosResult(input).decision).toBe('candidate')
    expect(evaluateIosResult(input).decision).toBe('candidate')
    f.authority.acceptedTaskVideoIds = ['video-1']
    expect(evaluateIosResult(input)).toEqual({ decision: 'reject', code: 'RESULT_DUPLICATE' })
  })
})

describe('result time envelope', () => {
  it.each([
    ['before manifest creation', { startedAt: '2026-10-10T09:59:59.999Z' }],
    ['completion before start', { completedAt: '2026-10-10T10:00:59.999Z' }],
    ['future completion', { completedAt: '2026-10-10T10:05:00.001Z' }],
    ['start at the deadline', { startedAt: '2026-10-10T10:10:00.000Z' }],
    ['completion at the deadline', { completedAt: '2026-10-10T10:10:00.000Z' }],
  ])('rejects %s rather than trusting Demo timestamps', (_name, changes) => {
    const f = fixture()
    Object.assign(f.result, changes)
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })

  it('allows start at creation and completion at trusted now', () => {
    const f = fixture()
    f.result.startedAt = f.manifest.manifest.createdAt
    f.result.completedAt = f.authority.now
    expect(evaluateIosResult({ ...f, ...f.bundle() }).decision).toBe('candidate')
  })
})

describe('unambiguous UTF-8 result publication', () => {
  it('rejects duplicate JSON identity keys even if the final value matches', () => {
    const f = fixture()
    const resultBytes = Buffer.from(JSON.stringify(f.result).replace('"taskId":"task-1"', '"taskId":"old-task","taskId":"task-1"'))
    const marker = JSON.parse(f.bundle().completionBytes.toString())
    marker.resultSha256 = hash(resultBytes)
    expect(evaluateIosResult({ ...f, resultBytes, completionBytes: bytes(marker) }))
      .toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })

  it('rejects duplicate completion-marker keys', () => {
    const f = fixture()
    const completionBytes = Buffer.from(f.bundle().completionBytes.toString().replace('"attemptId":"attempt-1"', '"attemptId":"old","attemptId":"attempt-1"'))
    expect(evaluateIosResult({ ...f, ...f.bundle(), completionBytes }))
      .toEqual({ decision: 'reject', code: 'COMPLETION_MARKER_INVALID' })
  })

  it('rejects a UTF-8 BOM rather than silently normalizing received bytes', () => {
    const f = fixture()
    const resultBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), f.bundle().resultBytes])
    const marker = JSON.parse(f.bundle().completionBytes.toString())
    marker.resultSha256 = hash(resultBytes)
    expect(evaluateIosResult({ ...f, resultBytes, completionBytes: bytes(marker) }))
      .toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })
})

describe('manifest-bound result identity', () => {
  const changes: [string, (result: IosVideoResult) => void][] = [
    ['task', result => { result.taskId = 'task-2' }],
    ['run', result => { result.deviceRunId = 'run-2' }],
    ['attempt', result => { result.attemptId = 'attempt-2' }],
    ['device', result => { result.deviceId = 'iphone-2' }],
    ['lease', result => { result.leaseId = 'lease-2' }],
    ['fencing token', result => { result.fencingToken = 8 }],
    ['manifest hash', result => { result.manifestSha256 = hash('old-manifest') }],
    ['unknown video', result => { result.taskVideoId = 'video-2' }],
    ['input hash', result => { result.inputSha256 = hash('other-input') }],
    ['app artifact', result => { result.environment.application.artifactId = 'app-2' }],
    ['app hash', result => { result.environment.application.sha256 = hash('other-app') }],
    ['app version', result => { result.environment.application.version = '2' }],
    ['bundle identity', result => { result.environment.application.bundleId = 'com.example.other' }],
    ['SDK artifact', result => { result.environment.sdk.artifactId = 'sdk-2' }],
    ['SDK hash', result => { result.environment.sdk.sha256 = hash('other-sdk') }],
    ['SDK version', result => { result.environment.sdk.version = '2' }],
    ['resource hash', result => { result.environment.resources[0].sha256 = hash('other-resource') }],
    ['resource version', result => { result.environment.resources[0].version = '2' }],
    ['missing resource', result => { result.environment.resources = [] }],
    ['template identity', result => { result.environment.template!.id = 'template-2' }],
    ['template version', result => { result.environment.template!.version = '2' }],
    ['protocol identity', result => { result.environment.protocol.id = 'other-protocol' }],
    ['protocol version', result => { result.environment.protocol.version = '2' }],
    ['plan identity', result => { result.environment.testPlan.id = 'other-plan' }],
    ['plan version', result => { result.environment.testPlan.version = '2' }],
    ['connection actually used', result => { result.environment.actualConnection = 'network' }],
    ['preparation mode', result => { result.environment.application.preparationMode = 'ipa'; result.environment.template = null }],
  ]
  it.each(changes)('rejects changed %s even with a freshly matching completion hash', (_name, change) => {
    const f = fixture()
    change(f.result)
    expect(evaluateIosResult({ ...f, ...f.bundle() }))
      .toEqual({ decision: 'reject', code: 'RESULT_IDENTITY_MISMATCH' })
  })

  it('keeps video results isolated within one multi-video attempt', () => {
    const source = spec()
    source.videos.push({ taskVideoId: 'video-2', artifactId: 'input-2', inputSha256: hash('input-2'), sizeBytes: 321, sequence: 2 })
    const f = fixture(source)
    f.authority.acceptedTaskVideoIds = ['video-1']
    f.result.taskVideoId = 'video-2'
    f.result.inputSha256 = hash('input-2')
    f.result.output!.path = f.manifest.manifest.videos[1].outputPath
    f.outputObservation = { ...f.outputObservation, relativePath: f.result.output!.path }
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toMatchObject({ decision: 'candidate', taskVideoId: 'video-2' })
    f.result.output!.path = f.manifest.manifest.videos[0].outputPath
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code: 'OUTPUT_UNSAFE' })
  })
})

describe('completion marker and exact received bytes', () => {
  it('requires a completion marker, not just a readable result file', () => {
    const f = fixture()
    expect(evaluateIosResult({ ...f, resultBytes: f.bundle().resultBytes }))
      .toEqual({ decision: 'reject', code: 'COMPLETION_MARKER_MISSING' })
  })

  it.each([
    ['schema', { schemaVersion: 'ios-result-complete@2' }],
    ['attempt', { attemptId: 'old-attempt' }],
    ['video', { taskVideoId: 'video-2' }],
    ['manifest', { manifestSha256: hash('other-manifest') }],
    ['result path', { resultPath: 'attempts/other/results/video-1.json' }],
    ['path traversal', { resultPath: '../results/video-1.json' }],
    ['unknown key', { extra: 'not-in-contract' }],
  ])('rejects a marker with changed %s', (_name, change) => {
    const f = fixture()
    const marker = Object.assign(JSON.parse(f.bundle().completionBytes.toString()), change)
    expect(evaluateIosResult({ ...f, ...f.bundle(), completionBytes: bytes(marker) }))
      .toEqual({ decision: 'reject', code: 'COMPLETION_MARKER_INVALID' })
  })

  it('rejects a changed raw byte stream even if parsed JSON is identical', () => {
    const f = fixture()
    const bundle = f.bundle()
    expect(evaluateIosResult({ ...f, ...bundle, resultBytes: Buffer.concat([bundle.resultBytes, Buffer.from('\n')]) }))
      .toEqual({ decision: 'reject', code: 'RESULT_HASH_MISMATCH' })
  })

  it('allows harmless JSON whitespace only when the marker hashes those exact bytes', () => {
    const f = fixture()
    const resultBytes = Buffer.from(JSON.stringify(f.result, null, 2) + '\n')
    const marker = JSON.parse(f.bundle().completionBytes.toString())
    marker.resultSha256 = hash(resultBytes)
    expect(evaluateIosResult({ ...f, resultBytes, completionBytes: bytes(marker) }))
      .toMatchObject({ decision: 'candidate', resultSha256: hash(resultBytes) })
  })

  it.each([Buffer.from('{'), Buffer.alloc(0), Buffer.alloc(4097, 32), Buffer.from([0xc3, 0x28]), bytes([]), bytes(null)])(
    'rejects malformed, oversized, empty or non-object completion bytes %#', completionBytes => {
      const f = fixture()
      expect(evaluateIosResult({ ...f, ...f.bundle(), completionBytes }))
        .toEqual({ decision: 'reject', code: 'COMPLETION_MARKER_INVALID' })
    },
  )
})

describe('result schema and SDK business outcome', () => {
  it.each([undefined, Buffer.from('{'), Buffer.alloc(0), Buffer.alloc(65537, 32), Buffer.from([0xc3, 0x28]), bytes([]), bytes(null)])(
    'fails closed for missing, truncated, oversized, invalid UTF-8 or non-object result %#', resultBytes => {
      const f = fixture()
      expect(evaluateIosResult({ ...f, ...f.bundle(), resultBytes }))
        .toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
    },
  )

  it.each([
    ['unknown schema', { schemaVersion: 'ios-video-result@2' }],
    ['unexpected field', { success: true }],
    ['passed with error', { sdkResult: { status: 'passed', errorCode: 'SDK_ERROR' } }],
    ['passed without output', { output: null }],
    ['failed without an error', { sdkResult: { status: 'failed', errorCode: null }, output: null }],
    ['failed with output', { sdkResult: { status: 'failed', errorCode: 'SDK_ERROR' } }],
    ['unknown status', { sdkResult: { status: 'ok', errorCode: null } }],
    ['empty output', { output: { path: 'x', sizeBytes: 0, sha256: hash('') } }],
    ['invalid timestamp', { startedAt: '2026-10-10T10:01:00Z' }],
  ])('rejects %s', (_name, changes) => {
    const f = fixture()
    Object.assign(f.result, changes)
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })

  it('admits an SDK failure as a failed candidate, never as a successful execution', () => {
    const f = fixture()
    f.result.sdkResult = { status: 'failed', errorCode: 'SDK_PROCESSING_FAILED' }
    f.result.output = null
    expect(evaluateIosResult({ ...f, ...f.bundle(), outputObservation: undefined })).toMatchObject({
      decision: 'candidate', outcome: 'failed', errorCode: 'SDK_PROCESSING_FAILED', taskVideoId: 'video-1',
    })
  })

  it('supports IPA identity with no Xcode template', () => {
    const source = spec()
    source.environment.application.preparationMode = 'ipa'
    source.environment.template = null
    const f = fixture(source)
    expect(evaluateIosResult({ ...f, ...f.bundle() }).decision).toBe('candidate')
  })
})

describe('trusted output evidence, separate from SDK claims', () => {
  it.each([
    '/tmp/output.mp4', '../output.mp4', 'attempts/attempt-1/outputs/../video-1.mp4',
    'attempts\\attempt-1\\outputs\\video-1.mp4', 'attempts/attempt-1/outputs/%76ideo-1.mp4',
    'attempts/attempt-2/outputs/video-1.mp4', 'attempts/attempt-1/outputs/video-2.mp4',
  ])('rejects unconfined or other-execution output path %s', path => {
    const f = fixture()
    f.result.output!.path = path
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code: 'OUTPUT_UNSAFE' })
  })

  it.each([
    ['unknown confinement', { confinement: 'unknown' }, 'OUTPUT_UNSAFE'],
    ['unsafe confinement', { confinement: 'unsafe' }, 'OUTPUT_UNSAFE'],
    ['symlink', { fileType: 'symlink' }, 'OUTPUT_UNSAFE'],
    ['not a regular file', { fileType: 'other' }, 'OUTPUT_UNSAFE'],
    ['another observed path', { relativePath: 'attempts/old/outputs/video-1.mp4' }, 'OUTPUT_MISMATCH'],
    ['different observed hash', { sha256: hash('different') }, 'OUTPUT_MISMATCH'],
    ['different observed size', { sizeBytes: 43 }, 'OUTPUT_MISMATCH'],
    ['broken media', { mediaIntegrity: 'failed' }, 'OUTPUT_CHECK_FAILED'],
    ['unknown media validity', { mediaIntegrity: 'unknown' }, 'OUTPUT_CHECK_FAILED'],
    ['failed plan checks', { planChecks: 'failed' }, 'OUTPUT_CHECK_FAILED'],
    ['unknown plan checks', { planChecks: 'unknown' }, 'OUTPUT_CHECK_FAILED'],
    ['observer failed', { status: 'failed' }, 'FILE_OBSERVATION_FAILED'],
  ])('rejects %s even when Demo says passed', (_name, changes, code) => {
    const f = fixture()
    Object.assign(f.outputObservation, changes)
    expect(evaluateIosResult({ ...f, ...f.bundle() })).toEqual({ decision: 'reject', code })
  })

  it('does not treat missing observation as an empty valid file', () => {
    const f = fixture()
    expect(evaluateIosResult({ ...f, ...f.bundle(), outputObservation: undefined }))
      .toEqual({ decision: 'reject', code: 'FILE_OBSERVATION_FAILED' })
  })

  it('does not mask a failed result or marker read with valid output metadata', () => {
    const f = fixture()
    expect(evaluateIosResult({ ...f, ...f.bundle(), observationFailed: true }))
      .toEqual({ decision: 'reject', code: 'FILE_OBSERVATION_FAILED' })
  })
})

describe('manifest schema and immutable identity', () => {
  const mutations: [string, (source: IosManifestSpec) => void][] = [
    ['path-like attempt id', source => { source.attemptId = '../old' }],
    ['encoded id', source => { source.deviceId = 'device%2Fother' }],
    ['backslash id', source => { source.taskId = 'task\\other' }],
    ['oversized id', source => { source.attemptId = 'a'.repeat(129) }],
    ['zero token', source => { source.fencingToken = 0 }],
    ['fractional token', source => { source.fencingToken = 1.5 }],
    ['unsafe integer token', source => { source.fencingToken = Number.MAX_SAFE_INTEGER + 1 }],
    ['zero input bytes', source => { source.videos[0].sizeBytes = 0 }],
    ['nonfinite size', source => { source.videos[0].sizeBytes = Infinity }],
    ['uppercase hash', source => { source.videos[0].inputSha256 = hash('input').toUpperCase() }],
    ['invalid artifact hash', source => { source.environment.sdk.sha256 = 'bad' }],
    ['invalid version', source => { source.environment.sdk.version = '../sdk' }],
    ['invalid bundle id', source => { source.environment.application.bundleId = '../app' }],
    ['no Xcode template', source => { source.environment.template = null }],
    ['IPA with Xcode template', source => { source.environment.application.preparationMode = 'ipa' }],
    ['duplicate resource', source => { source.environment.resources.push({ ...source.environment.resources[0] }) }],
    ['too many resources', source => { source.environment.resources = Array.from({ length: 33 }, (_, n) => ({ ...source.environment.sdk, artifactId: `r-${n}` })) }],
    ['unknown manifest field', source => { Object.assign(source, { inputPath: '/tmp/input.mp4' }) }],
    ['injected video path', source => { Object.assign(source.videos[0], { outputPath: '/tmp/output.mp4' }) }],
    ['unexpected environment field', source => { Object.assign(source.environment, { platform: 'ios' }) }],
    ['empty videos', source => { source.videos = [] }],
    ['duplicate video id', source => { source.videos.push({ ...source.videos[0], sequence: 2 }) }],
    ['sequence gap', source => { source.videos[0].sequence = 2 }],
    ['too many videos', source => { source.videos = Array.from({ length: 257 }, (_, n) => ({ ...source.videos[0], taskVideoId: `v-${n}`, sequence: n + 1 })) }],
    ['noncanonical time', source => { source.createdAt = '2026-10-10T10:00:00Z' }],
    ['nonexistent date', source => { source.createdAt = '2026-02-30T10:00:00.000Z' }],
    ['zero duration', source => { source.deadlineAt = source.createdAt }],
    ['reversed deadline', source => { source.deadlineAt = '2026-10-10T09:59:59.999Z' }],
    ['oversized serialized manifest', source => {
      source.attemptId = 'a'.repeat(128)
      source.videos = Array.from({ length: 256 }, (_, n) => ({ ...source.videos[0], taskVideoId: `v${n}-` + 'a'.repeat(120), artifactId: 'a'.repeat(128), sequence: n + 1 }))
    }],
  ]
  it.each(mutations)('does not emit a manifest with %s', (_name, mutate) => {
    const source = spec()
    mutate(source)
    expect(() => createIosExecutionManifest(source)).toThrow()
  })

  it('keeps resource array order as part of the manifest identity', () => {
    const source = spec()
    source.environment.resources.push({ ...source.environment.resources[0], artifactId: 'resource-2' })
    const first = createIosExecutionManifest(source)
    source.environment.resources.reverse()
    expect(createIosExecutionManifest(source).sha256).not.toBe(first.sha256)
  })

  it.each(['json', 'sha256', 'derived path', 'nested identity'])('rejects a forged descriptor with changed %s', change => {
    const f = fixture()
    const manifest = structuredClone(f.manifest)
    if (change === 'json') Object.assign(manifest, { json: manifest.json + ' ' })
    else if (change === 'sha256') Object.assign(manifest, { sha256: hash('fake') })
    else if (change === 'nested identity') manifest.manifest.environment.sdk.version = '2'
    else {
      const oldPath = manifest.manifest.videos[0].outputPath
      manifest.manifest.videos[0].outputPath = '/tmp/output.mp4'
      // Preserve canonical order and format: it is the path policy, not formatting, that must reject.
      Object.assign(manifest, { json: manifest.json.replace(JSON.stringify(oldPath), JSON.stringify('/tmp/output.mp4')) })
      Object.assign(manifest, { sha256: hash(manifest.json) })
    }
    expect(evaluateIosResult({ ...f, ...f.bundle(), manifest })).toEqual({ decision: 'reject', code: 'MANIFEST_INVALID' })
  })
})


describe('owned publication snapshots', () => {
  it.each(['result', 'completion'])('rejects a concurrently mutable shared-memory %s buffer', field => {
    const f = fixture()
    const bundle = f.bundle()
    const original = field === 'result' ? bundle.resultBytes : bundle.completionBytes
    const shared = new Uint8Array(new SharedArrayBuffer(original.length))
    shared.set(original)
    const input = { ...f, ...bundle, ...(field === 'result' ? { resultBytes: shared } : { completionBytes: shared }) }
    expect(evaluateIosResult(input)).toEqual({ decision: 'reject', code: field === 'result' ? 'RESULT_INVALID' : 'COMPLETION_MARKER_INVALID' })
  })

  it('accepts an owned Uint8Array slice using only its selected bytes', () => {
    const f = fixture()
    const bundle = f.bundle()
    const wrapped = Buffer.concat([Buffer.from('prefix'), bundle.resultBytes, Buffer.from('suffix')])
    const resultBytes = new Uint8Array(wrapped.buffer, wrapped.byteOffset + 6, bundle.resultBytes.length)
    expect(evaluateIosResult({ ...f, ...bundle, resultBytes }).decision).toBe('candidate')
  })

  it('rejects equivalent escaped duplicate keys', () => {
    const f = fixture()
    const resultBytes = Buffer.from(JSON.stringify(f.result).replace('"taskId":"task-1"', '"taskId":"task-1","task\\u0049d":"task-1"'))
    const marker = JSON.parse(f.bundle().completionBytes.toString())
    marker.resultSha256 = hash(resultBytes)
    expect(evaluateIosResult({ ...f, resultBytes, completionBytes: bytes(marker) }))
      .toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })

  it('rejects excessively nested JSON before interpreting its result fields', () => {
    const f = fixture()
    const resultBytes = Buffer.from('['.repeat(17) + '0' + ']'.repeat(17))
    expect(evaluateIosResult({ ...f, ...f.bundle(), resultBytes }))
      .toEqual({ decision: 'reject', code: 'RESULT_INVALID' })
  })
})
