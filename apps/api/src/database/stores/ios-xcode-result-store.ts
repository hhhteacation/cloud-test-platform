import type { IosXcodeOutputArtifacts, PersistedIosOutputArtifact } from '../../execution/ios-xcode-output-artifacts.js'
import { ArtifactStore } from './artifact-store.js'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { IosXcodePreflight } from '../../ios/xcode-contract.js'
import {
  createIosExecutionManifest, evaluateIosResult, type FrozenIosManifest,
  type IosExecutionEnvironment, type IosResultAuthority, type IosResultEvaluationInput,
} from '../../execution/ios-result-contract.js'
import { createExecutionFailure } from '../../execution/execution-failures.js'
import type { IosExecutionLeaseClaim, IosTaskExecutionLeaseStore } from './ios-task-execution-lease-store.js'
import type { VideoExecutionStore } from './video-execution-store.js'
import { asString, type Row } from './shared.js'

export type IosXcodeResultEvidence = Pick<IosResultEvaluationInput, 'resultBytes' | 'completionBytes' | 'outputObservation'> & { outputBytes?: Uint8Array }
export interface IosXcodeResultStoreOptions {
  /** Trusted operator registry, never Demo/HTTP input. Must resolve resources,
   * SDK identities, protocol, test plan AND observed connection from the formal
   * specification and SAME lease/fence. This is synchronous: use a host-owned
   * captured snapshot, never perform phone I/O in result SQL transactions.
   * A missing/changed registry must throw, not use manifest data. */
  environmentFor(specification: IosXcodePreflight['specification'], applicationArtifactId: string, claim: IosExecutionLeaseClaim): IosExecutionEnvironment
  /** Explicit host-owned storage; missing configuration fails closed for successful results. */
  outputArtifacts?: Pick<IosXcodeOutputArtifacts, 'persist' | 'verify'>
  now?: () => string
}

/** Formal receipts are staged evidence, not successful runs. All terminal video
 * states are committed together only AFTER same-lease physical idle release.
 * No experimental ledger, phone I/O, or asynchronous validator runs in SQL. */
export class IosXcodeResultStore {
  private readonly now: () => string
  constructor(private readonly db: DatabaseSync,
    private readonly leases: Pick<IosTaskExecutionLeaseStore, 'assertExecutable' | 'assertResultFinalizable' | 'get'>,
    private readonly videos: VideoExecutionStore, private readonly options: IosXcodeResultStoreOptions) {
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = action(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private canonical(manifest: FrozenIosManifest): FrozenIosManifest {
    const { schemaVersion: _schema, videos, ...spec } = manifest.manifest
    const frozen = createIosExecutionManifest({ ...spec, videos: videos.map(({ inputPath: _in, outputPath: _out, resultPath: _res, ...v }) => v) })
    if (frozen.sha256 !== manifest.sha256 || frozen.json !== manifest.json || !isDeepStrictEqual(frozen.manifest, manifest.manifest)) {
      throw new Error('IOS_XCODE_MANIFEST_INVALID')
    }
    return frozen
  }

  private bind(claim: IosExecutionLeaseClaim, frozen: FrozenIosManifest) {
    const m = frozen.manifest
    if (m.taskId !== claim.taskId || m.deviceRunId !== claim.runId || m.deviceId !== claim.deviceId
      || m.leaseId !== claim.leaseId || m.fencingToken !== claim.fencingToken) throw new Error('IOS_XCODE_RESULT_IDENTITY_MISMATCH')
    const row = this.db.prepare(`SELECT prep.specification_json, t.apk_artifact_id
      FROM ios_xcode_task_promotions p JOIN ios_xcode_preparations prep ON prep.id = p.preparation_id
      JOIN tasks t ON t.id = p.task_id WHERE p.task_id = ?`).get(claim.taskId) as Row | undefined
    if (!row) throw new Error('IOS_XCODE_RESULT_SNAPSHOT_MISSING')
    const spec = JSON.parse(asString(row.specification_json)) as IosXcodePreflight['specification']
    const expected = this.options.environmentFor(structuredClone(spec), asString(row.apk_artifact_id), structuredClone(claim))
    if (!isDeepStrictEqual(expected, m.environment) || expected.application.bundleId !== claim.bundleId
      || expected.application.sha256 !== claim.productSha256 || expected.application.preparationMode !== 'xcode_project') {
      throw new Error('IOS_XCODE_RESULT_ENVIRONMENT_MISMATCH')
    }
    const executions = this.videos.listExecutionsForDeviceRun(claim.taskId, claim.runId)
    if (!executions.length || executions.length !== m.videos.length || spec.videos.length !== executions.length
      || m.videos.some((v, i) => v.taskVideoId !== executions[i].taskVideoId || v.sequence !== i + 1 || executions[i].sequence !== i
        || v.artifactId !== executions[i].artifactId || v.artifactId !== spec.videos[i].artifactId
        || v.inputSha256 !== spec.videos[i].sha256 || v.sizeBytes !== spec.videos[i].sizeBytes)) {
      throw new Error('IOS_XCODE_RESULT_VIDEO_MISMATCH')
    }
    return executions
  }

  private session(claim: IosExecutionLeaseClaim) {
    const row = this.db.prepare('SELECT * FROM ios_xcode_result_sessions WHERE lease_id = ?').get(claim.leaseId) as Row | undefined
    if (!row || row.finalized_at != null) throw new Error('IOS_XCODE_RESULT_SESSION_INVALID')
    const frozen = this.canonical({ manifest: JSON.parse(asString(row.manifest_json)), json: asString(row.manifest_json), sha256: asString(row.manifest_sha256) })
    this.bind(claim, frozen)
    return { frozen, attempts: JSON.parse(asString(row.video_attempts_json)) as Record<string, string> }
  }

  private authority(claim: IosExecutionLeaseClaim, frozen: FrozenIosManifest, accepted: readonly string[] = []): IosResultAuthority {
    // Acquisition deadline is stale after renewal. Read the current durable row.
    const lease = this.leases.get(claim.leaseId)
    if (!lease) throw new Error('IOS_XCODE_RESULT_SESSION_INVALID')
    return { taskId: claim.taskId, deviceRunId: claim.runId, deviceId: claim.deviceId,
      attemptId: frozen.manifest.attemptId, leaseId: claim.leaseId, fencingToken: claim.fencingToken,
      leaseExpiresAt: lease.leaseDeadlineAt, lifecycle: 'running', acceptedTaskVideoIds: accepted,
      protocolSupported: true, now: this.now() }
  }

  begin(claim: IosExecutionLeaseClaim, manifest: FrozenIosManifest): void {
    const frozen = this.canonical(manifest)
    this.transaction(() => {
      this.leases.assertExecutable(claim, 'executing')
      const executions = this.bind(claim, frozen)
      if (this.db.prepare('SELECT 1 FROM ios_xcode_result_sessions WHERE lease_id = ?').get(claim.leaseId)
        || executions.some(v => v.runStatus !== 'queued')) throw new Error('IOS_XCODE_RESULT_SESSION_EXISTS')
      const at = this.now()
      if (Date.parse(at) < Date.parse(frozen.manifest.createdAt) || Date.parse(at) >= Date.parse(frozen.manifest.deadlineAt)) {
        throw new Error('IOS_XCODE_RESULT_DEADLINE_INVALID')
      }
      const attempts: Record<string, string> = {}
      for (const execution of executions) {
        const attempt = this.videos.createAttempt(execution.videoRunResultId, { startedAt: at })
        attempts[execution.taskVideoId] = attempt.id
        if (!this.videos.setState({ videoRunResultId: execution.videoRunResultId, attemptId: attempt.id,
          runStatus: 'running', executionStatus: 'running', phase: 'processing', progress: 50, started: true })) {
          throw new Error('IOS_XCODE_RESULT_ATTEMPT_STALE')
        }
      }
      this.db.prepare(`INSERT INTO ios_xcode_result_sessions
        (lease_id, attempt_id, manifest_sha256, manifest_json, video_attempts_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(claim.leaseId, frozen.manifest.attemptId, frozen.sha256, frozen.json, JSON.stringify(attempts), at)
    })
  }

  accept(claim: IosExecutionLeaseClaim, taskVideoId: string, evidence: IosXcodeResultEvidence): void {
    // Snapshot evidence first. Host disk I/O happens outside BEGIN IMMEDIATE;
    // any concurrent lease/receipt change is rechecked before durable acceptance.
    const input: IosXcodeResultEvidence = {
      resultBytes: evidence.resultBytes && Buffer.from(evidence.resultBytes),
      completionBytes: evidence.completionBytes && Buffer.from(evidence.completionBytes),
      outputObservation: evidence.outputObservation && structuredClone(evidence.outputObservation),
      outputBytes: evidence.outputBytes && Buffer.from(evidence.outputBytes),
    }
    this.leases.assertExecutable(claim, 'collecting')
    const staged = this.session(claim)
    const accepted = (this.db.prepare('SELECT task_video_id FROM ios_xcode_result_receipts WHERE lease_id = ?').all(claim.leaseId) as Row[]).map(r => asString(r.task_video_id))
    const preliminary = evaluateIosResult({ manifest: staged.frozen, authority: this.authority(claim, staged.frozen, accepted), ...input })
    if (preliminary.decision !== 'candidate') throw new Error(`IOS_XCODE_RESULT_REJECTED:${preliminary.code}`)
    if (preliminary.taskVideoId !== taskVideoId) throw new Error('IOS_XCODE_RESULT_VIDEO_MISMATCH')
    let output: PersistedIosOutputArtifact | undefined
    if (preliminary.outcome === 'passed') {
      if (!input.outputBytes || !this.options.outputArtifacts || input.outputObservation?.status !== 'observed') throw new Error('IOS_XCODE_OUTPUT_STORAGE_REQUIRED')
      output = this.options.outputArtifacts.persist(input.outputBytes, input.outputObservation)
    }

    this.transaction(() => {
      this.leases.assertExecutable(claim, 'collecting')
      const { frozen } = this.session(claim)
      const currentAccepted = (this.db.prepare('SELECT task_video_id FROM ios_xcode_result_receipts WHERE lease_id = ?').all(claim.leaseId) as Row[]).map(r => asString(r.task_video_id))
      const decision = evaluateIosResult({ manifest: frozen, authority: this.authority(claim, frozen, currentAccepted), ...input })
      if (decision.decision !== 'candidate') throw new Error(`IOS_XCODE_RESULT_REJECTED:${decision.code}`)
      if (decision.taskVideoId !== taskVideoId || decision.outcome !== preliminary.outcome
        || decision.resultSha256 !== preliminary.resultSha256) throw new Error('IOS_XCODE_RESULT_SNAPSHOT_CHANGED')
      this.db.prepare(`INSERT INTO ios_xcode_result_receipts
        (lease_id, task_video_id, outcome, error_code, result_sha256, result_base64,
         completion_base64, output_observation_json, accepted_at, output_storage_path, output_size_bytes, output_sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(claim.leaseId, taskVideoId, decision.outcome, decision.errorCode, decision.resultSha256,
          Buffer.from(input.resultBytes!).toString('base64'), Buffer.from(input.completionBytes!).toString('base64'),
          input.outputObservation ? JSON.stringify(input.outputObservation) : null, this.now(),
          output?.storagePath ?? null, output?.sizeBytes ?? null, output?.sha256 ?? null)
    })
  }

  finalize(claim: IosExecutionLeaseClaim): void {
    this.transaction(() => {
      const { frozen, attempts } = this.session(claim)
      this.leases.assertResultFinalizable(claim)
      const executions = this.bind(claim, frozen)
      const receipts = this.db.prepare('SELECT * FROM ios_xcode_result_receipts WHERE lease_id = ?').all(claim.leaseId) as Row[]
      if (receipts.length !== executions.length) throw new Error('IOS_XCODE_RESULTS_INCOMPLETE')
      const at = this.now()
      for (const execution of executions) {
        const receipt = receipts.find(r => r.task_video_id === execution.taskVideoId)
        if (!receipt) throw new Error('IOS_XCODE_RESULTS_INCOMPLETE')
        const decision = evaluateIosResult({ manifest: frozen, authority: this.authority(claim, frozen),
          resultBytes: Buffer.from(asString(receipt.result_base64), 'base64'), completionBytes: Buffer.from(asString(receipt.completion_base64), 'base64'),
          outputObservation: receipt.output_observation_json == null ? undefined : JSON.parse(asString(receipt.output_observation_json)) })
        if (decision.decision !== 'candidate') throw new Error(`IOS_XCODE_RESULT_REJECTED:${decision.code}`)
        if (decision.taskVideoId !== execution.taskVideoId || receipt.outcome !== decision.outcome
          || (receipt.error_code ?? null) !== decision.errorCode || receipt.result_sha256 !== decision.resultSha256) {
          throw new Error('IOS_XCODE_RESULT_RECEIPT_MISMATCH')
        }
        if (execution.runStatus !== 'running') throw new Error('IOS_XCODE_RESULT_ATTEMPT_STALE')
        const attemptId = attempts[execution.taskVideoId]
        if (!attemptId) throw new Error('IOS_XCODE_RESULT_ATTEMPT_STALE')
        if (decision.outcome === 'passed') {
          const observation = receipt.output_observation_json == null ? undefined : JSON.parse(asString(receipt.output_observation_json))
          if (!this.options.outputArtifacts || receipt.output_storage_path == null || observation?.status !== 'observed'
            || receipt.output_size_bytes !== observation.sizeBytes || receipt.output_sha256 !== observation.sha256) throw new Error('IOS_XCODE_OUTPUT_RECEIPT_MISMATCH')
          const output = { storagePath: asString(receipt.output_storage_path), sizeBytes: Number(receipt.output_size_bytes), sha256: asString(receipt.output_sha256) }
          this.options.outputArtifacts.verify(output)
          if (!new ArtifactStore(this.db).addVideoOutput({ ...output, videoRunResultId: execution.videoRunResultId, attemptId })) throw new Error('IOS_XCODE_RESULT_ATTEMPT_STALE')
        } else if (receipt.output_storage_path != null) throw new Error('IOS_XCODE_OUTPUT_RECEIPT_MISMATCH')
        const failure = decision.outcome === 'failed' ? createExecutionFailure({ code: 'SDK_PROCESSING_FAILED',
          phase: 'processing', message: `iOS SDK 执行失败：${decision.errorCode}` }) : null
        if ((decision.outcome === 'passed' && receipt.output_observation_json != null && !this.videos.recordMediaIntegrity(execution.videoRunResultId,
          { status: 'passed', message: 'iOS 回收产物已通过主机媒体完整性校验。' }, attemptId))
          || !this.videos.setState({ videoRunResultId: execution.videoRunResultId, attemptId,
            runStatus: decision.outcome, executionStatus: decision.outcome, phase: 'completed', progress: 100,
            failure, failureCode: failure?.code ?? null, failureMessage: failure?.message ?? null,
            executionFailureCode: failure?.code ?? null, finished: true })
          || !this.videos.finishAttempt(attemptId, { status: decision.outcome, failure, finishedAt: at })) {
          throw new Error('IOS_XCODE_RESULT_ATTEMPT_STALE')
        }
      }
      this.db.prepare('UPDATE ios_xcode_result_sessions SET finalized_at = ? WHERE lease_id = ?').run(at, claim.leaseId)
    })
  }
}
