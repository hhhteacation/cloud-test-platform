import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProcessRunner } from '../process.js'

// Observation only. Never satisfies IosDemoDeviceGate: no app attestation,
// lock-state proof, installation authority, cross-process fencing or idle proof.
export interface IosDeviceReadinessObservation {
  status: 'observation_failed' | 'device_blocked' | 'app_missing' | 'prerequisites_observed'
  observedAt: string
  target: { udid: string; bundleId: string }
  blockers: string[]
  device?: { identifier: string; name: string; model: string; osVersion: string;
    pairing: string; developerMode: string; transport: string; tunnel: string; ddiAvailable: boolean }
  app?: { installed: boolean; version?: string; bundleVersion?: string }
  executionEnabled: false
  installAuthorized: false
  unknownChecks: readonly ['screen_lock', 'application_identity_and_protocol', 'developer_trust', 'afc_access', 'exclusive_ownership_and_idle']
}

type ObjectValue = Record<string, unknown>
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DEVICE_OBSERVATION_INVALID')
  return value as ObjectValue
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 512) throw new Error('DEVICE_OBSERVATION_INVALID')
  return value
}
async function resultFile(path: string): Promise<ObjectValue> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size < 2 || before.size > 1024 * 1024) throw new Error('DEVICE_OBSERVATION_INVALID')
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!read.bytesRead) throw new Error('DEVICE_OBSERVATION_INVALID')
      offset += read.bytesRead
    }
    const after = await handle.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('DEVICE_OBSERVATION_INVALID')
    const document = object(JSON.parse(bytes.toString('utf8')))
    // Local Xcode's documented JSON interface, not its human-facing stdout.
    if (object(document.info).jsonVersion !== 3) throw new Error('DEVICE_OBSERVATION_INVALID')
    return object(document.result)
  } finally { await handle.close() }
}

export async function checkIosDeviceReadiness(
  target: { readonly udid: string; readonly bundleId: string }, runner: ProcessRunner,
  signal: AbortSignal, now: () => string = () => new Date().toISOString(),
): Promise<IosDeviceReadinessObservation> {
  if (!/^(?:[A-Fa-f0-9]{8}-[A-Fa-f0-9]{16}|[A-Fa-f0-9]{40})$/.test(target.udid)
    || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/.test(target.bundleId)
    || target.bundleId.length > 255) throw new Error('INVALID_DEVICE_OBSERVATION_TARGET')
  // Copy before async work; callers cannot redirect later commands by mutating input.
  const bound = Object.freeze({ udid: target.udid, bundleId: target.bundleId })
  const guard = () => { if (signal.aborted) throw new Error('DEVICE_OBSERVATION_ABORTED') }
  const stamp = () => {
    const value = now()
    if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('INVALID_OBSERVATION_CLOCK')
    return value
  }
  guard(); stamp()
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ios-device-observation-'))
  let stage = 'device_before', device: IosDeviceReadinessObservation['device']
  const base = () => ({ observedAt: stamp(), target: bound, executionEnabled: false as const, installAuthorized: false as const,
    unknownChecks: ['screen_lock', 'application_identity_and_protocol', 'developer_trust', 'afc_access', 'exclusive_ownership_and_idle'] as const })
  const query = async (kind: 'details' | 'apps', name: string) => {
    guard()
    const file = join(root, name + '.json')
    const args = ['devicectl', 'device', 'info', kind, '--device', bound.udid]
    if (kind === 'apps') args.push('--include-all-apps', '--bundle-id', bound.bundleId)
    args.push('--timeout', '20', '--json-output', file)
    const response = await runner.run('xcrun', args, { timeoutMs: 25_000, maxOutputBytes: 128 * 1024, signal })
    guard()
    if (response.code !== 0 || response.stdoutTruncated || response.stderrTruncated) throw new Error('DEVICE_OBSERVATION_FAILED')
    const json = await resultFile(file); guard(); return json
  }
  const details = (data: ObjectValue) => {
    const hardware = object(data.hardwareProperties), properties = object(data.deviceProperties), connection = object(data.connectionProperties)
    if (hardware.udid !== bound.udid || hardware.platform !== 'iOS' || hardware.deviceType !== 'iPhone'
      || hardware.reality !== 'physical') throw new Error('DEVICE_IDENTITY_MISMATCH')
    const identifier = text(data.identifier)
    if (!/^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/.test(identifier)) throw new Error('DEVICE_OBSERVATION_INVALID')
    const observation = { identifier, name: text(properties.name), model: text(hardware.productType), osVersion: text(properties.osVersionNumber),
      pairing: text(connection.pairingState), developerMode: text(properties.developerModeStatus), transport: text(connection.transportType),
      tunnel: text(connection.tunnelState), ddiAvailable: properties.ddiServicesAvailable === true }
    const blockers: string[] = []
    if (observation.pairing !== 'paired') blockers.push('PAIRING_NOT_CONFIRMED')
    if (observation.developerMode !== 'enabled') blockers.push('DEVELOPER_MODE_NOT_CONFIRMED')
    if (observation.transport !== 'wired') blockers.push('WIRED_CONNECTION_NOT_CONFIRMED')
    if (observation.tunnel !== 'connected') blockers.push('DEVICE_TUNNEL_NOT_CONFIRMED')
    if (!observation.ddiAvailable) blockers.push('DDI_NOT_CONFIRMED')
    if (properties.bootState !== 'booted') blockers.push('DEVICE_BOOT_NOT_CONFIRMED')
    return { observation, blockers }
  }
  try {
    const first = details(await query('details', 'before')); device = first.observation
    if (first.blockers.length) return { ...base(), status: 'device_blocked', device, blockers: first.blockers }
    stage = 'application'
    const apps = await query('apps', 'apps')
    if (apps.deviceIdentifier !== device.identifier || apps.matchingBundleIdentifier !== bound.bundleId
      || apps.defaultAppsIncluded !== true || !Array.isArray(apps.apps)) throw new Error('DEVICE_OBSERVATION_INVALID')
    const matches = apps.apps.map(object)
    if (matches.length > 1 || matches.some(app => app.bundleIdentifier !== bound.bundleId)) throw new Error('DEVICE_OBSERVATION_INVALID')
    const app = matches.length === 0 ? { installed: false } : { installed: true,
      version: text(matches[0].version), bundleVersion: text(matches[0].bundleVersion) }
    stage = 'device_after'
    const last = details(await query('details', 'after'))
    if (JSON.stringify(last.observation) !== JSON.stringify(device) || last.blockers.length) throw new Error('DEVICE_CHANGED_DURING_OBSERVATION')
    guard()
    return { ...base(), status: app.installed ? 'prerequisites_observed' : 'app_missing', device: last.observation, app,
      blockers: app.installed ? [] : ['DEMO_APP_NOT_INSTALLED'] }
  } catch (error) {
    guard()
    // Communication failure/invalid JSON is never proof of absence or untrusted developer.
    const code = error instanceof Error && ['DEVICE_IDENTITY_MISMATCH', 'DEVICE_CHANGED_DURING_OBSERVATION'].includes(error.message)
      ? error.message : 'DEVICE_OBSERVATION_FAILED'
    return { ...base(), status: 'observation_failed', blockers: [code, `STAGE_${stage.toUpperCase()}`] }
  } finally { await rm(root, { recursive: true, force: true }) }
}
