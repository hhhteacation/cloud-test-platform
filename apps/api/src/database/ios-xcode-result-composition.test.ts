import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlatformDatabase, type PlatformDatabaseOptions } from '../database.js'
import { IosXcodeResultStore, type IosXcodeResultStoreOptions } from './stores/ios-xcode-result-store.js'
import { IosXcodeOutputArtifacts } from '../execution/ios-xcode-output-artifacts.js'
import { resultFixture } from '../execution/test-support/ios-formal-result-fixture.js'

let f: Awaited<ReturnType<typeof resultFixture>> | undefined
const databases: PlatformDatabase[] = []
const directories: string[] = []
afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  if (f) { await f.close(); f = undefined }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})
function database(options: PlatformDatabaseOptions = {}) {
  const db = new PlatformDatabase({ databasePath: ':memory:', seedDevice: false, ...options }); databases.push(db); return db
}

describe('explicit formal iOS result service composition', () => {
  it('fails closed when operator authority/storage is not configured, without changing Android stores', () => {
    const db = database()
    expect(() => db.iosXcodeResults).toThrow('IOS_XCODE_RESULT_SERVICE_NOT_CONFIGURED')
    expect(db.listVideoArtifacts()).toEqual([])
    expect(db.tasks).toBeDefined()
    expect(db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'ios_xcode_task_activation_closed'").get()).toBeDefined()
  })
  it('requires storage before even opening/migrating a database for invalid configuration', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ios-results-config-')); directories.push(dir)
    const file = path.join(dir, 'must-not-exist.sqlite')
    const options = { environmentFor: () => { throw new Error('unused') } } as NonNullable<PlatformDatabaseOptions['iosXcodeResults']>
    expect(() => database({ databasePath: file, iosXcodeResults: options })).toThrow('IOS_XCODE_RESULT_SERVICE_CONFIGURATION_INVALID')
    expect(existsSync(file)).toBe(false)
  })
  it('instantiates one explicit result store and keeps the activation guard closed', () => {
    const environmentFor = vi.fn(() => { throw new Error('no host observation') })
    const db = database({ iosXcodeResults: { environmentFor, outputArtifacts: { persist: vi.fn(), verify: vi.fn() } } })
    expect(db.iosXcodeResults).toBeInstanceOf(IosXcodeResultStore)
    expect(db.iosXcodeResults).toBe(db.iosXcodeResults)
    expect(environmentFor).not.toHaveBeenCalled()
    expect(db.db.prepare("SELECT name FROM sqlite_master WHERE name = 'ios_xcode_task_activation_closed'").get()).toBeDefined()
  })
  it('routes staging, release and atomic report publication through PlatformDatabase using cloned lease authority', async () => {
    f = await resultFixture(); const t = f
    const environmentFor = vi.fn<IosXcodeResultStoreOptions['environmentFor']>((spec, applicationArtifactId, claim) => {
      expect(applicationArtifactId).toBe(t.manifest.manifest.environment.application.artifactId)
      expect(claim).toEqual(t.claim)
      expect(claim).not.toBe(t.claim)
      expect(spec.deviceId).toBe(t.claim.deviceId)
      // Callback mutation cannot alter the worker claim or persisted specification.
      claim.ownerId = 'changed-in-callback'; spec.deviceId = 'changed-in-callback'
      return structuredClone(t.manifest.manifest.environment)
    })
    const db = database({ databasePath: path.join(t.directory, 'isolated.sqlite'), markInterruptedTasks: false,
      iosXcodeResults: { environmentFor, now: t.now, outputArtifacts: new IosXcodeOutputArtifacts(path.join(t.directory, 'composed-outputs')) } })
    // TEST ONLY: same durable DB, deterministic fixture clock, not simulated
    // production host gates or an alternative database implementation.
    vi.spyOn(db.iosTaskExecutionLeases, 'assertExecutable').mockImplementation(t.leases.assertExecutable.bind(t.leases))
    vi.spyOn(db.iosTaskExecutionLeases, 'assertResultFinalizable').mockImplementation(t.leases.assertResultFinalizable.bind(t.leases))
    vi.spyOn(db.iosTaskExecutionLeases, 'get').mockImplementation(t.leases.get.bind(t.leases))
    const results = db.iosXcodeResults
    results.begin(t.claim, t.manifest); t.leases.transition(t.claim, 'collecting')
    for (const [i, execution] of t.executions.entries()) results.accept(t.claim, execution.taskVideoId, t.evidence(i))
    expect(db.db.prepare('SELECT * FROM task_outputs').all()).toEqual([])
    t.release(); results.finalize(t.claim)
    expect(db.getReport(t.claim.taskId)?.conclusion).toBe('passed')
    expect(db.db.prepare('SELECT * FROM task_outputs').all()).toHaveLength(2)
    expect(t.claim.ownerId).toBe('runner-1')
    expect(environmentFor).toHaveBeenCalled()
  })
  it('propagates missing host authority, leaving no session or running video attempts', async () => {
    f = await resultFixture(); const t = f
    const db = database({ databasePath: path.join(t.directory, 'isolated.sqlite'), markInterruptedTasks: false,
      iosXcodeResults: { now: t.now, environmentFor: () => { throw new Error('IOS_XCODE_HOST_ENVIRONMENT_MISSING') },
        outputArtifacts: new IosXcodeOutputArtifacts(path.join(t.directory, 'composed-outputs')) } })
    vi.spyOn(db.iosTaskExecutionLeases, 'assertExecutable').mockImplementation(t.leases.assertExecutable.bind(t.leases))
    expect(() => db.iosXcodeResults.begin(t.claim, t.manifest)).toThrow('IOS_XCODE_HOST_ENVIRONMENT_MISSING')
    expect(db.db.prepare('SELECT * FROM ios_xcode_result_sessions').all()).toEqual([])
    expect(db.videoExecutions.listResultsForDeviceRun(t.claim.runId).map(v => v.status)).toEqual(['queued', 'queued'])
  })
})
