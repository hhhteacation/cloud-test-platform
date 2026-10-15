import { describe, expect, it, vi } from 'vitest'

import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'
import { IosDeviceClient, IosDeviceOperationError } from './ios-device-client.js'

const ok = (stdout: string): ProcessResult => ({ code: 0, stdout, stderr: '' })

const fail = (stderr: string): ProcessResult => ({ code: 1, stdout: '', stderr })

function clientWith(run: ProcessRunner['run'], options?: ConstructorParameters<typeof IosDeviceClient>[2]) {
  return new IosDeviceClient('00008150-000404A80E62401C', { run }, options)
}

describe('IosDeviceClient', () => {
  it('passes a .app install cancellation signal to the process runner', async () => {
    const run = vi.fn(async () => ok('Installed app'))
    const signal = new AbortController().signal
    await clientWith(run).installApp('/accepted/Demo.app', { signal })
    expect(run).toHaveBeenCalledWith('xcrun', [
      'devicectl', 'device', 'install', 'app', '--device', '00008150-000404A80E62401C', '/accepted/Demo.app',
    ], { timeoutMs: 10 * 60_000, signal })
  })

  it.each([
    { code: 1, stdout: '', stderr: 'installation failed' },
    { code: 0, stdout: 'Installed app', stderr: '', stdoutTruncated: true },
    { code: 0, stdout: 'Installed app', stderr: '', stderrTruncated: true },
  ])('rejects incomplete or unsuccessful installation evidence: %j', async result => {
    await expect(clientWith(async () => result).installApp('/accepted/Demo.app')).rejects.toMatchObject({ code: 'IOS_INSTALL_FAILED' })
  })

  it('installApp 走 devicectl 并透传安装输出', async () => {
    const calls: string[][] = []
    const client = clientWith(async (_command, args) => {
      calls.push(args)
      return ok('Installing app: com.example.app\nInstalled app')
    })
    await expect(client.installApp('/tmp/app.ipa')).resolves.toEqual({
      rawOutput: expect.stringContaining('Installed app'),
    })
    expect(calls[0]).toEqual([
      'devicectl', 'device', 'install', 'app',
      '--device', '00008150-000404A80E62401C', '/tmp/app.ipa',
    ])
  })

  it('launchApp 解析 pid 并返回原始输出', async () => {
    const client = clientWith(async () => ok('Launching com.example.app (pid: 4321)'))
    await expect(client.launchApp('com.example.app')).resolves.toEqual({
      bundleId: 'com.example.app',
      pid: 4321,
      rawOutput: 'Launching com.example.app (pid: 4321)',
    })
  })

  it('launch 未信任证书归类 IOS_LAUNCH_UNTRUSTED 并提示信任流程', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail('ERROR: The application is untrusted'))
    })
    const error = await client.launchApp('com.example.app').catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(IosDeviceOperationError)
    expect((error as IosDeviceOperationError).code).toBe('IOS_LAUNCH_UNTRUSTED')
    expect((error as IosDeviceOperationError).message).toContain('VPN与设备管理')
  })

  it('launchd error 85 本身不证明开发者未受信任', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail([
        'ERROR: The application failed to launch.',
        'The request was denied by service delegate (SBMainWorkspace)',
        'Launchd job spawn failed (NSPOSIXErrorDomain error 85)',
      ].join('\n')))
    })
    const error = await client.launchApp('com.APSQA.MetisTest').catch((cause: unknown) => cause)
    expect((error as IosDeviceOperationError).code).toBe('IOS_LAUNCHD_FAILED')
  })

  it('签名、权限或信任的多原因消息保持不确定状态', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail([
        'ERROR: The application failed to launch.',
        'The request was denied by service delegate (SBMainWorkspace) for reason: Security',
        '("Unable to launch com.morphoinc.VideoStabilizerDemoAPO because it has an invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user").',
      ].join('\n')))
    })
    const error = await client.launchApp('com.morphoinc.VideoStabilizerDemoAPO').catch((cause: unknown) => cause)
    expect((error as IosDeviceOperationError).code).toBe('IOS_LAUNCH_SECURITY_AMBIGUOUS')
  })

  it('launch 未安装应用归类 IOS_APP_NOT_INSTALLED', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail('ERROR: Could not find an app with bundle id'))
    })
    const error = await client.launchApp('com.missing.app').catch((cause: unknown) => cause)
    expect((error as IosDeviceOperationError).code).toBe('IOS_APP_NOT_INSTALLED')
  })

  it('设备级传输失败优先归类（开发者模式未开启）', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('安装失败', 'xcrun', args, fail('ERROR: Developer Mode is disabled'))
    })
    const error = await client.installApp('/tmp/app.ipa').catch((cause: unknown) => cause)
    expect((error as IosDeviceOperationError).code).toBe('IOS_DEVELOPER_MODE_DISABLED')
  })

  it('sampleSyslog 采样固定时长并按关键字过滤', async () => {
    const client = clientWith(async () => ok(''), {
      syslogCommand: ['bash', ['-c', 'echo "noise line"; echo "hello com.example.app"; sleep 5']],
    })
    const sample = await client.sampleSyslog(400, { filter: 'com.example.app' })
    expect(sample.text).toContain('hello com.example.app')
    expect(sample.text).not.toContain('noise line')
    expect(sample.truncated).toBe(false)
  }, 10_000)

  it('sampleSyslog 超过字节上限时标记截断', async () => {
    const client = clientWith(async () => ok(''), {
      syslogMaxBytes: 16,
      syslogCommand: ['bash', ['-c', 'for i in 1 2 3 4 5 6 7 8 9 10; do echo "chunk-$i-0123456789"; done; sleep 5']],
    })
    const sample = await client.sampleSyslog(400)
    expect(sample.truncated).toBe(true)
    expect(sample.bytes).toBe(16)
  }, 10_000)
})

// Conservative classification: a generic tool/security error is not proof of
// an unmet device authorization requirement.
describe('iOS failure boundaries', () => {
  it.each([
    ['Launchd job spawn failed (NSPOSIXErrorDomain error 85)', 'IOS_LAUNCHD_FAILED'],
    ['Unable to launch because it has an invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user', 'IOS_LAUNCH_SECURITY_AMBIGUOUS'],
    ['The application has an invalid code signature', 'IOS_SIGNATURE_INVALID'],
    ['The application has inadequate entitlements', 'IOS_SIGNATURE_INVALID'],
    ['The profile has not been explicitly trusted by the user', 'IOS_LAUNCH_UNTRUSTED'],
    ['The device is locked. Please unlock the device', 'IOS_DEVICE_LOCKED'],
    ['Device is not paired with this host', 'IOS_PAIRING_REJECTED'],
    ['Developer Mode is disabled', 'IOS_DEVELOPER_MODE_DISABLED'],
    ['Developer Mode is enabled; DDI services failed', 'IOS_LAUNCH_FAILED'],
    ['Connection refused by lockdownd', 'IOS_LAUNCH_FAILED'],
    ['Could not find service; password authentication failed', 'IOS_LAUNCH_FAILED'],
    ['No devices found', 'IOS_DEVICE_NOT_FOUND'],
    ['The application could not be verified', 'IOS_LAUNCH_FAILED'],
    ['Unknown launch failure', 'IOS_LAUNCH_FAILED'],
  ])('%s → %s', async (detail, code) => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail(detail))
    })
    const error = await client.launchApp('com.example.app').catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code, result: { stderr: detail } })
    if (code !== 'IOS_LAUNCH_UNTRUSTED') expect((error as Error).message).not.toContain('VPN与设备管理')
  })

  it('transport failure is not overridden by secondary security text', async () => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, fail('Device is locked; the application is untrusted'))
    })
    await expect(client.launchApp('com.example.app')).rejects.toMatchObject({ code: 'IOS_DEVICE_LOCKED' })
  })
})


describe('incomplete diagnostic evidence', () => {
  it.each(['stdoutTruncated', 'stderrTruncated'] as const)('截断 %s 不足以判定配对、锁定或信任状态', async (flag) => {
    const client = clientWith(async (_command, args) => {
      throw new ProcessError('启动失败', 'xcrun', args, {
        ...fail('Developer Mode is disabled; device is locked; application is untrusted'), [flag]: true,
      })
    })
    await expect(client.launchApp('com.example.app')).rejects.toMatchObject({ code: 'IOS_LAUNCH_FAILED' })
    await expect(client.installApp('/fixture/app.ipa')).rejects.toMatchObject({ code: 'IOS_INSTALL_FAILED' })
  })
})


describe('iOS installation security boundaries', () => {
  it.each([
    ['The application has an invalid code signature', 'IOS_SIGNATURE_INVALID'],
    ['The application has inadequate entitlements', 'IOS_SIGNATURE_INVALID'],
    ['invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user', 'IOS_INSTALL_SECURITY_AMBIGUOUS'],
    ['The device is locked; invalid code signature', 'IOS_DEVICE_LOCKED'],
    ['The application could not be verified', 'IOS_INSTALL_FAILED'],
  ])('%s → %s', async (detail, code) => {
    const client = clientWith(async (_command, args) => { throw new ProcessError('安装失败', 'xcrun', args, fail(detail)) })
    await expect(client.installApp('/fixture/app.ipa')).rejects.toMatchObject({ code, result: { stderr: detail } })
  })
})


it('非进程证据的普通异常不能凭字符串推断开发者信任', async () => {
  const client = clientWith(async () => { throw new Error('cached message: application is untrusted') })
  await expect(client.launchApp('com.example.app')).rejects.toMatchObject({ code: 'IOS_LAUNCH_FAILED' })
})

describe('controlled Demo payload launch', () => {
  it('forwards manifest URL and signal without terminating another instance', async () => {
    const run = vi.fn(async () => ok('Launched'))
    const client = clientWith(run); const signal = new AbortController().signal
    const payloadUrl = 'morpho-stabilizer://run?manifest=compat-platform%2Fattempts%2Fattempt-1%2Ftest-manifest.json&sha256=' + 'a'.repeat(64)
    await client.launchApp('com.morphoinc.VideoStabilizerDemoAPO', { payloadUrl, signal })
    expect(run).toHaveBeenCalledWith('xcrun', ['devicectl', 'device', 'process', 'launch', '--device', '00008150-000404A80E62401C', '--payload-url', payloadUrl, 'com.morphoinc.VideoStabilizerDemoAPO'], { timeoutMs: 60_000, signal })
  })
  it('does not interpret truncated or nonzero returned output as a successful launch', async () => {
    for (const result of [{ ...ok('Launched'), code: 4 }, { ...ok('Launched'), stdoutTruncated: true }]) {
      await expect(clientWith(async () => result).launchApp('com.example.app', { payloadUrl: 'morpho-stabilizer://run' })).rejects.toMatchObject({ code: 'IOS_LAUNCH_FAILED' })
    }
  })
})
