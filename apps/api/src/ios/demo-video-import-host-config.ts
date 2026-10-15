import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AppConfig } from '../config.js'
import { IosDemoProcessControl } from '../execution/ios-demo-process-control.js'
import type { IosDemoVideoImportHostOptions } from './platform-demo-video-import.js'
import { checkDemoImportDeployment } from './demo-video-import-preflight.js'

export interface DemoImportHostConfigReference {
  readonly path: string
  readonly sha256: string
}
export type ConfiguredDemoImportHost = Pick<IosDemoVideoImportHostOptions, 'binding' | 'afc' | 'scratchRoot'>
const invalid = () => new Error('IOS_DEMO_IMPORT_HOST_CONFIG_INVALID')
const absolute = (value: unknown): value is string => typeof value === 'string' && path.isAbsolute(value)
  && path.resolve(value) === value && !/[\x00-\x1f\x7f\\]/.test(value)
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const row = value as Record<string, unknown>
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) throw invalid()
  return row
}
function text(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.length || value.length > max || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw invalid()
  return value
}
function overlaps(a: string, b: string) {
  const inside = (parent: string, child: string) => {
    const relative = path.relative(parent, child)
    return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  }
  return inside(a, b) || inside(b, a)
}
// Reject replaceable tool/config ancestors. A root-owned sticky temp root is
// acceptable only because the next private, owned directory protects its entry.
async function stableAncestors(value: string) {
  for (let parent = path.dirname(value); ; parent = path.dirname(parent)) {
    const info = await lstat(parent)
    const stickyRoot = info.uid === 0 && (info.mode & 0o1000) !== 0
    if (!info.isDirectory() || info.isSymbolicLink()
      || ((info.mode & 0o022) !== 0 && !stickyRoot)
      || (process.getuid && info.uid !== process.getuid() && info.uid !== 0)) throw invalid()
    if (parent === path.dirname(parent)) break
  }
}
async function privatePath(value: string, directory: boolean) {
  if (!absolute(value)) throw invalid()
  await stableAncestors(value)
  const info = await lstat(value)
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())
    || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())
    || await realpath(value) !== value || (!directory && info.nlink !== 1)) throw invalid()
}
async function tool(value: unknown, executable: boolean): Promise<string> {
  if (!absolute(value)) throw invalid()
  // Validate the target but preserve the virtualenv entry point: replacing it
  // with its realpath can discard the environment containing pymobiledevice3.
  const resolved = await realpath(value), info = await lstat(resolved)
  await stableAncestors(value); await stableAncestors(resolved)
  if (!info.isFile() || (info.mode & 0o022) !== 0) throw invalid()
  await access(resolved, executable ? constants.X_OK : constants.R_OK)
  return value
}

/** Administrator-only startup loader. No process execution, directory creation,
 * migration or device I/O. Refuse stale/partial schema before PlatformDatabase
 * can run its normal startup writes. Failure diagnostics contain no identities. */
export async function loadConfiguredDemoImportHost(config: Pick<AppConfig,
  'iosDemoVideoImport' | 'iosXcodeDeviceFenceDir' | 'dataDir' | 'databasePath' | 'artifactsDir' | 'tasksDir'>): Promise<ConfiguredDemoImportHost | undefined> {
  const reference = config.iosDemoVideoImport
  if (!reference) return undefined
  try {
    if (!/^[a-f0-9]{64}$/.test(reference.sha256)) throw invalid()
    await privatePath(reference.path, false)
    const handle = await open(reference.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    let bytes: Buffer
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1 || before.size < 2 || before.size > 16384
        || (before.mode & 0o077) !== 0 || (process.getuid && before.uid !== process.getuid())) throw invalid()
      // Bounded even if the file grows after stat; read one extra byte to reject it.
      const buffer = Buffer.alloc(16385)
      let length = 0
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, null)
        if (!result.bytesRead) break
        length += result.bytesRead
      }
      bytes = buffer.subarray(0, length)
      const after = await handle.stat()
      if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw invalid()
    } finally { await handle.close() }
    if (createHash('sha256').update(bytes).digest('hex') !== reference.sha256) throw invalid()
    const doc = object(JSON.parse(bytes.toString('utf8')), ['schemaVersion', 'binding', 'afc', 'scratchRoot', 'fenceRoot'])
    if (doc.schemaVersion !== 1 || !absolute(doc.scratchRoot) || !absolute(doc.fenceRoot)) throw invalid()
    const fenceRoot = config.iosXcodeDeviceFenceDir ?? path.join(config.dataDir, 'ios-device-fences')
    if (doc.fenceRoot !== fenceRoot) throw new Error('IOS_DEMO_IMPORT_FENCE_CONFIG_MISMATCH')
    await privatePath(fenceRoot, true); await privatePath(doc.scratchRoot, true)
    const binding = object(doc.binding, ['deviceId', 'application'])
    const application = object(binding.application, ['udid', 'deviceIdentifier', 'bundleId', 'version', 'bundleVersion', 'executableName'])
    const target = {
      udid: text(application.udid), deviceIdentifier: text(application.deviceIdentifier), bundleId: text(application.bundleId, 255),
      version: text(application.version), bundleVersion: text(application.bundleVersion), executableName: text(application.executableName),
    }
    // Reuse adapter validation; the constructor never invokes its runner.
    new IosDemoProcessControl(target, { run: async () => { throw new Error('HOST_CONFIG_MUST_NOT_EXECUTE') } })
    const afc = object(doc.afc, ['afcPythonPath', 'afcToolPath'])
    const python = await tool(afc.afcPythonPath, true), helper = await tool(afc.afcToolPath, false)
    const protectedPaths = [config.artifactsDir, config.tasksDir, config.databasePath, reference.path, python, helper, await realpath(python), await realpath(helper)]
    // Existing protected paths may be aliases; compare their canonical targets too.
    for (const value of [...protectedPaths]) {
      try { protectedPaths.push(await realpath(value)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw invalid()
      }
    }
    if (overlaps(doc.scratchRoot, fenceRoot) || protectedPaths.some(value => overlaps(doc.scratchRoot as string, value) || overlaps(fenceRoot, value))) throw invalid()
    const snapshot = await checkDemoImportDeployment({ databasePath: config.databasePath, fenceRoot })
    if (snapshot.status !== 'schema_present') throw new Error('IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY')
    // Reject stale administrator bindings before normal database startup writes.
    const deviceId = text(binding.deviceId)
    const db = new DatabaseSync(config.databasePath, { readOnly: true })
    try {
      db.exec('PRAGMA query_only = ON')
      const device = db.prepare('SELECT serial, platform, eligible FROM devices WHERE id = ?').get(deviceId)
      if (!device || device.platform !== 'ios' || !device.eligible || device.serial !== target.udid) throw invalid()
    } finally { db.close() }
    return Object.freeze({ binding: Object.freeze({ deviceId, application: Object.freeze(target) }),
      afc: Object.freeze({ afcPythonPath: python, afcToolPath: helper }), scratchRoot: doc.scratchRoot })
  } catch (error) {
    if (error instanceof Error && ['IOS_DEMO_IMPORT_FENCE_CONFIG_MISMATCH', 'IOS_DEMO_IMPORT_DEPLOYMENT_NOT_READY'].includes(error.message)) throw error
    throw invalid()
  }
}
