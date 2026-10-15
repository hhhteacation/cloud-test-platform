import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import type { IosDemoImportClaim } from '../database/stores/ios-demo-video-import-store.js'
import { checkedRoot } from '../ios/xcode-inputs.js'

function guard(signal: AbortSignal) {
  if (signal.aborted) throw new Error('IOS_DEMO_IMPORT_ABORTED')
}
function within(root: string, filename: string) {
  const relative = path.relative(root, filename)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_PATH_INVALID')
  return relative
}
/** Private staging, not an isolation boundary against same-user tools. Failure
 * leaves the import-specific directory for explicit recovery, never overwrites. */
export class IosDemoVideoImportSnapshot {
  constructor(private readonly artifactsRoot: string, private readonly scratchRoot: string) {
    for (const root of [artifactsRoot, scratchRoot]) {
      if (!path.isAbsolute(root) || path.resolve(root) !== root || root.includes('\0')) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_INVALID')
    }
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child)
      return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
    }
    if (contains(artifactsRoot, scratchRoot) || contains(scratchRoot, artifactsRoot)) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_INVALID')
  }
  private directory(claim: IosDemoImportClaim) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim.leaseId)) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_ID_INVALID')
    return path.join(this.scratchRoot, `import-${claim.leaseId}`)
  }
  private async roots() {
    await checkedRoot(this.artifactsRoot)
    await checkedRoot(this.scratchRoot)
    const stat = await lstat(this.scratchRoot)
    if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_UNSAFE')
  }
  async create(claim: IosDemoImportClaim, signal: AbortSignal): Promise<string> {
    guard(signal)
    await this.roots()
    const source = claim.source
    if (!Number.isSafeInteger(source.byteLength) || source.byteLength < 1 || source.byteLength > 268435456 || !/^[a-f0-9]{64}$/.test(source.sha256)) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_INPUT_INVALID')
    const relative = within(this.artifactsRoot, source.localPath)
    if (path.resolve(source.localPath) !== source.localPath || source.localPath.includes('\0')) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_PATH_INVALID')
    let current = this.artifactsRoot
    for (const segment of relative.split(path.sep).slice(0, -1)) {
      current = path.join(current, segment)
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    }
    if (await realpath(source.localPath) !== source.localPath) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    const before = await lstat(source.localPath)
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== source.byteLength) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_UNSAFE')
    const input = await open(source.localPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const initial = await input.stat()
      if (!initial.isFile() || initial.nlink !== 1 || initial.dev !== before.dev || initial.ino !== before.ino || initial.size !== source.byteLength) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_CHANGED')
      guard(signal)
      const directory = this.directory(claim)
      await mkdir(directory, { mode: 0o700 }) // no adoption/reuse after a crash
      const filename = path.join(directory, 'input.mp4')
      const output = await open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        const buffer = Buffer.alloc(64 * 1024), hash = createHash('sha256')
        let total = 0
        while (true) {
          guard(signal)
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, source.byteLength - total + 1), null)
          if (!bytesRead) break
          total += bytesRead
          if (total > source.byteLength) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_CHANGED')
          hash.update(buffer.subarray(0, bytesRead))
          let written = 0
          while (written < bytesRead) {
            guard(signal)
            const result = await output.write(buffer, written, bytesRead - written, null)
            if (!result.bytesWritten) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_WRITE_FAILED')
            written += result.bytesWritten
          }
        }
        const after = await input.stat(), final = await lstat(source.localPath)
        if (total !== source.byteLength || hash.digest('hex') !== source.sha256 || initial.mtimeMs !== after.mtimeMs || initial.ctimeMs !== after.ctimeMs
          || after.nlink !== 1 || final.nlink !== 1 || final.isSymbolicLink() || final.dev !== initial.dev || final.ino !== initial.ino
          || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_SOURCE_CHANGED')
        await output.sync()
        guard(signal)
      } finally { await output.close() }
      return filename
    } finally { await input.close() }
  }
  /** Local staging only; never deletes anything on a phone. */
  async removeAfterTransfer(claim: IosDemoImportClaim, signal: AbortSignal) {
    guard(signal)
    await this.roots()
    const directory = this.directory(claim)
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) throw new Error('IOS_DEMO_IMPORT_SNAPSHOT_ROOT_UNSAFE')
    await rm(directory, { recursive: true, force: false })
    guard(signal)
  }
}
