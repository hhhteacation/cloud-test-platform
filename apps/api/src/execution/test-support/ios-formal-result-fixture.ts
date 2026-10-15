import { iosExecutionAdmissionsMigration } from '../../database/migrations/030-ios-execution-admissions.js'
import { IosXcodeOutputArtifacts } from '../ios-xcode-output-artifacts.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PlatformDatabase } from '../../database.js'
import { IOS_REQUIRED_EXECUTION_GATES, IosTaskExecutionLeaseStore, type IosExecutionGateAssertion } from '../../database/stores/ios-task-execution-lease-store.js'
import { IosXcodeResultStore } from '../../database/stores/ios-xcode-result-store.js'
import type { IosXcodePreflight } from '../../ios/xcode-contract.js'
import { createIosExecutionManifest, type IosVideoResult, type IosOutputObservation } from '../ios-result-contract.js'

const now0 = '2026-10-13T01:00:00.000Z'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
function gates() {
  return Object.fromEntries(IOS_REQUIRED_EXECUTION_GATES.map(key => [key, true])) as IosExecutionGateAssertion['gates']
}

/** TEST ONLY: drops the closed activation trigger in an isolated temporary DB.
 * Simulated gates/validators must never be installed on a production database. */
export async function resultFixture(options: { phase?: 'acquired' | 'executing'; installationAdmission?: boolean } = {}) {
  if (options.installationAdmission && options.phase !== 'acquired') throw new Error('INSTALLATION_FIXTURE_REQUIRES_ACQUIRED_PHASE')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ios-formal-results-'))
  let clock = now0
  const db = new PlatformDatabase({ databasePath: path.join(directory, 'isolated.sqlite'), seedDevice: false })
  db.db.prepare(`INSERT INTO devices
    (id, name, manufacturer, os_version, api_level, architecture, execution_mode, eligible, serial, platform)
    VALUES ('iphone', 'iPhone 17 Pro', 'Apple', '26', 0, 'arm64', 'xctest', 1, '00008150-000404A80E62401C', 'ios')`).run()
  const video = db.artifacts.insert({ kind: 'video', originalName: 'clip.mp4', mimeType: 'video/mp4', storagePath: '/tmp/clip.mp4', sizeBytes: 4, sha256: hash('in-0') })
  const app = db.artifacts.insert({ kind: 'ios_app', originalName: 'Demo.app', mimeType: 'application/x-ios-app-directory', storagePath: '/tmp/Demo.app', sizeBytes: 4, sha256: 'e'.repeat(64), packageName: 'com.morphoinc.VideoStabilizerDemoAPO' })
  const spec: IosXcodePreflight['specification'] = {
    schemaVersion: 1, preparationMode: 'xcode_project',
    template: { id: 'demo', version: 'v1', snapshotSha256: 'a'.repeat(64) },
    build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO' },
    sdk: { name: 'SDK.framework', version: 'v1', sha256: 'b'.repeat(64) }, resources: { count: 0, sha256: 'c'.repeat(64) },
    protocolId: 'morpho-video-stabilizer-manifest-ios@1', deviceId: 'iphone', videos: [{ artifactId: video.id, sizeBytes: 4, sha256: video.sha256 }],
  }
  const video2 = db.artifacts.insert({ kind: 'video', originalName: 'clip2.mp4', mimeType: 'video/mp4', storagePath: '/tmp/clip2.mp4', sizeBytes: 5, sha256: hash('in-01') })
  spec.videos.push({ artifactId: video2.id, sha256: video2.sha256, sizeBytes: 5 })
  const specificationSha256 = digest(spec)
  const productSha256 = app.sha256
  const at = now0
  db.db.prepare(`INSERT INTO ios_xcode_preparations
    (id, request_id, request_sha256, specification_sha256, specification_json, blockers_json, status, created_at, updated_at)
    VALUES ('prep-1', ?, ?, ?, ?, '[]', 'awaiting_execution_gates', ?, ?)`).run(randomUUID(), specificationSha256, specificationSha256, JSON.stringify(spec), at, at)
  db.db.prepare(`INSERT INTO ios_xcode_builds
    (id, preparation_id, request_id, specification_sha256, status, created_at, updated_at, private_result_json)
    VALUES ('build-1', 'prep-1', ?, ?, 'accepted', ?, ?, '{}')`).run(randomUUID(), specificationSha256, at, at)
  db.db.prepare(`INSERT INTO ios_xcode_products(build_id, artifact_id, product_sha256, created_at)
    VALUES ('build-1', ?, ?, ?)`).run(app.id, productSha256, at)
  db.db.prepare(`INSERT INTO tasks
    (id, name, platform, apk_artifact_id, video_artifact_id, execution_mode, xcode_scheme, xcode_configuration,
     connection_mode, timeout_seconds, status, progress, created_at, updated_at)
    VALUES ('task-1', 'formal iOS task', 'ios', ?, ?, 'xcode_project', 'Demo', 'Debug', 'usb', 300, 'awaiting_gates', 0, ?, ?)`).run(app.id, video.id, at, at)
  db.db.prepare(`INSERT INTO device_runs(id, task_id, device_id, status, progress) VALUES ('run-1', 'task-1', 'iphone', 'queued', 0)`).run()
  db.db.prepare(`INSERT INTO ios_xcode_task_promotions
    (preparation_id, build_id, request_id, specification_sha256, product_sha256, task_id, created_at)
    VALUES ('prep-1', 'build-1', ?, ?, ?, 'task-1', ?)`).run(randomUUID(), specificationSha256, productSha256, at)
  db.db.prepare(`INSERT INTO ios_task_device_checks
    (id, request_id, task_id, device_id, target_key, owner_id, fencing_token, specification_sha256, product_sha256,
     status, created_at, deadline_at, finished_at, observation_json)
    VALUES ('check-1', ?, 'task-1', 'iphone', ?, 'probe-owner', 1, ?, ?, 'observed', ?, ?, ?, ?)`).run(
      randomUUID(), createHash('sha256').update('00008150-000404A80E62401C').digest('hex'), specificationSha256, productSha256,
      at, new Date(Date.parse(at) + 90_000).toISOString(), at,
      JSON.stringify({ status: 'prerequisites_observed', observedAt: at, blockers: [], appInstalled: true }),
    )
  db.videoExecutions.createMatrix({ taskId: 'task-1', videos: [video, video2].map(v => ({ artifactId: v.id, displayName: v.originalName })), deviceRuns: [{ id: 'run-1', deviceId: 'iphone' }], createdAt: at })
  // Migration 024 deliberately keeps this transition closed until the future
  // gate-opening service is wired. The fixture models that future transition.
  db.db.exec('DROP TRIGGER ios_xcode_task_activation_closed')
  db.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = 'task-1'").run()
  const leases = new IosTaskExecutionLeaseStore(db.db, () => clock)
  const assertion: IosExecutionGateAssertion = {
    checkId: 'check-1', target: { udid: '00008150-000404A80E62401C', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO' },
    specificationSha256, productSha256, observedAt: at, gates: gates(),
  }
  // Opt-in only: rehearse the unregistered migration in this isolated DB.
  // All existing result fixtures retain the original full-execution admission.
  if (options.installationAdmission) db.db.exec(iosExecutionAdmissionsMigration)
  const claim = options.installationAdmission
    ? leases.acquireForInstallation('task-1', 'run-1', randomUUID(), 'runner-1', assertion, 60_000).claim
    : leases.acquire('task-1', 'run-1', randomUUID(), 'runner-1', assertion, 60_000).claim
  if (options.phase !== 'acquired') {
    for (const phase of ['installing', 'transferring', 'launching', 'executing'] as const) leases.transition(claim, phase)
  }
  const executions = db.videoExecutions.listExecutionsForDeviceRun('task-1', 'run-1')
  const environment = {
    application: { artifactId: app.id, sha256: app.sha256, version: '1', bundleId: spec.build.bundleId, preparationMode: 'xcode_project' as const },
    sdk: { artifactId: 'sdk-1', sha256: spec.sdk.sha256, version: spec.sdk.version }, resources: [],
    template: { id: spec.template.id, version: spec.template.version }, protocol: { id: 'morpho-video-stabilizer-manifest-ios', version: '1' },
    testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired' as const,
  }
  const manifest = createIosExecutionManifest({ taskId: claim.taskId, deviceRunId: claim.runId, deviceId: claim.deviceId,
    attemptId: 'attempt-1', leaseId: claim.leaseId, fencingToken: claim.fencingToken, createdAt: now0,
    deadlineAt: new Date(Date.parse(now0) + 300_000).toISOString(), environment,
    videos: executions.map((v, i) => ({ taskVideoId: v.taskVideoId, artifactId: v.artifactId, sequence: i + 1,
      inputSha256: spec.videos[i].sha256, sizeBytes: spec.videos[i].sizeBytes })) })
  const results = new IosXcodeResultStore(db.db, leases, db.videoExecutions, { outputArtifacts: new IosXcodeOutputArtifacts(path.join(directory, 'artifacts')), now: () => clock, environmentFor: () => structuredClone(environment) })
  clock = new Date(Date.parse(now0) + 5_000).toISOString()
  const evidence = (index = 0, failed = false) => {
    const video = manifest.manifest.videos[index]
    const outputBytes = Buffer.from(`output-${index}`)
    const result: IosVideoResult = {
      schemaVersion: 'ios-video-result@1', taskId: claim.taskId, deviceRunId: claim.runId,
      deviceId: claim.deviceId, attemptId: manifest.manifest.attemptId, leaseId: claim.leaseId, fencingToken: claim.fencingToken,
      manifestSha256: manifest.sha256, taskVideoId: video.taskVideoId, inputSha256: video.inputSha256,
      environment: structuredClone(environment), startedAt: now0,
      completedAt: new Date(Date.parse(now0) + 1_000).toISOString(),
      sdkResult: failed ? { status: 'failed', errorCode: 'SDK_ERROR_42' } : { status: 'passed', errorCode: null },
      output: failed ? null : { path: video.outputPath, sha256: hash(outputBytes), sizeBytes: outputBytes.length },
    }
    const resultBytes = Buffer.from(JSON.stringify(result))
    const completionBytes = Buffer.from(JSON.stringify({ schemaVersion: 'ios-result-complete@1', attemptId: result.attemptId,
      taskVideoId: video.taskVideoId, manifestSha256: manifest.sha256, resultPath: video.resultPath, resultSha256: hash(resultBytes) }))
    const outputObservation: IosOutputObservation | undefined = failed ? undefined : {
      status: 'observed', relativePath: video.outputPath, sha256: hash(outputBytes), sizeBytes: outputBytes.length,
      confinement: 'verified', fileType: 'regular', mediaIntegrity: 'passed', planChecks: 'passed',
    }
    return { resultBytes, completionBytes, outputObservation, outputBytes: failed ? undefined : outputBytes }
  }
  const release = () => {
    leases.transition(claim, 'releasing')
    leases.release(claim, { leaseId: claim.leaseId, fencingToken: claim.fencingToken, target: assertion.target,
      noActiveOperations: true, observedAt: clock })
  }
  return { db, directory, leases, results, claim, manifest, executions, evidence, release, assertion,
    now: () => clock, setClock: (value: string) => { clock = value },
    close: async () => { db.close(); await rm(directory, { recursive: true, force: true }) },
  }
}
