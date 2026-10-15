import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProcessRunner } from '../process.js'

export interface IosDemoProcessTarget {
  udid: string
  deviceIdentifier: string
  bundleId: string
  /** Trusted Host identity: reverified product for SDK execution, or an
   * administrator-registered installed Demo for standalone import. Never a
   * browser field/display name; observation alone is not signature evidence. */
  version: string
  bundleVersion: string
  executableName: string
}
export interface IosDemoProcessObservation {
  target: Readonly<IosDemoProcessTarget>
  observedAt: string
  installationUrl: string
  processIds: readonly number[]
  demoProcessAbsent: boolean
}

type Row = Record<string, unknown>
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
  return value as Row
}
function filePath(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
  const url = new URL(value)
  if (url.protocol !== 'file:' || url.host || url.search || url.hash || url.href !== value) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
  const decoded = fileURLToPath(url)
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\') || posix.normalize(decoded) !== decoded) {
    throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
  }
  return decoded
}
async function readResult(file: string, commandType: string): Promise<Row> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size < 2 || before.size > 2 * 1024 * 1024) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!read.bytesRead) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
      offset += read.bytesRead
    }
    const after = await handle.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
    const doc = row(JSON.parse(bytes.toString('utf8'))), info = row(doc.info)
    if (info.jsonVersion !== 3 || info.outcome !== 'success' || info.commandType !== commandType) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
    return row(doc.result)
  } finally { await handle.close() }
}

/** Independent host-side process controller, not an execution gate or lease
 * release authority. Call ONLY inside the same physical fence as install/AFC.
 * Absence of this Demo process does not prove that host/AFC operations settled.
 * No display-name/PID-from-stdout fallback, auto pairing, trust or force-kill.
 */
export class IosDemoProcessControl {
  readonly target: Readonly<IosDemoProcessTarget>
  constructor(target: IosDemoProcessTarget, private readonly runner: ProcessRunner,
    private readonly now: () => string = () => new Date().toISOString()) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(target.udid)
      || !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(target.deviceIdentifier)
      || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(target.bundleId)
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(target.executableName)
      || ![target.version, target.bundleVersion].every(v => typeof v === 'string' && v.length > 0 && v.length <= 128)) {
      throw new Error('IOS_DEMO_PROCESS_TARGET_INVALID')
    }
    this.target = Object.freeze({ ...target })
  }
  private guard(signal: AbortSignal) {
    if (signal.aborted) throw new Error('IOS_XCODE_EXECUTION_ABORTED')
  }
  private stamp() {
    const value = this.now()
    if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('IOS_DEMO_PROCESS_CLOCK_INVALID')
    return value
  }
  private async query(kind: 'details' | 'apps' | 'processes' | 'terminate', signal: AbortSignal, pid?: number) {
    this.guard(signal)
    const root = await mkdtemp(join(await realpath(tmpdir()), 'ios-demo-process-'))
    try {
      const file = join(root, 'result.json')
      const args = ['devicectl', 'device', kind === 'terminate' ? 'process' : 'info', kind, '--device', this.target.udid]
      if (kind === 'apps') args.push('--bundle-id', this.target.bundleId)
      if (kind === 'terminate') args.push('--pid', String(pid))
      args.push('--timeout', '20', '--json-output', file)
      const result = await this.runner.run('xcrun', args, { signal, timeoutMs: 25_000, maxOutputBytes: 128 * 1024 })
      this.guard(signal)
      // devicectl's human stdout is intentionally ignored; `info processes` can
      // exceed the bounded capture while its JSON output file remains valid.
      if (result.code !== 0) throw new Error('IOS_DEMO_PROCESS_QUERY_FAILED')
      const data = await readResult(file, `devicectl.device.${kind === 'terminate' ? 'process' : 'info'}.${kind}`)
      this.guard(signal)
      return data
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  private device(data: Row) {
    const hardware = row(data.hardwareProperties), connection = row(data.connectionProperties), properties = row(data.deviceProperties)
    if (hardware.udid !== this.target.udid || data.identifier !== this.target.deviceIdentifier
      || hardware.platform !== 'iOS' || hardware.deviceType !== 'iPhone' || hardware.reality !== 'physical') throw new Error('IOS_DEMO_PROCESS_DEVICE_MISMATCH')
    if (connection.pairingState !== 'paired' || connection.transportType !== 'wired' || connection.tunnelState !== 'connected'
      || properties.developerModeStatus !== 'enabled' || properties.ddiServicesAvailable !== true || properties.bootState !== 'booted') {
      throw new Error('IOS_DEMO_PROCESS_DEVICE_NOT_READY')
    }
  }
  private application(data: Row) {
    if (data.deviceIdentifier !== this.target.deviceIdentifier || data.matchingBundleIdentifier !== this.target.bundleId
      || !Array.isArray(data.apps) || data.apps.length !== 1) throw new Error('IOS_DEMO_PROCESS_APP_MISMATCH')
    const app = row(data.apps[0])
    if (app.bundleIdentifier !== this.target.bundleId || app.version !== this.target.version || app.bundleVersion !== this.target.bundleVersion) throw new Error('IOS_DEMO_PROCESS_APP_MISMATCH')
    const root = filePath(app.url)
    if (!/^\/private\/var\/containers\/Bundle\/Application\/[a-fA-F0-9-]{36}\/[^/]+\.app\/$/.test(root)) throw new Error('IOS_DEMO_PROCESS_APP_MISMATCH')
    return { root, url: app.url as string }
  }
  async observe(signal: AbortSignal): Promise<Readonly<IosDemoProcessObservation>> {
    this.guard(signal); this.stamp()
    this.device(await this.query('details', signal))
    const app = this.application(await this.query('apps', signal))
    // Conservative start of the process query, not the end of later app/device
    // rechecks. Slow follow-up queries must not make an old absence sample
    // appear fresh to an admission or release caller.
    const observedAt = this.stamp()
    const processes = await this.query('processes', signal)
    if (processes.deviceIdentifier !== this.target.deviceIdentifier || !Array.isArray(processes.runningProcesses)
      || processes.runningProcesses.length > 20_000) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
    const ids: number[] = [], seen = new Set<number>()
    for (const item of processes.runningProcesses) {
      const process = row(item), pid = process.processIdentifier, executable = filePath(process.executable)
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || seen.has(pid)) throw new Error('IOS_DEMO_PROCESS_OBSERVATION_INVALID')
      seen.add(pid)
      if (executable === app.root + this.target.executableName) ids.push(pid)
      else if (executable.startsWith(app.root)) throw new Error('IOS_DEMO_PROCESS_IDENTITY_UNCERTAIN')
    }
    const after = this.application(await this.query('apps', signal))
    if (after.url !== app.url) throw new Error('IOS_DEMO_PROCESS_APP_CHANGED')
    this.device(await this.query('details', signal))
    this.guard(signal); this.stamp()
    return Object.freeze({ target: this.target, observedAt, installationUrl: app.url,
      processIds: Object.freeze(ids), demoProcessAbsent: ids.length === 0 })
  }
  async stopAndObserve(signal: AbortSignal): Promise<Readonly<IosDemoProcessObservation>> {
    // Bounded: a relaunched/still-running App is recovery-required, not idle.
    for (let attempt = 0; attempt <= 3; attempt++) {
      const observed = await this.observe(signal)
      if (observed.demoProcessAbsent) return observed
      if (attempt === 3) break
      // Kill only one freshly observed exact executable per iteration. The next
      // observation rechecks installation/connection/identity before any retry.
      // devicectl's PID-only API is not an atomic executable compare-and-kill.
      await this.query('terminate', signal, observed.processIds[0])
    }
    throw new Error('IOS_DEMO_PROCESS_STILL_RUNNING')
  }
}
