import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'

const fail = (code: string): never => { throw new Error(code) }
export function platformMaintenanceLockPath(databasePath: string) {
  return `${databasePath}.platform-maintenance.lock`
}

/** Exclusive lifetime gate shared by the formal server and administrator
 * deployment. A crash leaves a blocker; never reclaim on timeout/PID lookup.
 * Direct DB/old binaries/external device tools do not participate. */
export async function acquirePlatformMaintenanceLock(databasePath: string, role: 'server' | 'deployment') {
  if (!path.isAbsolute(databasePath) || path.resolve(databasePath) !== databasePath || /[\x00-\x1f\x7f\\]/.test(databasePath)) fail('PLATFORM_MAINTENANCE_PATH_INVALID')
  // Server tests/legacy config may use /var aliases; pin the actual parent.
  const parent = await realpath(path.dirname(databasePath))
  const info = await lstat(parent)
  if (!info.isDirectory() || (info.mode & 0o022) !== 0 || (process.getuid && info.uid !== process.getuid())) fail('PLATFORM_MAINTENANCE_PATH_INVALID')
  const canonicalDatabase = path.join(parent, path.basename(databasePath))
  try {
    const db = await lstat(canonicalDatabase)
    if (!db.isFile() || db.isSymbolicLink() || db.nlink !== 1) fail('PLATFORM_MAINTENANCE_PATH_INVALID')
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const lockPath = platformMaintenanceLockPath(canonicalDatabase)
  try { await mkdir(lockPath, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('PLATFORM_MAINTENANCE_BUSY')
    fail('PLATFORM_MAINTENANCE_LOCK_FAILED')
  }
  const identity = randomUUID(), acquired = await lstat(lockPath)
  // Failure after mkdir deliberately retains the partial blocker.
  await writeFile(path.join(lockPath, 'owner.json'), JSON.stringify({ identity, role, createdAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' })
  let released = false
  return {
    lockPath,
    async assertOwned() {
      if (released) fail('PLATFORM_MAINTENANCE_LOCK_LOST')
      const current = await lstat(lockPath)
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== acquired.dev || current.ino !== acquired.ino
        || (current.mode & 0o077) !== 0 || current.uid !== acquired.uid) fail('PLATFORM_MAINTENANCE_LOCK_LOST')
      const entries = await readdir(lockPath)
      if (entries.length !== 1 || entries[0] !== 'owner.json') fail('PLATFORM_MAINTENANCE_LOCK_LOST')
      const handle = await open(path.join(lockPath, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 || (stat.mode & 0o077) !== 0 || stat.uid !== acquired.uid) fail('PLATFORM_MAINTENANCE_LOCK_LOST')
        const bytes = Buffer.alloc(1025), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
        const owner = JSON.parse(bytes.subarray(0, bytesRead).toString())
        if (owner.identity !== identity || owner.role !== role) fail('PLATFORM_MAINTENANCE_LOCK_LOST')
      } finally { await handle.close() }
    },
    async release() {
      if (released) return
      await this.assertOwned()
      await rm(lockPath, { recursive: true })
      released = true
    },
  }
}
export type PlatformMaintenanceLease = Awaited<ReturnType<typeof acquirePlatformMaintenanceLock>>
