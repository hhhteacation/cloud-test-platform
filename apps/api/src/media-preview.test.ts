import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { MediaPreviewService } from './media-preview.js'
import type { ProcessRunner } from './process.js'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'media-preview-'))
  directories.push(directory)
  const source = path.join(directory, 'source.mp4')
  const cacheDir = path.join(directory, 'cache')
  await writeFile(source, 'source')
  return { source, cacheDir }
}

function runnerThatWritesOutput(options: { failAudio?: boolean } = {}): ProcessRunner {
  return {
    async run(_command, args) {
      const outputPath = args.at(-1)!
      if (options.failAudio && args.includes('-c:a')) throw new Error('audio decode failed')
      await writeFile(outputPath, args.includes('-an') ? 'video-only-preview' : 'aac-preview')
      return { code: 0, stdout: '', stderr: '' }
    },
  }
}

describe('MediaPreviewService', () => {
  it('re-encodes audio for a browser preview and coalesces concurrent requests', async () => {
    const { source, cacheDir } = await fixture()
    let calls = 0
    const runner: ProcessRunner = {
      async run(command, args, options) {
        calls += 1
        return runnerThatWritesOutput().run(command, args, options)
      },
    }
    const service = new MediaPreviewService({ cacheDir, ffmpegPath: 'ffmpeg', runner })
    const [first, second] = await Promise.all([
      service.ensure({ path: source, cacheKey: 'same-source' }),
      service.ensure({ path: source, cacheKey: 'same-source' }),
    ])

    expect(first).toBe(second)
    expect(calls).toBe(1)
    await expect(readFile(first, 'utf8')).resolves.toBe('aac-preview')
  })

  it('falls back to a video-only preview when audio cannot be recovered', async () => {
    const { source, cacheDir } = await fixture()
    const service = new MediaPreviewService({
      cacheDir,
      ffmpegPath: 'ffmpeg',
      runner: runnerThatWritesOutput({ failAudio: true }),
    })

    const preview = await service.ensure({ path: source, cacheKey: 'bad-audio-source' })
    await expect(readFile(preview, 'utf8')).resolves.toBe('video-only-preview')
  })
})
