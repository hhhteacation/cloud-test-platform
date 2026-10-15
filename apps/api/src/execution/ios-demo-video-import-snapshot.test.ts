import { createHash, randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { IosDemoImportClaim } from '../database/stores/ios-demo-video-import-store.js'
import { IosDemoVideoImportSnapshot } from './ios-demo-video-import-snapshot.js'

let root: string, artifacts: string, scratch: string, source: string, snapshot: IosDemoVideoImportSnapshot, claim: IosDemoImportClaim
// Integrity bytes only, not a valid-video/codec acceptance fixture.
const bytes = Buffer.alloc(131_073, 0x61)
const digest = createHash('sha256').update(bytes).digest('hex')
const signal = () => new AbortController().signal
beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), 'ios-import-snapshot-'))
  artifacts = path.join(root, 'artifacts'); scratch = path.join(root, 'scratch')
  await mkdir(artifacts, { mode: 0o700 }); await mkdir(scratch, { mode: 0o700 })
  source = path.join(artifacts, 'input.mp4'); await writeFile(source, bytes)
  snapshot = new IosDemoVideoImportSnapshot(artifacts, scratch)
  claim = { targetKey: 'a'.repeat(64), leaseId: randomUUID(), ownerId: 'host', fencingToken: 1,
    target: { udid: '00008150-000404A80E62401C', bundleId: 'com.demo.Test' }, artifactId: 'video',
    source: { localPath: source, byteLength: bytes.length, sha256: digest } }
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
function withSource(overrides: Partial<IosDemoImportClaim['source']>): IosDemoImportClaim { return { ...claim, source: { ...claim.source, ...overrides } } }

describe('private file-only import snapshot (no device operations)', () => {
  it('copies bounded bytes independently with owner-only modes then removes only staging', async () => {
    const filename = await snapshot.create(claim, signal())
    expect(filename).toBe(path.join(scratch, `import-${claim.leaseId}`, 'input.mp4'))
    expect(await readFile(filename)).toEqual(bytes)
    expect((await lstat(filename)).mode & 0o777).toBe(0o600)
    expect((await lstat(path.dirname(filename))).mode & 0o777).toBe(0o700)
    await writeFile(source, Buffer.alloc(bytes.length, 0x62))
    expect(await readFile(filename)).toEqual(bytes)
    await snapshot.removeAfterTransfer(claim, signal())
    expect(await readdir(scratch)).toEqual([]); expect(await readFile(source)).toEqual(Buffer.alloc(bytes.length, 0x62))
  })
  it('does not adopt or overwrite an existing staging directory on retry', async () => {
    const filename = await snapshot.create(claim, signal())
    await expect(snapshot.create(claim, signal())).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(filename)).toEqual(bytes)
  })
  it('digest mismatch retains staging for recovery, never modifies source', async () => {
    await expect(snapshot.create(withSource({ sha256: 'a'.repeat(64) }), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_CHANGED')
    expect(await readdir(scratch)).toEqual([`import-${claim.leaseId}`]); expect(await readFile(source)).toEqual(bytes)
  })
  it.each([0, -1, 268435457, 1.1, NaN])('rejects invalid declared size %s', async byteLength => {
    await expect(snapshot.create(withSource({ byteLength }), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_INPUT_INVALID')
    expect(await readdir(scratch)).toEqual([])
  })
  it.each([bytes.length - 1, bytes.length + 1])('rejects mismatched real size %s before copying', async byteLength => {
    await expect(snapshot.create(withSource({ byteLength }), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    expect(await readdir(scratch)).toEqual([])
  })
  it('rejects a hardlinked source', async () => {
    await link(source, path.join(root, 'alias.mp4'))
    await expect(snapshot.create(claim, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    expect(await readdir(scratch)).toEqual([])
  })
  it('rejects a symlinked parent even for a file within the artifact namespace', async () => {
    await symlink(artifacts, path.join(artifacts, 'alias'))
    await expect(snapshot.create(withSource({ localPath: path.join(artifacts, 'alias', 'input.mp4') }), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
  })
  it.each(['outside', 'root', 'relative', 'traversal', 'nul'])('rejects unsafe path %s', async kind => {
    const paths: Record<string, string> = { outside: path.join(root, 'input.mp4'), root: artifacts, relative: 'input.mp4', traversal: `${artifacts}/../artifacts/input.mp4`, nul: `${source}\0` }
    await expect(snapshot.create(withSource({ localPath: paths[kind] }), signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_PATH_INVALID')
    expect(await readdir(scratch)).toEqual([])
  })
  it('does not copy a directory masquerading as a file', async () => {
    await rm(source); await mkdir(source)
    await expect(snapshot.create(claim, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
  })
  it('requires a private scratch root', async () => {
    await chmod(scratch, 0o750)
    await expect(snapshot.create(claim, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_UNSAFE')
  })
  it('rejects a symlinked scratch root rather than writing through it', async () => {
    await rm(scratch, { recursive: true }); await symlink(artifacts, scratch)
    await expect(snapshot.create(claim, signal())).rejects.toThrow()
    expect(await readdir(artifacts)).toEqual(['input.mp4'])
  })
  it('does not follow a replaced staging symlink during cleanup', async () => {
    const filename = await snapshot.create(claim, signal()), outside = path.join(root, 'do-not-delete')
    await mkdir(outside); await writeFile(path.join(outside, 'keep'), 'keep')
    await rm(path.dirname(filename), { recursive: true }); await symlink(outside, path.dirname(filename))
    await expect(snapshot.removeAfterTransfer(claim, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_UNSAFE')
    expect(await readFile(path.join(outside, 'keep'), 'utf8')).toBe('keep')
  })
  it('aborted copying and cleanup never start filesystem mutations', async () => {
    const controller = new AbortController(); controller.abort()
    await expect(snapshot.create(claim, controller.signal)).rejects.toThrow('IOS_DEMO_IMPORT_ABORTED')
    expect(await readdir(scratch)).toEqual([])
    const filename = await snapshot.create(claim, signal())
    await expect(snapshot.removeAfterTransfer(claim, controller.signal)).rejects.toThrow('IOS_DEMO_IMPORT_ABORTED')
    expect(await readFile(filename)).toEqual(bytes)
  })
  it.each(['not-uuid', '../outside', '00000000-0000-1000-8000-000000000000'])('rejects unsafe import directory identity %s', async leaseId => {
    await expect(snapshot.create({ ...claim, leaseId }, signal())).rejects.toThrow('IOS_DEMO_IMPORT_SNAPSHOT_ID_INVALID')
  })
  it.each(['equal', 'nested', 'parent', 'filesystem-source-root', 'filesystem-scratch-root', 'relative', 'unnormalized', 'nul'])('rejects unsafe roots %s at construction', kind => {
    const roots: Record<string, [string, string]> = { equal: [artifacts, artifacts], nested: [artifacts, path.join(artifacts, 'nested')],
      parent: [path.join(scratch, 'nested'), scratch], 'filesystem-source-root': [path.parse(artifacts).root, scratch],
      'filesystem-scratch-root': [artifacts, path.parse(scratch).root], relative: ['relative', scratch], unnormalized: [`${artifacts}/../artifacts`, scratch], nul: [`${artifacts}\0`, scratch] }
    expect(() => new IosDemoVideoImportSnapshot(...roots[kind])).toThrow('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_INVALID')
  })
})
