import { describe, expect, it, vi } from 'vitest'
import { access, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import type { ProcessRunner, ProcessResult } from '../process.js'
import { checkIosDeviceReadiness } from './device-readiness.js'

const target = { udid: '00008150-000404A80E62401C', bundleId: 'com.morphoinc.VideoStabilizerDemoAPO' }
const identifier = '2F6E548B-D71A-5697-9C91-CCA6010EFD6A'
const now = () => '2026-10-12T07:00:00.000Z'
const signal = () => new AbortController().signal
const success: ProcessResult = { code: 0, stdout: 'human output is not an observation', stderr: '' }
function details() {
  return { identifier, hardwareProperties: { udid: target.udid, platform: 'iOS', deviceType: 'iPhone', reality: 'physical', productType: 'iPhone18,1' },
    deviceProperties: { name: 'iPhone 17 Pro', osVersionNumber: '26.6.2', developerModeStatus: 'enabled', ddiServicesAvailable: true, bootState: 'booted' },
    connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' } }
}
function fixture(options: { installed?: boolean; before?: (value: ReturnType<typeof details>) => void; after?: (value: ReturnType<typeof details>) => void;
  apps?: (value: Record<string, unknown>) => void; broken?: 'code' | 'truncated' | 'missing' | 'json' | 'schema' | 'link'; breakAt?: number; abort?: AbortController } = {}) {
  const paths: string[] = []; const calls: string[][] = []; let count = 0
  const runner: ProcessRunner = { run: vi.fn<ProcessRunner['run']>(async (_command, args) => {
    calls.push(args); count++
    const file = args[args.indexOf('--json-output') + 1]; paths.push(file)
    if (options.broken && count === (options.breakAt ?? 1)) {
      if (options.broken === 'code') return { ...success, code: 1, stdout: 'Apps installed: none' }
      if (options.broken === 'truncated') return { ...success, stdoutTruncated: true }
      if (options.broken === 'missing') return success
      if (options.broken === 'json') { await writeFile(file, '{}invalid'); return success }
      if (options.broken === 'link') { await symlink('/dev/null', file); return success }
      if (options.broken === 'schema') { await writeFile(file, JSON.stringify({ info: { jsonVersion: 4 }, result: details() })); return success }
    }
    let result: Record<string, unknown>
    if (args[3] === 'apps') {
      result = { deviceIdentifier: identifier, matchingBundleIdentifier: target.bundleId, defaultAppsIncluded: true,
        apps: options.installed ? [{ bundleIdentifier: target.bundleId, version: '1.0', bundleVersion: '1' }] : [] }
      options.apps?.(result)
    } else {
      result = details(); (count === 1 ? options.before : options.after)?.(result as ReturnType<typeof details>)
    }
    await writeFile(file, JSON.stringify({ info: { jsonVersion: 3 }, result }))
    options.abort?.abort()
    return success
  }) }
  return { runner, paths, calls }
}

describe('explicit read-only iOS device observation', () => {
  it('binds all queries to UDID, observes absence only from complete JSON, and removes temporary files', async () => {
    const s = fixture(); const result = await checkIosDeviceReadiness(target, s.runner, signal(), now)
    expect(result).toMatchObject({ status: 'app_missing', blockers: ['DEMO_APP_NOT_INSTALLED'], app: { installed: false },
      device: { model: 'iPhone18,1', transport: 'wired', developerMode: 'enabled' }, executionEnabled: false, installAuthorized: false })
    expect(s.calls.map(args => args[3])).toEqual(['details', 'apps', 'details'])
    for (const args of s.calls) { expect(args[args.indexOf('--device') + 1]).toBe(target.udid); expect(args).toContain('--json-output') }
    expect(s.calls[1]).toContain('--include-all-apps'); expect(s.calls[1][s.calls[1].indexOf('--bundle-id') + 1]).toBe(target.bundleId)
    for (const path of s.paths) await expect(access(path)).rejects.toThrow()
  })
  it('observing an installed app NEVER grants readiness, identity, trust or execution authority', async () => {
    const s = fixture({ installed: true }); const result = await checkIosDeviceReadiness(target, s.runner, signal(), now)
    expect(result).toMatchObject({ status: 'prerequisites_observed', app: { installed: true, version: '1.0', bundleVersion: '1' },
      executionEnabled: false, installAuthorized: false })
    expect(result.unknownChecks).toContain('developer_trust'); expect(result.unknownChecks).toContain('afc_access')
    expect(result.unknownChecks).toContain('exclusive_ownership_and_idle')
  })
  it.each(['code', 'truncated', 'missing', 'json', 'schema', 'link'] as const)('does not infer app absence or untrusted developer after %s failure', async broken => {
    const s = fixture({ broken, breakAt: 2 }); const result = await checkIosDeviceReadiness(target, s.runner, signal(), now)
    expect(result.status).toBe('observation_failed'); expect(result.app).toBeUndefined(); expect(result.device).toBeUndefined()
    expect(result.blockers).toContain('DEVICE_OBSERVATION_FAILED'); expect(result.blockers).not.toContain('DEMO_APP_NOT_INSTALLED')
    for (const path of s.paths) await expect(access(path)).rejects.toThrow()
  })
  it.each([
    ['PAIRING_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.connectionProperties.pairingState = 'unknown' }],
    ['DEVELOPER_MODE_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.deviceProperties.developerModeStatus = 'disabled' }],
    ['WIRED_CONNECTION_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.connectionProperties.transportType = 'network' }],
    ['DEVICE_TUNNEL_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.connectionProperties.tunnelState = 'disconnected' }],
    ['DDI_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.deviceProperties.ddiServicesAvailable = false }],
    ['DEVICE_BOOT_NOT_CONFIRMED', (d: ReturnType<typeof details>) => { d.deviceProperties.bootState = 'unknown' }],
  ] as const)('records %s without querying app, launching, pairing or changing device', async (code, before) => {
    const s = fixture({ before }); const result = await checkIosDeviceReadiness(target, s.runner, signal(), now)
    expect(result).toMatchObject({ status: 'device_blocked', blockers: [code] }); expect(s.calls).toHaveLength(1)
  })
  it.each(['udid', 'platform', 'deviceType', 'reality'] as const)('rejects wrong device %s', async key => {
    const s = fixture({ before: d => { d.hardwareProperties[key] = 'wrong' } })
    expect(await checkIosDeviceReadiness(target, s.runner, signal(), now)).toMatchObject({ status: 'observation_failed', blockers: ['DEVICE_IDENTITY_MISMATCH', 'STAGE_DEVICE_BEFORE'] })
  })
  it('rejects an identity/connection change after observing the app instead of accepting a stale observation', async () => {
    const s = fixture({ installed: true, after: d => { d.connectionProperties.tunnelState = 'disconnected' } })
    expect(await checkIosDeviceReadiness(target, s.runner, signal(), now)).toMatchObject({ status: 'observation_failed', blockers: ['DEVICE_CHANGED_DURING_OBSERVATION', 'STAGE_DEVICE_AFTER'] })
  })
  it.each(['deviceIdentifier', 'matchingBundleIdentifier', 'defaultAppsIncluded', 'apps'] as const)('rejects incomplete/wrong app query scope: %s', async key => {
    const s = fixture({ apps: d => { delete d[key] } })
    expect(await checkIosDeviceReadiness(target, s.runner, signal(), now)).toMatchObject({ status: 'observation_failed' })
  })
  it('does not accept another bundle returned for the target or more than one app', async () => {
    for (const apps of [[{ bundleIdentifier: 'other.app', version: '1', bundleVersion: '1' }],
      [{ bundleIdentifier: target.bundleId }, { bundleIdentifier: target.bundleId }]]) {
      const s = fixture({ apps: d => { d.apps = apps } })
      expect(await checkIosDeviceReadiness(target, s.runner, signal(), now)).toMatchObject({ status: 'observation_failed' })
    }
  })
  it('aborts after an in-flight observation without continuing or returning a misleading success', async () => {
    const controller = new AbortController(), s = fixture({ abort: controller })
    await expect(checkIosDeviceReadiness(target, s.runner, controller.signal, now)).rejects.toThrow('DEVICE_OBSERVATION_ABORTED')
    expect(s.calls).toHaveLength(1); for (const path of s.paths) await expect(access(path)).rejects.toThrow()
  })
  it('aborted or invalid targets and invalid clocks do not run commands', async () => {
    const s = fixture(), controller = new AbortController(); controller.abort()
    await expect(checkIosDeviceReadiness(target, s.runner, controller.signal, now)).rejects.toThrow('DEVICE_OBSERVATION_ABORTED')
    for (const udid of ['', '--device', 'iPhone 17 Pro', 'a;b']) await expect(checkIosDeviceReadiness({ ...target, udid }, s.runner, signal(), now)).rejects.toThrow('INVALID_DEVICE_OBSERVATION_TARGET')
    await expect(checkIosDeviceReadiness({ ...target, bundleId: '--install' }, s.runner, signal(), now)).rejects.toThrow('INVALID_DEVICE_OBSERVATION_TARGET')
    await expect(checkIosDeviceReadiness(target, s.runner, signal(), () => 'yesterday')).rejects.toThrow('INVALID_OBSERVATION_CLOCK')
    expect(s.calls).toEqual([])
  })
  it('rejects CLI missing configuration before device access', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-ios-device-readiness.mjs'], {
      env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10_000,
    })
    expect(result.status).toBe(2); expect(result.stderr).toContain('IOS_READINESS_UDID'); expect(result.stdout).toBe('')
  })
})
