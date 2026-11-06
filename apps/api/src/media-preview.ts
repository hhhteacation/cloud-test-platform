import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'

import type { AppConfig } from './config.js'
import { BoundedProcessRunner, type ProcessRunner } from './process.js'

export interface MediaPreviewSource {
  path: string
  cacheKey: string
}

/**
 * Creates browser-oriented copies without changing the immutable source/output.
 * Some desktop/mobile players tolerate malformed AAC frames that browser media
 * elements reject, so the preview path must not be the download path.
 */
export class MediaPreviewService {
  private readonly runner: ProcessRunner
  private readonly jobs = new Map<string, Promise<string>>()

  constructor(private readonly options: {
    cacheDir: string
    ffmpegPath: string
    runner?: ProcessRunner
    processKillGraceMs?: number
    maxProcessOutputBytes?: number
  }) {
    this.runner = options.runner ?? new BoundedProcessRunner({
      maxOutputBytes: options.maxProcessOutputBytes,
      killGraceMs: options.processKillGraceMs,
    })
  }

  static fromConfig(config: AppConfig, runner?: ProcessRunner) {
    return new MediaPreviewService({
      cacheDir: path.join(config.dataDir, 'media-previews'),
      ffmpegPath: config.ffmpegPath,
      runner,
      processKillGraceMs: config.processKillGraceMs,
      maxProcessOutputBytes: config.maxProcessOutputBytes,
    })
  }

  async ensure(source: MediaPreviewSource): Promise<string> {
    const key = createHash('sha256').update(source.cacheKey).digest('hex')
    const outputPath = path.join(this.options.cacheDir, `${key}.mp4`)
    try {
      await access(outputPath)
      return outputPath
    } catch {
      // Generate lazily on the first browser preview request.
    }

    const existing = this.jobs.get(outputPath)
    if (existing) return existing
    const job = this.generate(source.path, outputPath)
    this.jobs.set(outputPath, job)
    try {
      return await job
    } finally {
      this.jobs.delete(outputPath)
    }
  }

  private async generate(sourcePath: string, outputPath: string) {
    await mkdir(this.options.cacheDir, { recursive: true })
    // Keep the .mp4 suffix so FFmpeg selects the MP4 muxer for the temporary file.
    const temporaryPath = `${outputPath}.${randomUUID()}.tmp.mp4`
    try {
      try {
        // Decode malformed AAC permissively, then write a fresh AAC stream.
        // The video stream remains untouched so the preview is quick and sharp.
        await this.runner.run(this.options.ffmpegPath, [
          '-nostdin', '-y', '-v', 'error', '-err_detect', 'ignore_err', '-i', sourcePath,
          '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
          '-movflags', '+faststart', temporaryPath,
        ], { timeoutMs: 30 * 60_000 })
      } catch {
        // If the input has no recoverable audio, retain a video-only preview.
        await this.runner.run(this.options.ffmpegPath, [
          '-nostdin', '-y', '-v', 'error', '-i', sourcePath,
          '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', temporaryPath,
        ], { timeoutMs: 30 * 60_000 })
      }
      await rename(temporaryPath, outputPath)
      return outputPath
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  }
}
