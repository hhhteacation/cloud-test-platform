import { afterAll, beforeAll, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createIosExecutionManifest, evaluateIosResult, type IosManifestSpec } from '../../../apps/api/src/execution/ios-result-contract.js'

// Runs real Objective-C runner code on macOS with a fake SDK, never the supplied vendor binary.
// Optional local prerequisites are explicit; Linux CI cannot claim this native gate passed.
const source = process.env.VSD_DEMO_SOURCE ?? '/Users/hanzhen/Downloads/苹果demo测试/VideoStabilizerDemo'
const available = process.platform === 'darwin' && existsSync(join(source, 'VideoPostProcessorSDK.framework/Headers/VideoPostProcessorSDK.h'))
let base: string, binary: string, resources: string
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
beforeAll(() => {
  if (!available) return
  base = mkdtempSync(join(realpathSync(tmpdir()), 'vsd-native-'))
  const bundle = join(base, 'NativeHarness.app/Contents')
  mkdirSync(join(bundle, 'MacOS'), { recursive: true }); resources = join(bundle, 'Resources'); mkdirSync(resources)
  writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.morphoinc.VideoStabilizerDemoAPO</string><key>CFBundleExecutable</key><string>NativeHarness</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
  for (const name of ['g2_eis_calibration.bin', 'morpho_ldc.bin', 'morpho_video_denoiser_setting.xml', 'morpho_video_wdr_setting.xml']) writeFileSync(join(resources, name), 'fake-host-resource')
  binary = join(bundle, 'MacOS/NativeHarness')
  const compiled = spawnSync('/usr/bin/clang', ['-fobjc-arc', '-Werror', '-Wno-deprecated-declarations', '-F', source,
    '-I', resolve('ios/controlled-demo'), '-framework', 'Foundation', resolve('ios/controlled-demo/VSDManifestRunner.m'),
    resolve('ios/controlled-demo/tests/NativeHarness.m'), '-o', binary], { encoding: 'utf8', timeout: 30_000 })
  expect(compiled.status, compiled.stderr).toBe(0)
}, 35_000)
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }) })
function fixture(videoCount = 1) {
  const documents = mkdtempSync(join(base, 'docs-'))
  const root = join(documents, 'compat-platform/attempts/attempt-1'); mkdirSync(join(root, 'inputs'), { recursive: true })
  const now = Date.now()
  const spec: IosManifestSpec = {
    taskId: 'task-1', deviceRunId: 'run-1', attemptId: 'attempt-1', deviceId: 'iphone-1', leaseId: 'lease-1', fencingToken: 1,
    createdAt: new Date(now - 1000).toISOString(), deadlineAt: new Date(now + 60_000).toISOString(),
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'controlled-demo', version: '1' },
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: Array.from({ length: videoCount }, (_, i) => ({ taskVideoId: `video-${i + 1}`, artifactId: `input-${i + 1}`, inputSha256: hash('input'), sizeBytes: 5, sequence: i + 1 })),
  }
  const frozen = createIosExecutionManifest(spec)
  const path = join(root, 'test-manifest.json')
  writeFileSync(path, frozen.json)
  for (const v of spec.videos) writeFileSync(join(root, 'inputs', `${v.taskVideoId}.mp4`), 'input')
  return { documents, root, path, frozen }
}
type Fixture = ReturnType<typeof fixture>
function run(f: Fixture, mode = 'ok', expected = hash(readFileSync(f.path))) {
  const result = spawnSync(binary, [f.documents, f.path, expected], { env: { ...process.env, VSD_TEST_MODE: mode }, encoding: 'utf8', timeout: 10_000 })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}
function result(f: Fixture, video = 'video-1') {
  return JSON.parse(readFileSync(join(f.root, `results/${video}.json`), 'utf8'))
}
function mutate(f: Fixture, change: (m: any) => void) {
  const m = JSON.parse(readFileSync(f.path, 'utf8')); change(m); writeFileSync(f.path, JSON.stringify(m))
}
function noSdk(f: Fixture, expected?: string) {
  const r = run(f); expect(r.initialized).toBe(0); expect(r.error).not.toBeNull()
  if (expected) expect(r.error).toBe(expected)
  expect(existsSync(join(f.root, 'results/video-1.json.complete'))).toBe(false)
}
const test = available ? it : it.skip

test('executes the platform-generated manifest and publishes bytes accepted by the platform identity contract', () => {
  const f = fixture(); writeFileSync(join(f.documents, 'unrelated.mp4'), 'untouched')
  const r = run(f); expect(r.error).toBeNull(); expect(r.processed).toBe(1); expect(r.released).toBe(1)
  expect(r.runningAfterCompletion).toBe(false); expect(r.summary.idleConfirmed).toBe(true)
  const bytes = readFileSync(join(f.root, 'results/video-1.json'))
  const output = readFileSync(join(f.root, 'outputs/video-1.mp4'))
  const m = f.frozen.manifest
  const decision = evaluateIosResult({ manifest: f.frozen,
    authority: { taskId: m.taskId, deviceRunId: m.deviceRunId, attemptId: m.attemptId, deviceId: m.deviceId,
      leaseId: m.leaseId, fencingToken: m.fencingToken, leaseExpiresAt: m.deadlineAt, lifecycle: 'running', acceptedTaskVideoIds: [], protocolSupported: true, now: new Date().toISOString() },
    resultBytes: bytes, completionBytes: readFileSync(join(f.root, 'results/video-1.json.complete')),
    outputObservation: { status: 'observed', relativePath: m.videos[0].outputPath, sizeBytes: output.length, sha256: hash(output),
      confinement: 'verified', fileType: 'regular', mediaIntegrity: 'passed', planChecks: 'passed' } })
  // media/plan passed are deliberately fake: this is protocol interop, not video or SDK acceptance.
  expect(decision).toMatchObject({ decision: 'candidate', outcome: 'passed', taskVideoId: 'video-1' })
  expect(readFileSync(join(f.documents, 'unrelated.mp4'), 'utf8')).toBe('untouched')
})
test('processes manifest videos in sequence and never scans unrelated Documents inputs', () => {
  const f = fixture(2); const r = run(f); expect(r.summary.completedTaskVideoIds).toEqual(['video-1', 'video-2']); expect(r.processed).toBe(2)
})
test('rejects a wrong explicit manifest hash before calling SDK', () => { const f = fixture(); expect(run(f, 'ok', '0'.repeat(64)).error).toBe('MANIFEST_HASH_MISMATCH') })
test('rejects the old protocol', () => { const f = fixture(); mutate(f, m => { m.environment.protocol.id = 'morpho-video-stabilizer-ios' }); noSdk(f, 'MANIFEST_INVALID') })
test('rejects JSON duplicate keys/noncanonical bytes rather than repairing identity', () => {
  const f = fixture(); writeFileSync(f.path, readFileSync(f.path, 'utf8').replace('{', '{"taskId":"forged",')); noSdk(f, 'MANIFEST_NONCANONICAL')
})
test('rejects an extra manifest field', () => { const f = fixture(); mutate(f, m => { m.extra = true }); noSdk(f, 'MANIFEST_INVALID') })
test('rejects missing environment SDK identity', () => { const f = fixture(); mutate(f, m => { delete m.environment.sdk }); noSdk(f, 'MANIFEST_INVALID') })
test('rejects an unsupported test plan instead of silently using fixed SDK parameters', () => { const f = fixture(); mutate(f, m => { m.environment.testPlan.id = 'other-plan' }); noSdk(f, 'MANIFEST_INVALID') })
test('rejects escaped video paths', () => { const f = fixture(); mutate(f, m => { m.videos[0].inputPath = '../escape.mp4' }); noSdk(f, 'MANIFEST_INVALID') })
test('rejects malformed sequence and duplicate video IDs', () => { const f = fixture(2); mutate(f, m => { m.videos[1] = m.videos[0] }); noSdk(f, 'MANIFEST_INVALID') })
test('verifies all inputs before the first SDK call or result', () => { const f = fixture(2); writeFileSync(join(f.root, 'inputs/video-2.mp4'), 'bad'); noSdk(f, 'INPUT_IDENTITY_MISMATCH') })
test('rejects expired manifest before any SDK call', () => {
  const f = fixture(); const m = JSON.parse(f.frozen.json); m.createdAt = new Date(Date.now() - 10000).toISOString(); m.deadlineAt = new Date(Date.now() - 1000).toISOString();
  const { schemaVersion: _, videos, ...spec } = m
  const frozen = createIosExecutionManifest({ ...spec, videos: videos.map(({ inputPath: _i, outputPath: _o, resultPath: _r, ...v }: any) => v) })
  writeFileSync(f.path, frozen.json); noSdk(f, 'EXECUTION_TIMEOUT')
})
test('rejects symbolic link input files', () => { const f = fixture(); rmSync(join(f.root, 'inputs/video-1.mp4')); symlinkSync(f.path, join(f.root, 'inputs/video-1.mp4')); noSdk(f, 'INPUT_IDENTITY_MISMATCH') })
test('rejects hard-linked input files', () => { const f = fixture(); linkSync(join(f.root, 'inputs/video-1.mp4'), join(f.root, 'alias')); noSdk(f, 'INPUT_IDENTITY_MISMATCH') })
test('rejects symlinked output directories without following or deleting targets', () => {
  const f = fixture(); const outside = join(f.documents, 'outside'); mkdirSync(outside); symlinkSync(outside, join(f.root, 'outputs')); noSdk(f, 'OUTPUT_UNSAFE'); expect(readdirSync(outside)).toEqual([])
})
test('rejects symlinked result directories', () => {
  const f = fixture(); const outside = join(f.documents, 'outside'); mkdirSync(outside); symlinkSync(outside, join(f.root, 'results')); noSdk(f, 'OUTPUT_UNSAFE')
})
test('refuses to overwrite existing SDK output', () => {
  const f = fixture(); mkdirSync(join(f.root, 'outputs')); writeFileSync(join(f.root, 'outputs/video-1.mp4'), 'prior'); noSdk(f, 'OUTPUT_EXISTS'); expect(readFileSync(join(f.root, 'outputs/video-1.mp4'), 'utf8')).toBe('prior')
})
test('refuses to overwrite prior result snapshots or their marker', () => {
  const f = fixture(); mkdirSync(join(f.root, 'results')); writeFileSync(join(f.root, 'results/video-1.json'), 'prior'); noSdk(f, 'RESULT_EXISTS'); expect(readFileSync(join(f.root, 'results/video-1.json'), 'utf8')).toBe('prior')
})
test('records SDK initialization failure with null output', () => {
  const f = fixture(); const r = run(f, 'init-fail'); expect(r.error).toBeNull(); expect(r.processed).toBe(0); expect(result(f)).toMatchObject({ sdkResult: { status: 'failed', errorCode: 'SDK_INIT_-11' }, output: null })
})
test('records SDK process failure with null output', () => {
  const f = fixture(); run(f, 'process-fail'); expect(result(f)).toMatchObject({ sdkResult: { status: 'failed', errorCode: 'SDK_PROCESS_-12' }, output: null })
})
test('does not claim passed when SDK returns success but output is absent', () => {
  const f = fixture(); run(f, 'missing-output'); expect(result(f)).toMatchObject({ sdkResult: { status: 'failed', errorCode: 'OUTPUT_MISSING_OR_UNSAFE' }, output: null })
})
test('keeps busy and publishes no completion when teardown fails', () => {
  const f = fixture(); const r = run(f, 'uninit-fail'); expect(r.error).toBe('SDK_IDLE_UNPROVEN'); expect(r.runningAfterCompletion).toBe(true); expect(r.summary.idleConfirmed).toBe(false); expect(existsSync(join(f.root, 'results/video-1.json.complete'))).toBe(false)
})
test('cancellation retains busy until process actually returns and publishes no stale result', () => {
  const f = fixture(); const r = run(f, 'slow-stop'); expect(r.heldUntilProcessReturns).toBe(true); expect(r.duplicateRejected).toBe(true); expect(r.error).toBe('CANCELLED'); expect(r.released).toBe(1); expect(existsSync(join(f.root, 'results/video-1.json.complete'))).toBe(false)
})
