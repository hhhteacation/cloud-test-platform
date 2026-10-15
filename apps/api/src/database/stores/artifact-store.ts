import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import { outputVideoFileName } from '../../video-filenames.js'
import { mapArtifactRow, mapOutputRow } from '../mappers.js'
import type { ArtifactRecord, TestOutput } from '../../types.js'
import { asString, now, type Row } from './shared.js'

/** Owns Artifact and generated-output persistence. */
export class ArtifactStore {
  constructor(private readonly db: DatabaseSync) {}

  insert(input: Omit<ArtifactRecord, 'id' | 'createdAt'>) {
    const artifact: ArtifactRecord = { ...input, id: `artifact-${randomUUID()}`, createdAt: now() }
    this.db.prepare(`
      INSERT INTO artifacts (
        id, kind, original_name, mime_type, storage_path,
        size_bytes, sha256, package_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      artifact.id, artifact.kind, artifact.originalName, artifact.mimeType,
      artifact.storagePath, artifact.sizeBytes, artifact.sha256,
      artifact.packageName ?? null, artifact.createdAt,
    )
    return artifact
  }

  get(id: string): ArtifactRecord | undefined {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as Row | undefined
    return row ? mapArtifactRow(row) : undefined
  }

  listVideos(): ArtifactRecord[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE kind = 'video' ORDER BY created_at DESC, id ASC").all() as Row[]).map(mapArtifactRow)
  }

  listStoragePaths() {
    return (this.db.prepare(`
      SELECT storage_path FROM artifacts
      UNION SELECT storage_path FROM task_outputs
      UNION SELECT output_storage_path AS storage_path FROM ios_xcode_result_receipts
        WHERE output_storage_path IS NOT NULL
    `).all() as Row[]).map((row) => asString(row.storage_path))
  }

  /** Compatibility output writer for the legacy DeviceRun scope. */
  addOutput(input: { taskId: string; runId: string; storagePath: string; sizeBytes: number; sha256: string }) {
    const id = `output-${randomUUID()}`
    this.db.prepare(`
      INSERT INTO task_outputs (id, task_id, device_run_id, kind, name, mime_type, storage_path, size_bytes, sha256, created_at)
      VALUES (?, ?, ?, 'processed_video', 'output.mp4', 'video/mp4', ?, ?, ?, ?)
    `).run(id, input.taskId, input.runId, input.storagePath, input.sizeBytes, input.sha256, now())
    return this.getOutput(id)!
  }

  addVideoOutput(input: {
    videoRunResultId: string
    attemptId?: string
    storagePath: string
    sizeBytes: number
    sha256: string
  }) {
    const id = `output-${randomUUID()}`
    const inserted = this.db.prepare(`
      INSERT INTO task_outputs (
        id, task_id, device_run_id, video_run_result_id,
        kind, name, mime_type, storage_path, size_bytes, sha256, created_at
      )
      SELECT ?, task_id, device_run_id, id,
        'processed_video', 'output.mp4', 'video/mp4', ?, ?, ?, ?
      FROM video_run_results
      WHERE id = ?
        AND (
          ? IS NULL
          OR EXISTS (
            SELECT 1
            FROM video_run_attempts AS attempt
            WHERE attempt.id = ?
              AND attempt.video_run_result_id = video_run_results.id
              AND attempt.status = 'running'
              AND attempt.attempt_number = (
                SELECT MAX(latest.attempt_number)
                FROM video_run_attempts AS latest
                WHERE latest.video_run_result_id = video_run_results.id
              )
              AND (
                COALESCE(attempt.connection_kind, '') <> 'network'
                OR EXISTS (
                  SELECT 1
                  FROM device_runs
                  JOIN device_connection_state
                    ON device_connection_state.device_id = device_runs.device_id
                  WHERE device_runs.id = video_run_results.device_run_id
                    AND device_connection_state.observed_network_state = 'online'
                    AND device_connection_state.active_endpoint_id = attempt.endpoint_id
                    AND device_connection_state.connection_generation = attempt.endpoint_generation
                )
              )
          )
        )
    `).run(
      id, input.storagePath, input.sizeBytes, input.sha256, now(), input.videoRunResultId,
      input.attemptId ?? null, input.attemptId ?? null,
    )
    if (inserted.changes !== 1) {
      if (this.db.prepare('SELECT 1 FROM video_run_results WHERE id = ?').get(input.videoRunResultId)) return undefined
      throw new Error(`视频执行结果 ${input.videoRunResultId} 不存在`)
    }
    return this.getOutput(id)!
  }

  // Resolve names for historical output.mp4 rows as well as newly collected outputs.
  // Join through the result's TaskVideo, not the task's first video, for multi-video runs.
  private outputSelect = `
    SELECT output.*, device.manufacturer AS download_manufacturer,
      device.model AS download_model,
      COALESCE(source.original_name, legacy_source.original_name) AS download_original_name
    FROM task_outputs AS output
    LEFT JOIN device_runs AS run ON run.id = output.device_run_id
    LEFT JOIN devices AS device ON device.id = run.device_id
    LEFT JOIN video_run_results AS result ON result.id = output.video_run_result_id
    LEFT JOIN task_videos AS video ON video.id = result.task_video_id
    LEFT JOIN artifacts AS source ON source.id = video.artifact_id
    LEFT JOIN tasks AS task ON task.id = output.task_id
    LEFT JOIN artifacts AS legacy_source ON legacy_source.id = task.video_artifact_id
  `

  private withDownloadName(row: Row): Row {
    return {
      ...row,
      name: row.name === 'output.mp4'
        ? outputVideoFileName(
          asString(row.download_manufacturer ?? ''), asString(row.download_model ?? ''),
          asString(row.download_original_name ?? 'input.mp4'),
        )
        : row.name,
    }
  }

  getOutput(id: string) {
    const row = this.getOutputRecord(id)
    return row ? mapOutputRow(row) : undefined
  }

  getOutputRecord(id: string) {
    const row = this.db.prepare(`${this.outputSelect} WHERE output.id = ?`).get(id) as Row | undefined
    return row ? this.withDownloadName(row) : undefined
  }

  listOutputsForRun(runId: string): TestOutput[] {
    return (this.db.prepare(`${this.outputSelect} WHERE output.device_run_id = ? ORDER BY output.created_at`).all(runId) as Row[])
      .map((row) => mapOutputRow(this.withDownloadName(row)))
  }

  listOutputsForVideoResult(videoRunResultId: string): TestOutput[] {
    return (this.db.prepare(`${this.outputSelect} WHERE output.video_run_result_id = ? ORDER BY output.created_at`).all(videoRunResultId) as Row[])
      .map((row) => mapOutputRow(this.withDownloadName(row)))
  }
}
