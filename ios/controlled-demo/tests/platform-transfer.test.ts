import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { ProcessRunner } from '../../../apps/api/src/process.js'
import { IosAfcClient } from '../../../apps/api/src/execution/ios-afc-client.js'
import { IosDeviceClient } from '../../../apps/api/src/execution/ios-device-client.js'
import { IosAfcDemoTransport, type IosDemoDeviceGate } from '../../../apps/api/src/execution/ios-afc-demo-transport.js'
import { IosDemoProtocolAdapter } from '../../../apps/api/src/execution/ios-demo-protocol-adapter.js'
import { IosExecutionLedger, initializeIosExecutionLedger, type IosQueuedRun } from '../../../apps/api/src/execution/ios-execution-ledger.js'
import { IosProtocolWorker } from '../../../apps/api/src/execution/ios-protocol-worker.js'
import { IosResultFiles } from '../../../apps/api/src/execution/ios-result-files.js'

// Real adapter/transport/client mappings and unchanged native runner. Phone filesystem,
// CLI/device gate, SDK and media/plan checks are FAKE. No device library or xcrun runs.
const source = process.env.VSD_DEMO_SOURCE ?? '/Users/hanzhen/Downloads/苹果demo测试/VideoStabilizerDemo'
const available = process.platform === 'darwin' && existsSync(join(source, 'VideoPostProcessorSDK.framework/Headers/VideoPostProcessorSDK.h'))
const test = available ? it : it.skip
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
let base: string, binary: string
const roots: string[] = []; const databases: DatabaseSync[] = []
beforeAll(() => {
  if (!available) return
  base = mkdtempSync(join(realpathSync(tmpdir()), 'vsd-platform-transfer-'))
  const bundle = join(base, 'NativeHarness.app/Contents'); const resources = join(bundle, 'Resources')
  mkdirSync(join(bundle, 'MacOS'), { recursive: true }); mkdirSync(resources)
  writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.morphoinc.VideoStabilizerDemoAPO</string><key>CFBundleExecutable</key><string>NativeHarness</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
  for (const name of ['g2_eis_calibration.bin', 'morpho_ldc.bin', 'morpho_video_denoiser_setting.xml', 'morpho_video_wdr_setting.xml']) writeFileSync(join(resources, name), 'fake-host-resource')
  binary = join(bundle, 'MacOS/NativeHarness')
  const compiled = spawnSync('/usr/bin/clang', ['-fobjc-arc', '-Werror', '-Wno-deprecated-declarations', '-F', source,
    '-I', resolve('ios/controlled-demo'), '-framework', 'Foundation', resolve('ios/controlled-demo/VSDManifestRunner.m'),
    resolve('ios/controlled-demo/tests/NativeHarness.m'), '-o', binary], { encoding: 'utf8', timeout: 30_000 })
  expect(compiled.status, compiled.stderr).toBe(0)
}, 35_000)
afterEach(() => {
  databases.splice(0).forEach(db => db.close())
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }))
})
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }) })

async function fixture(mode: 'ok' | 'transfer-corrupt' | 'post-readback-corrupt' = 'ok') {
  const root = mkdtempSync(join(base, 'case-')); roots.push(root)
  const documents = join(root, 'phone/Documents'); mkdirSync(documents, { recursive: true })
  writeFileSync(join(documents, 'unrelated.mp4'), 'must-not-be-tested')
  const now = () => new Date().toISOString()
  const queued: IosQueuedRun = {
    taskId: 'task-1', deviceRunId: 'run-1', deviceId: 'iphone-1', deadlineAt: new Date(Date.now() + 600_000).toISOString(),
    environment: {
      application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', preparationMode: 'xcode_project' },
      sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'controlled-demo', version: '1' },
      protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
    }, videos: [1, 2].map(i => ({ taskVideoId: `video-${i}`, artifactId: `input-${i}`, inputSha256: hash(`input-${i}`), sizeBytes: 7, sequence: i })),
  }
  const db = new DatabaseSync(':memory:'); databases.push(db); initializeIosExecutionLedger(db)
  const ledger = new IosExecutionLedger(db, { now, protocolSupported: true }); ledger.queue(queued)
  const collected = join(root, 'collected'); mkdirSync(collected)
  const files = await IosResultFiles.open(collected, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const calls: string[] = []
  const report: { native?: { error: string | null; initialized: number; processed: number; released: number } } = {}
  const phonePath = (path: string) => {
    expect(path.startsWith('Documents/compat-platform/attempts/')).toBe(true)
    const target = resolve(root, 'phone', path)
    expect(target.startsWith(documents + sep)).toBe(true)
    return target
  }
  const runner: ProcessRunner = { run: async (command, args) => {
    if (command === 'xcrun') {
      calls.push('launch')
      const url = new URL(args[args.indexOf('--payload-url') + 1])
      expect(url.protocol).toBe('morpho-stabilizer:'); expect(url.hostname).toBe('run')
      expect(args.at(-1)).toBe(queued.environment.application.bundleId)
      const manifest = phonePath('Documents/' + url.searchParams.get('manifest'))
      if (mode === 'post-readback-corrupt') writeFileSync(join(manifest, '../inputs/video-1.mp4'), 'changed')
      const result = spawnSync(binary, [documents, manifest, url.searchParams.get('sha256')!],
        { encoding: 'utf8', env: { ...process.env, VSD_TEST_MODE: 'ok' }, timeout: 10_000 })
      expect(result.status, result.stderr).toBe(0); report.native = JSON.parse(result.stdout)
      return { code: 0, stdout: 'Launched fake phone native runner', stderr: '' }
    }
    // Interpret only the bound client's controlled commands; never spawn Python.
    expect(command).toBe('fake-afc-python'); expect(args.slice(0, 4)).toEqual(['/trusted/fake-helper.py', args[1], 'fake-udid', queued.environment.application.bundleId])
    const action = args[1]; calls.push(`${action}:${action === 'push-exclusive' ? args[5] : args[4]}`)
    if (action === 'prepare-attempt') {
      const target = phonePath(args[4]); mkdirSync(target, { recursive: true })
      for (const child of ['inputs', 'outputs', 'results']) mkdirSync(join(target, child))
    } else if (action === 'push-exclusive') {
      const bytes = readFileSync(args[4]); expect(bytes.length).toBeLessThanOrEqual(Number(args[6]))
      writeFileSync(phonePath(args[5]), mode === 'transfer-corrupt' && args[5].includes('/inputs/') ? Buffer.from('changed') : bytes, { flag: 'wx' })
    } else if (action === 'pull-bounded') {
      const target = phonePath(args[4])
      if (!existsSync(target)) return { code: 3, stdout: '', stderr: '' }
      const bytes = readFileSync(target); expect(bytes.length).toBeLessThanOrEqual(Number(args[6]))
      writeFileSync(args[5], bytes, { flag: 'wx' })
    } else if (action === 'cleanup-attempt') rmSync(phonePath(args[4]), { recursive: true })
    else throw new Error(`Unexpected device command: ${action}`)
    return { code: 0, stdout: '', stderr: '' }
  } }
  const gate: IosDemoDeviceGate = {
    probe: async request => ({ status: 'ready', deviceId: request.deviceId, applicationSha256: queued.environment.application.sha256,
      protocol: queued.environment.protocol, observedAt: now() }),
    runExclusive: async (_scope, _signal, operation) => operation(), stop: async () => ({ noActiveOperations: true }),
  }
  const transport = new IosAfcDemoTransport({ deviceId: queued.deviceId, gate,
    afc: new IosAfcClient(runner, { afcPythonPath: 'fake-afc-python', afcToolPath: '/trusted/fake-helper.py' }, 'fake-udid', queued.environment.application.bundleId),
    device: new IosDeviceClient('fake-udid', runner) })
  const adapter = new IosDemoProtocolAdapter({ ledger, files, transport, runnerNodeId: 'node-1', now,
    artifacts: { read: async identity => Buffer.from(identity.artifactId) } })
  const worker = new IosProtocolWorker({ ledger, files, adapter, runnerNodeId: 'node-1', leaseDurationMs: 60_000, operationTimeoutMs: 15_000 })
  return { documents, ledger, files, adapter, worker, calls, report }
}

test('platform transfer → readback → native Demo reads both videos → results collected (fake device/SDK)', async () => {
  const s = await fixture(); const attempt = await s.worker.start('run-1')
  expect(s.report.native).toMatchObject({ error: null, initialized: 2, processed: 2, released: 2 })
  expect(s.calls.map(call => call.split(':')[0])).toEqual(['prepare-attempt', 'push-exclusive', 'push-exclusive', 'push-exclusive', 'pull-bounded', 'pull-bounded', 'pull-bounded', 'launch'])
  for (const video of attempt.manifest.manifest.videos) {
    expect(readFileSync(join(s.documents, 'compat-platform', video.inputPath), 'utf8')).toBe(video.artifactId)
    expect(await s.adapter.collectOutputs(attempt.manifest, video.taskVideoId, new AbortController().signal)).toEqual({ status: 'imported' })
    expect(await s.worker.collect('run-1', attempt.attemptId, video.taskVideoId)).toMatchObject({ decision: 'accepted', outcome: 'passed' })
  }
  expect(s.ledger.readRun('run-1')).toMatchObject({ lifecycle: 'finished', conclusion: 'passed' })
  expect(s.ledger.readResults(attempt.attemptId)).toHaveLength(2)
  await s.worker.cleanup('run-1'); expect(s.ledger.readLease('iphone-1')).toBeNull()
  expect(existsSync(join(s.documents, 'compat-platform/attempts', attempt.attemptId))).toBe(false)
  expect(readFileSync(join(s.documents, 'unrelated.mp4'), 'utf8')).toBe('must-not-be-tested')
})

test('same-size AFC corruption blocks launch through the concrete transport', async () => {
  const s = await fixture('transfer-corrupt')
  await expect(s.worker.start('run-1')).rejects.toThrow('INPUT_TRANSFER_IDENTITY_MISMATCH')
  expect(s.calls).not.toContain('launch'); expect(s.report.native).toBeUndefined()
  expect(s.ledger.readLease('iphone-1')).not.toBeNull()
})

test('native Demo rechecks bytes changed after successful host readback, before any SDK call', async () => {
  const s = await fixture('post-readback-corrupt'); const attempt = await s.worker.start('run-1')
  expect(s.report.native).toMatchObject({ error: 'INPUT_IDENTITY_MISMATCH', initialized: 0, processed: 0 })
  expect(await s.adapter.collectOutputs(attempt.manifest, 'video-1', new AbortController().signal)).toEqual({ status: 'pending' })
  expect(s.ledger.readResults(attempt.attemptId)).toEqual([])
  expect(s.ledger.readRun('run-1')?.lifecycle).toBe('running') // No forged success from a successful launch.
})
