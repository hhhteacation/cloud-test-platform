import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface PersistedIosOutputArtifact {
  storagePath: string
  sizeBytes: number
  sha256: string
}

/** Host-owned storage in an operator-owned directory (not a hostile local-user
 * sandbox). Receipt paths are generated here, never taken from Demo/UI input.
 * Unregistered files are retained for orphan reporting, not silently deleted. */
export class IosXcodeOutputArtifacts {
  private readonly root: string
  private readonly identity: { dev: bigint; ino: bigint }
  constructor(artifactsDir: string, private readonly maxBytes = 64 * 1024 * 1024) {
    if (!path.isAbsolute(artifactsDir) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 256 * 1024 * 1024) {
      throw new Error('IOS_OUTPUT_STORAGE_POLICY_INVALID')
    }
    mkdirSync(artifactsDir, { recursive: true })
    this.root = realpathSync(artifactsDir)
    this.identity = lstatSync(this.root, { bigint: true })
  }
  private assertRoot() {
    const current = lstatSync(this.root, { bigint: true })
    if (!current.isDirectory() || current.dev !== this.identity.dev || current.ino !== this.identity.ino) throw new Error('IOS_OUTPUT_ROOT_CHANGED')
  }
  private syncDirectory(directory: string) {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  persist(bytes: Uint8Array, expected: { sizeBytes: number; sha256: string }): PersistedIosOutputArtifact {
    const content = Buffer.from(bytes)
    const sha256 = createHash('sha256').update(content).digest('hex')
    if (content.byteLength === 0 || content.byteLength > this.maxBytes || content.byteLength !== expected.sizeBytes || sha256 !== expected.sha256) {
      throw new Error('IOS_OUTPUT_SNAPSHOT_MISMATCH')
    }
    this.assertRoot()
    const directory = path.join(this.root, `store-${randomUUID()}`)
    const temporary = path.join(directory, '.output.mp4.tmp')
    const storagePath = path.join(directory, 'output.mp4')
    mkdirSync(directory, { mode: 0o700 })
    try {
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try { writeFileSync(fd, content); fchmodSync(fd, 0o400); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temporary, storagePath)
      this.syncDirectory(directory)
      this.syncDirectory(this.root)
      const artifact = { storagePath, sizeBytes: content.byteLength, sha256 }
      this.verify(artifact)
      return artifact
    } catch (error) {
      rmSync(directory, { recursive: true, force: true })
      throw error
    }
  }
  /** Fresh bounded disk verification before publishing a terminal result. */
  verify(artifact: PersistedIosOutputArtifact): void {
    this.assertRoot()
    const relative = path.relative(this.root, artifact.storagePath)
    if (!/^store-[a-f0-9-]{36}\/output\.mp4$/.test(relative) || path.resolve(artifact.storagePath) !== artifact.storagePath
      || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 1 || artifact.sizeBytes > this.maxBytes
      || !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error('IOS_OUTPUT_STORAGE_PATH_INVALID')
    if (!lstatSync(path.dirname(artifact.storagePath)).isDirectory()) throw new Error('IOS_OUTPUT_STORAGE_PATH_INVALID')
    const fd = openSync(artifact.storagePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = fstatSync(fd, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(artifact.sizeBytes)) throw new Error('IOS_OUTPUT_STORED_FILE_INVALID')
      const hash = createHash('sha256'), chunk = Buffer.alloc(Math.min(1024 * 1024, this.maxBytes))
      let size = 0, count = 0
      while ((count = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        size += count
        if (size > artifact.sizeBytes) throw new Error('IOS_OUTPUT_STORED_FILE_INVALID')
        hash.update(chunk.subarray(0, count))
      }
      const after = fstatSync(fd, { bigint: true })
      if (size !== artifact.sizeBytes || hash.digest('hex') !== artifact.sha256 || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.nlink !== after.nlink) throw new Error('IOS_OUTPUT_STORED_FILE_INVALID')
      this.assertRoot()
    } finally { closeSync(fd) }
  }
}
