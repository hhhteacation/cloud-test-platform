import { writeFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import type { ProcessRunner } from '../process.js'
import { IosDemoProcessControl } from './ios-demo-process-control.js'

// Synthetic behavior fixtures. Field names were observed with Xcode 518.33 on
// 2026-10-13; the Demo PID/path below is NOT evidence of a real launch/stop.
const target = { udid: '00008150-000404A80E62401C', deviceIdentifier: '2F6E548B-D71A-5697-9C91-CCA6010EFD6A',
  bundleId: 'com.morphoinc.VideoStabilizerDemoAPO', version: '1.0', bundleVersion: '1', executableName: 'VideoStabilizerDemo' }
const appUrl = 'file:///private/var/containers/Bundle/Application/CDF90F09-7867-4AC6-9549-14BBECB80CFD/VideoStabilizerDemo.app/'
const demo = { executable: appUrl + target.executableName, processIdentifier: 900 }
const system = { executable: 'file:///sbin/launchd', processIdentifier: 1 }
const signal = () => new AbortController().signal

function fixture(lists: unknown[][] = [[demo, system], [system]]) {
  let observation = 0
  const runner: ProcessRunner = { run: vi.fn(async (_command, args) => {
    const kind = args[3]
    let result: unknown
    if (kind === 'details') result = { identifier: target.deviceIdentifier,
      hardwareProperties: { udid: target.udid, platform: 'iOS', deviceType: 'iPhone', reality: 'physical' },
      connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' },
      deviceProperties: { developerModeStatus: 'enabled', ddiServicesAvailable: true, bootState: 'booted' } }
    if (kind === 'apps') result = { deviceIdentifier: target.deviceIdentifier, matchingBundleIdentifier: target.bundleId,
      apps: [{ bundleIdentifier: target.bundleId, version: target.version, bundleVersion: target.bundleVersion, url: appUrl }] }
    if (kind === 'processes') result = { deviceIdentifier: target.deviceIdentifier, runningProcesses: lists[Math.min(observation++, lists.length - 1)] }
    if (kind === 'terminate') result = {} // Terminate result is not used as idle evidence.
    const file = args[args.indexOf('--json-output') + 1]
    await writeFile(file, JSON.stringify({ info: { jsonVersion: 3, outcome: 'success', commandType:
      kind === 'terminate' ? 'devicectl.device.process.terminate' : `devicectl.device.info.${kind}` }, result }))
    return { code: 0, stdout: 'human output is deliberately ignored', stderr: '' }
  }) }
  return { runner, control: new IosDemoProcessControl(target, runner, () => '2026-10-13T01:00:00.000Z') }
}

describe('controlled Demo process observation', () => {
  it('terminates only the exact installed executable and requires a fresh absence observation', async () => {
    const f = fixture()
    await expect(f.control.stopAndObserve(signal())).resolves.toMatchObject({ demoProcessAbsent: true, observedAt: '2026-10-13T01:00:00.000Z' })
    const calls = vi.mocked(f.runner.run).mock.calls
    const kills = calls.filter(([, args]) => args.includes('terminate'))
    expect(kills).toHaveLength(1)
    expect(kills[0][1]).toContain('900')
    expect(calls.filter(([, args]) => args.includes('processes'))).toHaveLength(2)
  })
})
