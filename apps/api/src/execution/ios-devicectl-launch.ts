import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { IosDemoRunClaim } from '../database/stores/ios-demo-sdk-run-store.js'
import type { ProcessRunner } from '../process.js'
import type { IosDemoProcessObservation, IosDemoProcessTarget } from './ios-demo-process-control.js'

const invalid = () => new Error('IOS_DEMO_RUN_LAUNCH_RESULT_INVALID')
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}
function executableUrl(installationUrl: string, name: string) {
  try {
    const url = new URL(installationUrl)
    if (url.protocol !== 'file:' || url.host || url.search || url.hash || url.href !== installationUrl
      || !url.pathname.endsWith('.app/') || /%2f|%5c|%00/i.test(url.pathname)) throw invalid()
    return new URL(name, url).href
  } catch { throw invalid() }
}

/** Deliberately narrow launch-result dialect. Tests use synthetic fixtures, NOT
 * a captured successful launch on this Host. A different Xcode dialect must fail
 * closed until independently inspected; never search arbitrary nested PID keys.
 * Bundle identity is bound through the observed installed executable URL and
 * the exact command arguments, not a display name or stdout PID.
 */
export function parseIosDevicectlLaunchResult(value: unknown, expected: {
  target: Readonly<IosDemoProcessTarget>; installationUrl: string; arguments: readonly string[]
}): number {
  const doc = object(value), info = object(doc.info), result = object(doc.result)
  if (info.jsonVersion !== 3 || info.outcome !== 'success'
    || info.commandType !== 'devicectl.device.process.launch'
    || !isDeepStrictEqual(info.arguments, expected.arguments)
    || doc.error !== undefined
    || result.deviceIdentifier !== expected.target.deviceIdentifier) throw invalid()
  const process = object(result.process), pid = process.processIdentifier
  if (process.executable !== executableUrl(expected.installationUrl, expected.target.executableName)
    || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) throw invalid()
  return pid
}

async function readReceipt(path: string) {
  // NONBLOCK avoids hanging on a substituted FIFO; NOFOLLOW rejects symlinks.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size < 2 || before.size > 1024 * 1024
      || (process.getuid && before.uid !== process.getuid())) throw invalid()
    await handle.chmod(0o600)
    const stable = await handle.stat(), bytes = Buffer.alloc(stable.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!read.bytesRead) throw invalid()
      offset += read.bytesRead
    }
    const after = await handle.stat(), pathStat = await lstat(path)
    if (after.size !== stable.size || after.mtimeMs !== stable.mtimeMs || after.ctimeMs !== stable.ctimeMs
      || after.nlink !== 1 || !pathStat.isFile() || pathStat.ino !== after.ino || pathStat.dev !== after.dev) throw invalid()
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { value: JSON.parse(text) as unknown, sha256: createHash('sha256').update(bytes).digest('hex') }
  } finally { await handle.close() }
}

export interface IosDevicectlLauncherOptions {
  target: Readonly<IosDemoProcessTarget>
  /** Existing owner-only, canonical Host staging directory, never HTTP input. */
  stagingRoot: string
  runner: ProcessRunner
  /** Required local authority: verify SQL launch_requested + exact claim and
   * held physical fence. Called again immediately before the launch side effect. */
  assertAuthorized(claim: IosDemoRunClaim): void
  now?: () => string
}
export interface IosDevicectlLaunchReceipt {
  processId: number
  resultPath: string
  sha256: string
}
/** One attempt per run within this instance, even after timeout/invalid JSON.
 * The durable launch intent remains the coordinator/store's responsibility;
 * creating a new instance NEVER authorizes replay or recovery after restart.
 * Keeps private JSON receipts on both success and failure for manual inspection.
 * Does not stop the phone App, attach a console, upload inputs, or retry launch.
 */
export class IosDevicectlLauncher {
  private readonly consumed = new Set<string>()
  private readonly target: Readonly<IosDemoProcessTarget>
  constructor(private readonly options: IosDevicectlLauncherOptions) {
    this.target = Object.freeze({ ...options.target })
    if (!isAbsolute(options.stagingRoot) || resolve(options.stagingRoot) !== options.stagingRoot) {
      throw new Error('IOS_DEMO_RUN_STAGING_UNSAFE')
    }
  }
  private guard(claim: IosDemoRunClaim, before: IosDemoProcessObservation, signal: AbortSignal) {
    if (signal.aborted) throw new Error('IOS_DEMO_RUN_ABORTED')
    if (!isDeepStrictEqual(claim.application, this.target) || !isDeepStrictEqual(before.target, this.target)
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim.leaseId)
      || claim.targetKey !== createHash('sha256').update(this.target.udid.toUpperCase()).digest('hex')
      || !Number.isSafeInteger(claim.fencingToken) || claim.fencingToken < 1 || !claim.ownerId) {
      throw new Error('IOS_DEMO_RUN_BINDING_MISMATCH')
    }
    const now = Date.parse((this.options.now ?? (() => new Date().toISOString()))()), at = Date.parse(before.observedAt)
    if (!Number.isFinite(now) || !Number.isFinite(at) || new Date(at).toISOString() !== before.observedAt
      || now < at || now - at > 5000 || before.demoProcessAbsent !== true
      || !Array.isArray(before.processIds) || before.processIds.length !== 0) {
      throw new Error('IOS_DEMO_RUN_PRELAUNCH_CHANGED')
    }
    executableUrl(before.installationUrl, this.target.executableName)
    this.options.assertAuthorized(claim)
  }
  async launchOnce(input: IosDemoRunClaim, observation: IosDemoProcessObservation, signal: AbortSignal): Promise<IosDevicectlLaunchReceipt> {
    // Snapshot before the first await; no caller mutation may retarget the command.
    const claim = structuredClone(input), before = structuredClone(observation)
    this.guard(claim, before, signal)
    if (this.consumed.has(claim.leaseId)) throw new Error('IOS_DEMO_RUN_LAUNCH_ALREADY_ATTEMPTED')
    this.consumed.add(claim.leaseId)
    const root = this.options.stagingRoot, stat = await lstat(root)
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())
      || await realpath(root) !== root) throw new Error('IOS_DEMO_RUN_STAGING_UNSAFE')
    const dir = await mkdtemp(join(root, 'launch-')), file = join(dir, 'result.json')
    // Explicit empty env overrides inherited DEVICECTL_CHILD_* variables.
    const args = ['devicectl', 'device', 'process', 'launch', '--device', this.target.udid,
      '--timeout', '20', '--json-output', file, '--environment-variables', '{}', this.target.bundleId]
    this.guard(claim, before, signal)
    let result
    try {
      result = await this.options.runner.run('xcrun', args, { signal, timeoutMs: 25_000, maxOutputBytes: 128 * 1024 })
    } catch { throw new Error('IOS_DEMO_RUN_LAUNCH_OUTCOME_UNKNOWN') }
    if (signal.aborted || result.code !== 0 || result.stdoutTruncated || result.stderrTruncated) {
      throw new Error('IOS_DEMO_RUN_LAUNCH_OUTCOME_UNKNOWN')
    }
    try {
      const receipt = await readReceipt(file)
      if (signal.aborted) throw invalid()
      const processId = parseIosDevicectlLaunchResult(receipt.value, { target: this.target,
        installationUrl: before.installationUrl, arguments: args })
      return { processId, resultPath: file, sha256: receipt.sha256 }
    } catch { throw invalid() }
  }
}
