import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createIosExecutionManifest } from './ios-result-contract.js'
import { IosResultFiles } from './ios-result-files.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const manifest = createIosExecutionManifest({
  taskId: 'task-1', deviceRunId: 'run-1', attemptId: 'attempt-1', deviceId: 'iphone-1', leaseId: 'lease-1', fencingToken: 1,
  createdAt: '2026-10-10T10:00:00.000Z', deadlineAt: '2026-10-10T10:10:00.000Z',
  environment: {
    application: { artifactId: 'app-1', sha256: hash('app'), version: '1', bundleId: 'com.example.demo', preparationMode: 'xcode_project' },
    sdk: { artifactId: 'sdk-1', sha256: hash('sdk'), version: '1' }, resources: [], template: { id: 'template-1', version: '1' },
    protocol: { id: 'ios-demo', version: '1' }, testPlan: { id: 'compatibility', version: '1' }, actualConnection: 'wired',
  }, videos: [{ taskVideoId: 'video-1', artifactId: 'input-1', inputSha256: hash('input'), sizeBytes: 123, sequence: 1 }],
})
async function root() { const path = await mkdtemp(join(tmpdir(), 'ios-files-')); roots.push(path); return path }

it('publishes a completion marker last and reads independent copies of the same output bytes', async () => {
  const seen: string[] = []
  const files = await IosResultFiles.open(await root(), {
    mediaIntegrity: async bytes => { seen.push(Buffer.from(bytes).toString()); return 'passed' },
    planChecks: async bytes => { seen.push(Buffer.from(bytes).toString()); return 'passed' },
  })
  await files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{"output":{}}'), outputBytes: Buffer.from('copied-video') })
  const read = await files.read(manifest, 'video-1')
  expect(read.status).toBe('complete')
  if (read.status !== 'complete') throw new Error('Expected complete snapshot')
  expect(JSON.parse(Buffer.from(read.input.completionBytes!).toString())).toMatchObject({
    schemaVersion: 'ios-result-complete@1', resultPath: 'attempts/attempt-1/results/video-1.json',
    resultSha256: hash('{"output":{}}'),
  })
  expect(read.input.outputObservation).toMatchObject({
    sha256: hash('copied-video'), sizeBytes: 12, relativePath: 'attempts/attempt-1/outputs/video-1.mp4',
    confinement: 'verified', fileType: 'regular', mediaIntegrity: 'passed', planChecks: 'passed',
  })
  expect(seen).toEqual(['copied-video', 'copied-video'])
})

it('treats an unmarked result as pending, never as a passed empty run', async () => {
  const path = await root()
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(join(path, 'attempts/attempt-1/results'), { recursive: true })
  await writeFile(join(path, 'attempts/attempt-1/results/video-1.json'), '{}')
  const files = await IosResultFiles.open(path, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  expect(await files.read(manifest, 'video-1')).toEqual({ status: 'pending' })
})

it('retries identical publication but refuses conflicting bytes without replacing completion', async () => {
  const files = await IosResultFiles.open(await root(), { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const original = { resultBytes: Buffer.from('{"output":null}') }
  await files.publish(manifest, 'video-1', original)
  await files.publish(manifest, 'video-1', original)
  await expect(files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{"changed":true}') })).rejects.toThrow('FILE_CONFLICT')
  const read = await files.read(manifest, 'video-1')
  if (read.status !== 'complete') throw new Error('Expected original result')
  expect(Buffer.from(read.input.resultBytes!).toString()).toBe('{"output":null}')
})

it.each(['intermediate', 'leaf', 'hardlink'])('rejects %s redirection before publishing a completion marker', async kind => {
  const { mkdir, symlink, writeFile, link } = await import('node:fs/promises')
  const path = await root()
  const outside = await root()
  await mkdir(join(path, 'attempts/attempt-1'), { recursive: true })
  if (kind === 'intermediate') await symlink(outside, join(path, 'attempts/attempt-1/results'))
  else {
    await mkdir(join(path, 'attempts/attempt-1/results'))
    await writeFile(join(outside, 'outside.json'), '{}')
    if (kind === 'leaf') await symlink(join(outside, 'outside.json'), join(path, 'attempts/attempt-1/results/video-1.json'))
    else await link(join(outside, 'outside.json'), join(path, 'attempts/attempt-1/results/video-1.json'))
  }
  const files = await IosResultFiles.open(path, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  await expect(files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{}') })).rejects.toThrow()
  const { readdir } = await import('node:fs/promises')
  expect((await readdir(outside)).includes('video-1.json.complete')).toBe(false)
  if (kind === 'intermediate') expect((await files.read(manifest, 'video-1')).status).toBe('failed')
})

it('rejects a replaced root even when the same path is recreated', async () => {
  const { rename, mkdir } = await import('node:fs/promises')
  const path = await root()
  const files = await IosResultFiles.open(path, { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const moved = `${path}-old`; roots.push(moved)
  await rename(path, moved); await mkdir(path)
  await expect(files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{}') })).rejects.toThrow('ROOT_CHANGED')
})

it('bounds publication and rejects videos outside the frozen manifest', async () => {
  const files = await IosResultFiles.open(await root(), { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed', maxOutputBytes: 4 })
  await expect(files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{}'), outputBytes: Buffer.from('12345') })).rejects.toThrow('FILE_TOO_LARGE')
  await expect(files.publish(manifest, '../outside', { resultBytes: Buffer.from('{}') })).rejects.toThrow('VIDEO_NOT_FOUND')
})

it('isolates validator mutations and fails closed when a validator throws', async () => {
  const path = await root()
  let seen = ''
  const files = await IosResultFiles.open(path, {
    mediaIntegrity: async bytes => { bytes.fill(0); return 'passed' },
    planChecks: async bytes => { seen = Buffer.from(bytes).toString(); return 'passed' },
  })
  await files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{}'), outputBytes: Buffer.from('original') })
  const read = await files.read(manifest, 'video-1')
  if (read.status !== 'complete') throw new Error('Expected complete')
  expect(seen).toBe('original')
  expect(read.input.outputObservation).toMatchObject({ sha256: hash('original') })
  const failing = await IosResultFiles.open(path, { mediaIntegrity: async () => { throw new Error('broken probe') }, planChecks: async () => 'passed' })
  expect(await failing.read(manifest, 'video-1')).toEqual({ status: 'failed', code: 'FILE_OBSERVATION_FAILED' })
})

it('bounds a hung validator and never upgrades its late answer into completion', async () => {
  let finish!: (value: 'passed') => void
  let planCalls = 0
  const files = await IosResultFiles.open(await root(), {
    validationTimeoutMs: 20,
    mediaIntegrity: () => new Promise(resolve => { finish = resolve }),
    planChecks: async () => { planCalls++; return 'passed' },
  })
  await files.publish(manifest, 'video-1', { resultBytes: Buffer.from('{}'), outputBytes: Buffer.from('original') })
  expect(await files.read(manifest, 'video-1')).toEqual({ status: 'failed', code: 'FILE_OBSERVATION_FAILED' })
  finish('passed')
  await Promise.resolve()
  expect(planCalls).toBe(0)
})

it('imports the original device completion bytes without synthesizing evidence', async () => {
  const files = await IosResultFiles.open(await root(), { mediaIntegrity: async () => 'passed', planChecks: async () => 'passed' })
  const marker = Buffer.from('{"schemaVersion":"wrong-device-marker","resultSha256":"untrusted"}')
  await files.importSnapshot(manifest, 'video-1', { resultBytes: Buffer.from('{}'), completionBytes: marker })
  const read = await files.read(manifest, 'video-1')
  if (read.status !== 'complete') throw new Error('Expected imported bytes')
  expect(Buffer.from(read.input.completionBytes!)).toEqual(marker)
  await expect(files.importSnapshot(manifest, 'video-1', {
    resultBytes: Buffer.from('{}'), completionBytes: Buffer.alloc(4097),
  })).rejects.toThrow('FILE_TOO_LARGE')
})
