import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { IosDemoRunClaim } from '../database/stores/ios-demo-sdk-run-store.js'
import type { ProcessRunner, ProcessResult } from '../process.js'
import { IosDemoBaselineClient } from './ios-demo-baseline-client.js'

const target = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A',
  bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const importId = 'bf5985fa-931a-42f8-912e-1483802de88f'
const claim: IosDemoRunClaim = { application: target, targetKey: createHash('sha256').update(target.udid.toUpperCase()).digest('hex'),
  leaseId: 'c7c0d107-453b-4c91-a923-d96447964f84', importId, deviceId: 'iphone17pro', ownerId: 'host', fencingToken: 1,
  input: { remotePath: `Documents/compat-upload-${importId}.mp4`, byteLength: 128, sha256: 'a'.repeat(64) } }
const expected = { status: 'baseline_verified', target: { udid: target.udid, bundleId: target.bundleId }, importId,
  ...claim.input, expectedOutputAbsent: true, rootMp4Count: 1, sdkSuccessProven: false }
const signal = () => new AbortController().signal
function fixture(result: Partial<ProcessResult> = {}) {
  const runner: ProcessRunner = { run: vi.fn(async () => ({ code: 0, stdout: JSON.stringify(expected), stderr: '', ...result })) }
  const assertAuthorized = vi.fn()
  const client = new IosDemoBaselineClient({ target, pythonPath: '/private/trusted/bin/python3',
    helperPath: '/private/trusted/ios-demo-baseline.py', runner, assertAuthorized })
  return { client, runner, assertAuthorized }
}
describe('raw Demo baseline client, no actual AFC access', () => {
  it('verifies the exact completed import via read-only helper, without re-upload', async () => {
    const f = fixture()
    await expect(f.client.verifyBaseline(claim, signal())).resolves.toBeUndefined()
    expect(f.runner.run).toHaveBeenCalledWith('/private/trusted/bin/python3', [
      '/private/trusted/ios-demo-baseline.py', target.udid, target.bundleId, importId, '128', claim.input.sha256,
    ], expect.objectContaining({ timeoutMs: 180_000, maxOutputBytes: 16 * 1024 }))
    expect(f.assertAuthorized).toHaveBeenCalledTimes(2)
  })
  it.each([
    { code: 4 }, { stdoutTruncated: true }, { stderrTruncated: true }, { stdout: 'x'.repeat(16 * 1024 + 1) },
  ])('rejects helper failure/truncation %j', async result => {
    const f = fixture(result)
    await expect(f.client.verifyBaseline(claim, signal())).rejects.toThrow('BASELINE_FAILED')
  })
  it.each([
    null, [], {}, { ...expected, byteLength: 129 }, { ...expected, sha256: 'b'.repeat(64) },
    { ...expected, importId: 'another-import' }, { ...expected, remotePath: 'Documents/another.mp4' },
    { ...expected, target: { ...expected.target, bundleId: 'other.app' } },
    { ...expected, expectedOutputAbsent: false }, { ...expected, rootMp4Count: 2 },
    { ...expected, sdkSuccessProven: true }, { ...expected, unexpectedSuccessField: true },
  ])('rejects receipt identity or conclusion mismatch %j', async doc => {
    const f = fixture({ stdout: JSON.stringify(doc) })
    await expect(f.client.verifyBaseline(claim, signal())).rejects.toThrow('BASELINE_RESULT_INVALID')
  })
  it('rejects non-JSON or multiple JSON values', async () => {
    for (const stdout of ['AFC failed', JSON.stringify(expected) + '\n{}']) {
      await expect(fixture({ stdout }).client.verifyBaseline(claim, signal())).rejects.toThrow('BASELINE_RESULT_INVALID')
    }
  })
  it.each([
    { ...claim, input: { ...claim.input, remotePath: 'Documents/../other.mp4' } },
    { ...claim, input: { ...claim.input, byteLength: 0 } },
    { ...claim, input: { ...claim.input, byteLength: 268435457 } },
    { ...claim, input: { ...claim.input, sha256: 'invalid' } },
    { ...claim, application: { ...target, bundleVersion: '2' } },
    { ...claim, targetKey: 'b'.repeat(64) },
  ])('rejects invalid claim before any AFC call', async input => {
    const f = fixture()
    await expect(f.client.verifyBaseline(input, signal())).rejects.toThrow('BINDING_MISMATCH')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('does not invoke tools without authority or after pre-abort', async () => {
    const f = fixture()
    f.assertAuthorized.mockImplementation(() => { throw new Error('NOT_AUTHORIZED') })
    await expect(f.client.verifyBaseline(claim, signal())).rejects.toThrow('NOT_AUTHORIZED')
    await expect(f.client.verifyBaseline(claim, AbortSignal.abort())).rejects.toThrow('RUN_ABORTED')
    expect(f.runner.run).not.toHaveBeenCalled()
  })
  it('rejects cancellation during independent readback despite successful stdout', async () => {
    const f = fixture(), controller = new AbortController()
    vi.mocked(f.runner.run).mockImplementationOnce(async () => { controller.abort(); return { code: 0, stdout: JSON.stringify(expected), stderr: '' } })
    await expect(f.client.verifyBaseline(claim, controller.signal)).rejects.toThrow('RUN_ABORTED')
  })
  it('rejects changed authority after helper settlement', async () => {
    const f = fixture()
    f.assertAuthorized.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('LEASE_CHANGED') })
    await expect(f.client.verifyBaseline(claim, signal())).rejects.toThrow('LEASE_CHANGED')
  })
})
