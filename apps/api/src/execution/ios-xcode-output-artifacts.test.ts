import { createHash } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IosXcodeOutputArtifacts } from './ios-xcode-output-artifacts.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function setup(max = 1024) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ios-output-storage-')); roots.push(directory)
  const root = path.join(directory, 'artifacts'), storage = new IosXcodeOutputArtifacts(root, max)
  const bytes = Buffer.from('verified-video'), expected = { sizeBytes: bytes.length, sha256: digest(bytes) }
  return { directory, root, storage, bytes, expected }
}

describe('host-owned iOS output artifact storage', () => {
  it('copies bytes into a generated, read-only file and rechecks size/hash on disk', () => {
    const t = setup(), artifact = t.storage.persist(t.bytes, t.expected)
    t.bytes.fill(0)
    expect(readFileSync(artifact.storagePath).toString()).toBe('verified-video')
    expect(path.relative(realpathSync(t.root), artifact.storagePath)).toMatch(/^store-[a-f0-9-]{36}\/output\.mp4$/)
    expect(statSync(artifact.storagePath).mode & 0o777).toBe(0o400)
    expect(readdirSync(path.dirname(artifact.storagePath))).toEqual(['output.mp4'])
    expect(() => t.storage.verify(artifact)).not.toThrow()
  })
  it('never overwrites an earlier generated output even with identical bytes', () => {
    const t = setup(), first = t.storage.persist(t.bytes, t.expected), second = t.storage.persist(t.bytes, t.expected)
    expect(first.storagePath).not.toBe(second.storagePath)
    expect(() => t.storage.verify(first)).not.toThrow()
  })
  it.each(['empty', 'size', 'hash', 'limit'] as const)('rejects %s before creating a storage directory', reason => {
    const t = setup(reason === 'limit' ? 1 : 1024)
    const bytes = reason === 'empty' ? Buffer.alloc(0) : t.bytes
    const expected = { ...t.expected, ...(reason === 'size' ? { sizeBytes: 1 } : {}), ...(reason === 'hash' ? { sha256: '0'.repeat(64) } : {}) }
    expect(() => t.storage.persist(bytes, expected)).toThrow('SNAPSHOT_MISMATCH')
    expect(readdirSync(t.root)).toEqual([])
  })
  it.each(['missing', 'changed', 'symlink', 'hardlink', 'directory'] as const)('refuses a %s stored file', reason => {
    const t = setup(), artifact = t.storage.persist(t.bytes, t.expected)
    if (reason === 'changed') { chmodSync(artifact.storagePath, 0o600); writeFileSync(artifact.storagePath, Buffer.alloc(t.bytes.length, 0)) }
    if (reason === 'missing' || reason === 'symlink' || reason === 'directory') unlinkSync(artifact.storagePath)
    if (reason === 'symlink') { const other = path.join(t.directory, 'other.mp4'); writeFileSync(other, t.bytes); symlinkSync(other, artifact.storagePath) }
    if (reason === 'hardlink') linkSync(artifact.storagePath, path.join(t.directory, 'hardlink.mp4'))
    if (reason === 'directory') mkdirSync(artifact.storagePath)
    expect(() => t.storage.verify(artifact)).toThrow()
  })
  it('rejects symlinked output directories and a replaced root', () => {
    const t = setup(), artifact = t.storage.persist(t.bytes, t.expected), directory = path.dirname(artifact.storagePath)
    renameSync(directory, directory + '-moved'); symlinkSync(directory + '-moved', directory)
    expect(() => t.storage.verify(artifact)).toThrow('PATH_INVALID')
    unlinkSync(directory)
    renameSync(t.root, t.root + '-moved'); mkdirSync(t.root)
    expect(() => t.storage.verify(artifact)).toThrow('ROOT_CHANGED')
    expect(() => t.storage.persist(t.bytes, t.expected)).toThrow('ROOT_CHANGED')
  })
  it('rejects a path outside generated storage even when bytes match', () => {
    const t = setup(), artifact = t.storage.persist(t.bytes, t.expected)
    expect(() => t.storage.verify({ ...artifact, storagePath: path.join(t.directory, 'outside.mp4') })).toThrow('PATH_INVALID')
  })
  it.each([0, -1, 1.5, 256 * 1024 * 1024 + 1])('rejects invalid storage policy %s', max => {
    expect(() => new IosXcodeOutputArtifacts('/isolated', max)).toThrow('POLICY_INVALID')
  })
})
