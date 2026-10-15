import { spawn } from 'node:child_process'

import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'

export type IosDeviceOperationFailure =
  | 'IOS_DEVICE_NOT_FOUND'
  | 'IOS_DEVELOPER_MODE_DISABLED'
  | 'IOS_PAIRING_REJECTED'
  | 'IOS_DEVICE_LOCKED'
  | 'IOS_SIGNATURE_INVALID'
  | 'IOS_LAUNCH_SECURITY_AMBIGUOUS'
  | 'IOS_LAUNCHD_FAILED'
  | 'IOS_INSTALL_SECURITY_AMBIGUOUS'
  | 'IOS_AFC_OBSERVATION_FAILED'
  | 'IOS_AFC_CLEANUP_FAILED'
  | 'IOS_AFC_PUSH_FAILED'
  | 'IOS_AFC_PULL_FAILED'
  | 'IOS_APP_NOT_INSTALLED'
  | 'IOS_LAUNCH_UNTRUSTED'
  | 'IOS_INSTALL_FAILED'
  | 'IOS_LAUNCH_FAILED'
  | 'IOS_SYSLOG_FAILED'
  | 'IOS_SCREENSHOT_FAILED'

export class IosDeviceOperationError extends Error {
  constructor(
    message: string,
    readonly code: IosDeviceOperationFailure,
    readonly result?: ProcessResult,
  ) {
    super(message)
    this.name = 'IosDeviceOperationError'
  }
}

function outputDetail(result?: ProcessResult) {
  if (!result) return ''
  return [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n')
}

function classifyTransport(detail: string): IosDeviceOperationFailure | undefined {
  const value = detail.toLowerCase()
  // A service name (DDI/lockdownd), "refused", or "password" alone does not
  // establish readiness. Only explicit negative device states are actionable.
  if (/developer\s*mode\s+(?:is\s+)?(?:disabled|not enabled)|developermodedisabled/.test(value)) {
    return 'IOS_DEVELOPER_MODE_DISABLED'
  }
  if (/device\s+(?:is\s+)?locked|devicelocked|passwordprotected|please unlock (?:the )?device/.test(value)) {
    return 'IOS_DEVICE_LOCKED'
  }
  if (/(?:device\s+(?:is\s+)?)?not paired|pairing (?:was )?(?:rejected|denied)|invalidhostid|userdeniedpairing|pairingdialogresponsepending/.test(value)) {
    return 'IOS_PAIRING_REJECTED'
  }
  if (/no devices|unable to find (?:the )?device|device.{0,20}not found|devicedidnotregister/.test(value)) {
    return 'IOS_DEVICE_NOT_FOUND'
  }
  return undefined
}

function operationError(
  fallbackCode: IosDeviceOperationFailure,
  operation: string,
  error: unknown,
): IosDeviceOperationError {
  if (error instanceof IosDeviceOperationError) return error
  if (error instanceof ProcessError) {
    const detail = outputDetail(error.result) || error.message
    const incomplete = error.result?.stdoutTruncated || error.result?.stderrTruncated
    const signatureInvalid = /invalid code signature|inadequate entitlements|code signature (?:is )?invalid/i.test(detail)
    const mixedSecurity = signatureInvalid && /profile has not been explicitly trusted by the user/i.test(detail)
    const installCode = fallbackCode === 'IOS_INSTALL_FAILED' && signatureInvalid
      ? mixedSecurity ? 'IOS_INSTALL_SECURITY_AMBIGUOUS' : 'IOS_SIGNATURE_INVALID' : fallbackCode
    return new IosDeviceOperationError(
      `${operation}失败：${detail}`,
      incomplete ? fallbackCode : classifyTransport(detail) ?? installCode,
      error.result,
    )
  }
  return new IosDeviceOperationError(
    `${operation}失败：${error instanceof Error ? error.message : String(error)}`,
    fallbackCode,
  )
}

export interface SyslogSample {
  text: string
  truncated: boolean
  bytes: number
}

export interface LaunchResult {
  bundleId: string
  pid?: number
  rawOutput: string
}

/**
 * Deep adapter for one iOS device over devicectl + libimobiledevice.
 * Command construction, timeouts and failure classification stay inside this
 * module, mirroring AdbDeviceClient's role for the Android side.
 */
export class IosDeviceClient {
  constructor(
    private readonly udid: string,
    private readonly runner: ProcessRunner,
    private readonly options: {
      syslogMaxBytes?: number
      killGraceMs?: number
      /** Test seam: replaces the spawned syslog command/args pair. */
      syslogCommand?: [command: string, args: string[]]
    } = {},
  ) {}

  async installApp(appPath: string, options: { signal?: AbortSignal } = {}): Promise<{ rawOutput: string }> {
    try {
      const result = await this.runner.run(
        'xcrun',
        ['devicectl', 'device', 'install', 'app', '--device', this.udid, appPath],
        { timeoutMs: 10 * 60_000, ...(options.signal ? { signal: options.signal } : {}) },
      )
      if (result.code !== 0 || result.stdoutTruncated || result.stderrTruncated) throw new ProcessError('xcrun 执行失败', 'xcrun', [], result)
      return { rawOutput: `${result.stdout}\n${result.stderr}`.trim() }
    } catch (error) {
      throw operationError('IOS_INSTALL_FAILED', 'iOS 应用安装', error)
    }
  }

  async launchApp(
    bundleId: string,
    options: { terminateExisting?: boolean; payloadUrl?: string; signal?: AbortSignal } = {},
  ): Promise<LaunchResult> {
    const args = ['devicectl', 'device', 'process', 'launch', '--device', this.udid]
    // Demo apps scan their input directory only once in viewDidLoad; a running
    // instance would ignore freshly pushed videos, so executions relaunch.
    if (options.terminateExisting) args.push('--terminate-existing')
    if (options.payloadUrl !== undefined) args.push('--payload-url', options.payloadUrl)
    args.push(bundleId)
    try {
      const result = await this.runner.run('xcrun', args, { timeoutMs: 60_000, ...(options.signal ? { signal: options.signal } : {}) })
      if (result.code !== 0 || result.stdoutTruncated || result.stderrTruncated) throw new ProcessError('xcrun 执行失败', 'xcrun', args, result)
      const output = `${result.stdout}\n${result.stderr}`.trim()
      // Success lines look like "Launching <bundleId> ... (pid: 1234)".
      const pid = /\(pid:\s*(\d+)\)/.exec(output)?.[1]
      return { bundleId, pid: pid ? Number(pid) : undefined, rawOutput: output }
    } catch (error) {
      const classified = operationError('IOS_LAUNCH_FAILED', 'iOS 应用启动', error)
      const detail = (classified.result ? outputDetail(classified.result) : classified.message).toLowerCase()
      // Transport readiness is independent of application security and wins
      // over secondary text in a multi-layer error chain.
      if (classified.code !== 'IOS_LAUNCH_FAILED' || !classified.result || classified.result.stdoutTruncated || classified.result.stderrTruncated) throw classified
      const trust = /(?:application|app|developer|profile|certificate) (?:is |has been )?untrusted|profile has not been explicitly trusted by the user/.test(detail)
      const signature = /invalid code signature|inadequate entitlements|code signature (?:is )?invalid/.test(detail)
      // Apple's common disjunctive message lists possible causes; it is not
      // evidence that the user has not trusted this particular developer.
      const ambiguous = signature && trust
      if (ambiguous || signature || trust || /launchd job spawn failed/.test(detail)) {
        const code: IosDeviceOperationFailure = ambiguous ? 'IOS_LAUNCH_SECURITY_AMBIGUOUS'
          : signature ? 'IOS_SIGNATURE_INVALID'
          : trust ? 'IOS_LAUNCH_UNTRUSTED' : 'IOS_LAUNCHD_FAILED'
        const guidance = ambiguous
          ? '签名、权限或开发者信任原因尚未确认，请核查签名与设备状态'
          : signature ? '签名或应用权限无效，请核查签名与描述文件'
          : trust ? '请在 设置→通用→VPN与设备管理 中由设备使用者确认开发者信任后重试'
          : 'launchd 启动失败，原因尚未确认，请检查设备与应用诊断信息'
        throw new IosDeviceOperationError(`应用启动失败：${guidance}；${detail}`, code, classified.result)
      }
      if (/app(?:lication)? (?:is )?not installed|no such app|could not find an app with bundle id/.test(detail)) {
        throw new IosDeviceOperationError(
          `设备上未安装 bundle id 为 ${bundleId} 的应用；${detail}`,
          'IOS_APP_NOT_INSTALLED',
          classified.result,
        )
      }
      throw classified
    }
  }

  async captureScreenshot(targetPath: string): Promise<void> {
    try {
      await this.runner.run(
        'idevicescreenshot',
        ['-u', this.udid, targetPath],
        { timeoutMs: 30_000 },
      )
    } catch (error) {
      throw operationError('IOS_SCREENSHOT_FAILED', 'iOS 截图', error)
    }
  }

  /**
   * Samples idevicesyslog for a fixed duration and returns the captured text.
   * Filtering by substring keeps parity with manual `grep` triage; the sample
   * is bounded by syslogMaxBytes to protect the host from chatty devices.
   */
  async sampleSyslog(
    durationMs: number,
    options: { filter?: string; signal?: AbortSignal } = {},
  ): Promise<SyslogSample> {
    const maxBytes = this.options.syslogMaxBytes ?? 4 * 1024 * 1024
    return await new Promise<SyslogSample>((resolve, reject) => {
      const [command, commandArgs] = this.options.syslogCommand ?? ['idevicesyslog', ['-u', this.udid]]
      let child
      try {
        child = spawn(command, commandArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        reject(new IosDeviceOperationError(
          `syslog 采集启动失败：${error instanceof Error ? error.message : String(error)}`,
          'IOS_SYSLOG_FAILED',
        ))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      let truncated = false
      let stderrText = ''
      let settled = false

      const finish = (sample?: SyslogSample, error?: IosDeviceOperationError) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
        if (error) reject(error)
        else resolve(sample!)
      }
      const onAbort = () => {
        child.kill('SIGTERM')
        finish({ text: Buffer.concat(chunks).toString('utf8'), truncated, bytes })
      }
      const timer = setTimeout(() => {
        const text = Buffer.concat(chunks).toString('utf8')
        const filtered = options.filter
          ? text.split('\n').filter((line) => line.includes(options.filter!)).join('\n')
          : text
        finish({ text: filtered, truncated, bytes })
      }, durationMs)

      child.stdout.on('data', (chunk: Buffer) => {
        if (bytes >= maxBytes) {
          truncated = true
          return
        }
        if (bytes + chunk.length > maxBytes) {
          const remaining = maxBytes - bytes
          chunks.push(chunk.subarray(0, remaining))
          bytes = maxBytes
          truncated = true
          return
        }
        chunks.push(chunk)
        bytes += chunk.length
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8')
        if (stderrText.length > 4096) stderrText = stderrText.slice(-4096)
      })
      child.once('error', (error) => {
        finish(undefined, new IosDeviceOperationError(
          `syslog 采集失败：${error instanceof Error ? error.message : String(error)}`,
          'IOS_SYSLOG_FAILED',
        ))
      })
      child.once('close', (code) => {
        if (!settled && code !== null && code !== 0 && bytes === 0) {
          finish(undefined, new IosDeviceOperationError(
            `syslog 采集失败：${stderrText.trim() || `退出码 ${code}`}`,
            classifyTransport(stderrText) ?? 'IOS_SYSLOG_FAILED',
          ))
        }
      })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) onAbort()
    })
  }
}
