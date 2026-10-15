import { describe, expect, it, vi } from 'vitest'
import { IosAfcClient, type IosDemoVideoUpload } from './ios-afc-client.js'
import type { ProcessResult, ProcessRunner } from '../process.js'

const target = { udid: 'fixture-udid', bundleId: 'com.example.app' }
const input: IosDemoVideoUpload = {
  localPath: '/private/snapshot.mp4', uploadId: 'fa134d01-861d-4a12-89bb-839da41b3e31',
  sha256: 'a'.repeat(64), byteLength: 5,
}
const remotePath = `Documents/compat-upload-${input.uploadId}.mp4`
const receipt = () => ({ target, remotePath, byteLength: input.byteLength, sha256: input.sha256 })
const observation = () => ({ target, directory: 'Documents', entryCount: 2, readAccessConfirmed: true, writeAccessConfirmed: false })
const result = (value: unknown, overrides: Partial<ProcessResult> = {}): ProcessResult => ({
  code: 0, stdout: JSON.stringify(value), stderr: '', ...overrides,
})
const client = (run: ProcessRunner['run']) => new IosAfcClient({ run },
  { afcPythonPath: '/trusted/python', afcToolPath: '/trusted/helper.py' }, target.udid, target.bundleId)
const signal = () => new AbortController().signal

describe('original Demo Documents file operations, independent from build/SDK gates', () => {
  it('requests a Documents-only observation, never signing/devicectl/build/install/launch', async () => {
    const run = vi.fn<ProcessRunner['run']>().mockResolvedValue(result(observation()))
    const observed = await client(run).probeDemoDocuments(signal())
    expect(observed).toEqual(observation())
    expect(observed.writeAccessConfirmed).toBe(false)
    expect(Object.isFrozen(observed.target)).toBe(true)
    expect(run).toHaveBeenCalledExactlyOnceWith('/trusted/python',
      ['/trusted/helper.py', 'probe-demo-documents', target.udid, target.bundleId],
      { timeoutMs: 180_000, signal: expect.any(AbortSignal) })
  })
  it('sends only trusted snapshot/ID/digest/bytes and validates a bound immutable receipt', async () => {
    const run = vi.fn<ProcessRunner['run']>().mockResolvedValue(result(receipt()))
    const controller = new AbortController()
    const completed = await client(run).uploadDemoVideoVerified(input, controller.signal)
    expect(completed).toEqual(receipt())
    expect(Object.isFrozen(completed)).toBe(true)
    expect(Object.isFrozen(completed.target)).toBe(true)
    expect(run).toHaveBeenCalledExactlyOnceWith('/trusted/python',
      ['/trusted/helper.py', 'upload-demo-video', target.udid, target.bundleId,
        input.localPath, input.uploadId, input.sha256, '5'],
      { timeoutMs: 180_000, signal: controller.signal })
  })
  it.each([
    { localPath: 'relative.mp4' }, { localPath: '/private/snapshot\0.mp4' }, { localPath: '/private/../other.mp4' },
    { uploadId: '../escape' }, { uploadId: 'FA134D01-861D-4A12-89BB-839DA41B3E31' },
    { sha256: 'bad' }, { byteLength: 0 }, { byteLength: 268435457 }, { byteLength: 1.5 },
  ])('rejects invalid snapshot declarations before any CLI call: %j', async override => {
    const run = vi.fn<ProcessRunner['run']>()
    await expect(client(run).uploadDemoVideoVerified({ ...input, ...override }, signal())).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
  it.each([
    { target: { ...target, udid: 'other-phone' } }, { target: { ...target, bundleId: 'other.app' } },
    { target: { ...target, authorized: true } }, { remotePath: 'Documents/existing.mp4' },
    { byteLength: 4 }, { sha256: 'b'.repeat(64) }, { executionEnabled: true },
  ])('rejects substituted receipt without cleanup, retry or pretending success: %j', async override => {
    const run = vi.fn<ProcessRunner['run']>().mockResolvedValue(result({ ...receipt(), ...override }))
    await expect(client(run).uploadDemoVideoVerified(input, signal())).rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    expect(run).toHaveBeenCalledTimes(1)
  })
  it.each([
    { directory: 'Library' }, { entryCount: -1 }, { entryCount: 1.5 }, { readAccessConfirmed: false },
    { writeAccessConfirmed: true }, { executionEnabled: true }, { target: { ...target, udid: 'other' } },
  ])('rejects malformed or permission-inflating Documents observation: %j', async override => {
    await expect(client(async () => result({ ...observation(), ...override })).probeDemoDocuments(signal()))
      .rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it.each(['null', '[]', '{invalid', '{}', JSON.stringify(receipt()) + '\n{}'])('rejects unstructured/partial/duplicate output %s', async stdout => {
    await expect(client(async () => result({}, { stdout })).uploadDemoVideoVerified(input, signal()))
      .rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
  })
  it.each([
    { code: 3 }, { code: 4 }, { stdoutTruncated: true }, { stderrTruncated: true },
  ])('non-success result cannot be accepted even with a valid receipt: %j', async override => {
    const run = vi.fn<ProcessRunner['run']>().mockResolvedValue(result(receipt(), override))
    await expect(client(run).uploadDemoVideoVerified(input, signal())).rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('aborted calls perform no device I/O', async () => {
    const run = vi.fn<ProcessRunner['run']>(), controller = new AbortController(); controller.abort()
    await expect(client(run).uploadDemoVideoVerified(input, controller.signal)).rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    await expect(client(run).probeDemoDocuments(controller.signal)).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
    expect(run).not.toHaveBeenCalled()
  })
  it('cancellation after a physical write does not return success or retry/delete the file', async () => {
    const controller = new AbortController()
    const run = vi.fn<ProcessRunner['run']>().mockImplementation(async () => { controller.abort(); return result(receipt()) })
    await expect(client(run).uploadDemoVideoVerified(input, controller.signal)).rejects.toMatchObject({ code: 'IOS_AFC_PUSH_FAILED' })
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('copies input before async work so mutation cannot redirect receipt validation', async () => {
    const mutable = { ...input }
    const run = vi.fn<ProcessRunner['run']>().mockImplementation(async () => {
      mutable.uploadId = 'other'; mutable.sha256 = 'b'.repeat(64)
      return result(receipt())
    })
    await expect(client(run).uploadDemoVideoVerified(mutable, signal())).resolves.toEqual(receipt())
  })
})
