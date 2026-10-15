import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import type { PlatformDatabase } from '../database.js'
import type { VideoRunExecution } from '../database/contracts.js'
import type { IosAppExecutionProtocol } from '../ios-app-protocols.js'
import { findIosExecutionProtocol } from '../ios-app-protocols.js'
import type { AppConfig } from '../config.js'
import type { MediaIntegrityChecker } from '../media-integrity.js'
import type { MediaIntegrityResult } from '../types.js'
import type { ProcessRunner } from '../process.js'
import type { DeviceRunWorker } from '../queue.js'
import type { DeviceRunJob } from '../database/contracts.js'
import { IosSyslogCollector } from './ios-syslog-collector.js'
import { IosAfcClient } from './ios-afc-client.js'
import { IosDeviceClient, IosDeviceOperationError } from './ios-device-client.js'

async function sha256File(filePath: string) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex')
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Storage flattens every uploaded video artifact to input.mp4, so remote
 * names must be rebuilt from sequence+originalName or pushes overwrite
 * each other (device-proven: app then sees count = 1).
 */
function remoteVideoName(video: VideoRunExecution) {
  const safeName = video.videoOriginalName.replace(/[\r\n/\\]/g, '_')
  return `${video.sequence}-${safeName}`
}

function expectedOutputName(protocol: IosAppExecutionProtocol, video: VideoRunExecution) {
  return `${protocol.outputPrefix}${remoteVideoName(video)}`
}

export interface IosRunWorkerOptions {
  afcPythonPath: string
  afcToolPath: string
  idevicesyslogPath: string
}

export const defaultIosRunWorkerOptions = (): IosRunWorkerOptions => ({
  afcPythonPath: path.resolve('scripts/.venv-ios/bin/python3'),
  afcToolPath: path.resolve('scripts/ios-afc.py'),
  idevicesyslogPath: '/opt/homebrew/bin/idevicesyslog',
})

/**
 * Task-level iOS executor mirroring the device-proven manual path:
 * overwrite-install IPA → clean sandbox → AFC push videos → relaunch with
 * --terminate-existing → observe output candidates → pull/validate → record.
 * Syslog marks remain diagnostic; stable size is not SDK completion proof.
 * Run/task status is aggregated from video_run_results by the store.
 */
export class IosRunWorker implements DeviceRunWorker {
  private readonly cancelledTasks = new Set<string>()
  private readonly activeValidationControllers = new Map<string, Set<AbortController>>()

  constructor(
    private readonly database: PlatformDatabase,
    private readonly mediaIntegrityChecker: MediaIntegrityChecker,
    private readonly appConfig: AppConfig,
    private readonly runner: ProcessRunner,
    private readonly options: IosRunWorkerOptions = defaultIosRunWorkerOptions(),
  ) {}

  cancelTask(taskId: string) {
    this.cancelledTasks.add(taskId)
    for (const controller of this.activeValidationControllers.get(taskId) ?? []) controller.abort()
  }

  private isCancelled(taskId: string) {
    return this.cancelledTasks.has(taskId) || this.database.isCancelled(taskId)
  }

  async execute(job: DeviceRunJob) {
    const execution = this.database.getDeviceRunExecution(job.taskId, job.runId)
    if (!execution || execution.taskStatus === 'cancelled' || execution.runStatus !== 'queued') return

    const protocol = findIosExecutionProtocol(execution.apkPackageName)
    if (!protocol) {
      this.database.failDeviceRun(
        job,
        'IOS_PROTOCOL_NOT_FOUND',
        `bundle id ${execution.apkPackageName ?? '未知'} 尚未配置 iOS 执行协议`,
      )
      return
    }

    const device = this.database.getDevice(job.deviceId)
    if (!device?.serial) {
      this.database.failDeviceRun(job, 'IOS_DEVICE_NOT_FOUND', 'iOS 设备不可用')
      return
    }

    try {
      await this.executeRun(job, execution, protocol, device.serial)
    } catch (error) {
      // An in-flight AFC observation can reject after cancellation. Its late
      // error must not replace the cancellation with a run failure.
      if (this.isCancelled(job.taskId)) return
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof IosDeviceOperationError ? error.code : 'IOS_RUN_FAILED'
      this.database.failDeviceRun(job, code, message)
    } finally {
      this.cancelledTasks.delete(job.taskId)
    }
  }

  private async executeRun(
    job: DeviceRunJob,
    execution: NonNullable<ReturnType<PlatformDatabase['getDeviceRunExecution']>>,
    protocol: IosAppExecutionProtocol,
    udid: string,
  ) {
    const { taskId, runId } = job
    const client = new IosDeviceClient(udid, this.runner)
    const afc = new IosAfcClient(this.runner, this.options, udid, protocol.bundleId)
    const videos = execution.videos
    const attemptIds = new Map<string, string>()
    // Diagnostics are not business-state writes. Report their own failure
    // without reclassifying an already verified video as failed.
    const log = (message: string, level?: 'error' | 'info' | 'warn') => {
      try { this.database.addLog(taskId, runId, message, level) }
      catch { console.warn(`[iOS diagnostics] ${taskId}/${runId}: run log write failed`) }
    }
    const videoLog = (video: VideoRunExecution, message: string, level?: 'error' | 'info' | 'warn') => {
      try { this.database.addVideoLog(taskId, runId, video.videoRunResultId, message, level) }
      catch { log(`视频 ${video.videoRunResultId} 日志写入失败（不改写业务结论）`, 'warn') }
    }

    const runDir = path.join(this.appConfig.tasksDir, taskId, 'device-runs', runId)
    await rm(runDir, { recursive: true, force: true })
    await mkdir(runDir, { recursive: true })

    // 1. Overwrite-install the IPA. Never uninstall: that would revoke the
    // developer trust and wipe the sandbox (device-proven 2026-09-22/23).
    log(`iOS 覆盖安装应用 ${protocol.bundleId}`)
    await client.installApp(execution.apkPath)

    // 2. Clean stale sandbox inputs/outputs from earlier runs.
    const staleInputs = (await afc.list(protocol.inputDirectory))
      .filter((name) => name.toLowerCase().endsWith('.mp4'))
      .map((name) => `${protocol.inputDirectory}/${name}`)
    if (staleInputs.length) await afc.removeAll(staleInputs)
    await afc.removeAll(
      (await afc.list(protocol.outputDirectory, { allowMissing: true }))
        .map((name) => `${protocol.outputDirectory}/${name}`),
    )

    // 3. Push every input video under its unique remote name, opening a
    // per-video attempt early so run/task progress aggregates live.
    for (const video of videos) {
      if (this.isCancelled(taskId)) return
      const attempt = this.database.createVideoAttempt(video.videoRunResultId, {
        evidenceDirectory: runDir,
      })
      attemptIds.set(video.videoRunResultId, attempt.id)
      this.database.setVideoExecutionState({
        videoRunResultId: video.videoRunResultId,
        attemptId: attempt.id,
        runStatus: 'running', phase: 'transferring_input', progress: 15,
      })
      await afc.push(
        video.videoPath,
        `${protocol.inputDirectory}/${remoteVideoName(video)}`,
      )
    }
    log(`已推送 ${videos.length} 个视频到 ${protocol.inputDirectory}`)

    // 4. Stream syslog while the app processes, counting per-video marks.
    const child = spawn(this.options.idevicesyslogPath, ['-u', udid], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const collector = new IosSyslogCollector(
      child,
      path.join(runDir, 'syslog-tag-ll.txt'),
      protocol.completionLogPattern,
      (message) => log(message, 'warn'),
    )

    try {
      if (this.isCancelled(taskId)) return
      // 5. Relaunch: the demo scans Documents only once in viewDidLoad.
      const launch = await client.launchApp(protocol.bundleId, { terminateExisting: true })
      log(`应用已启动${launch.pid ? `（pid ${launch.pid}）` : ''}，等待处理完成`)
      for (const video of videos) {
        const attemptId = attemptIds.get(video.videoRunResultId)
        if (!attemptId) continue
        this.database.setVideoExecutionState({
          videoRunResultId: video.videoRunResultId,
          attemptId,
          phase: 'processing', progress: 55,
        })
      }

      // 6. A nonempty output with two equal observations is only a candidate.
      // Validate candidates independently, so one missing video does not hold
      // back already verified media. This legacy protocol still lacks an
      // atomic SDK result/manifest: media success is not SDK business proof.
      const stallTimeoutMs = Math.min(protocol.perVideoTimeoutMs / 2, 5 * 60_000)
      const deadline = Date.now() + protocol.perVideoTimeoutMs * videos.length
      const settled = new Set<string>()
      const rejected = new Map<string, { size: number; integrity: MediaIntegrityResult }>()
      let lastProgressAt = Date.now()
      let lastSizes = new Map<string, number>()
      let stalledReason: string | undefined
      let timedOut = false
      const recordIntegrity = (video: VideoRunExecution, integrity: MediaIntegrityResult, attemptId: string) => {
        this.database.recordVideoMediaIntegrity(video.videoRunResultId, integrity, attemptId)
        this.database.upsertVideoCheck(runId, video.videoRunResultId, {
          key: 'media_integrity', name: '输出视频基础完整性',
          status: integrity.status, message: integrity.message,
        }, attemptId)
      }
      while (Date.now() < deadline && settled.size < videos.length) {
        if (this.isCancelled(taskId)) return
        const sizes = await afc.listWithSize(protocol.outputDirectory, { allowMissing: true })
        if (this.isCancelled(taskId)) return
        for (const video of videos) {
          const id = video.videoRunResultId
          if (settled.has(id)) continue
          const name = expectedOutputName(protocol, video)
          const size = sizes.get(name)
          // Only expected, unfinished outputs count as progress. Syslog and
          // unrelated files cannot either force a stall or prolong a run.
          if (size !== lastSizes.get(name)) {
            lastProgressAt = Date.now()
            rejected.delete(id)
          }
        }
        for (const video of videos) {
          if (this.isCancelled(taskId)) return
          if (Date.now() >= deadline) break
          const id = video.videoRunResultId
          const name = expectedOutputName(protocol, video)
          const size = sizes.get(name)
          if (settled.has(id) || size === undefined || size <= 0
            || lastSizes.get(name) !== size || rejected.get(id)?.size === size) continue
          const attemptId = attemptIds.get(id)!
          const localOutput = path.join(runDir, `output-${remoteVideoName(video)}`)
          this.database.setVideoExecutionState({
            videoRunResultId: id, attemptId, phase: 'collecting_output', progress: 90,
          })
          try {
            await afc.pull(`${protocol.outputDirectory}/${name}`, localOutput)
          } catch (error) {
            if (this.isCancelled(taskId)) return
            if (!(error instanceof IosDeviceOperationError)) throw error
            this.database.setVideoExecutionState({
              videoRunResultId: id, attemptId, runStatus: 'failed',
              phase: 'collecting_output', progress: 100, finished: true,
              executionStatus: 'failed', executionFailureCode: error.code,
            })
            videoLog(video, `产物回收失败：${error.message}`, 'error')
            settled.add(id)
            continue
          }
          if (this.isCancelled(taskId)) return
          // A file can grow while AFC copies it. Re-observe before decoding,
          // then again after decoding/hashing; never register a stale copy.
          const afterPull = await afc.listWithSize(protocol.outputDirectory, { allowMissing: true })
          if (this.isCancelled(taskId)) return
          if (afterPull.get(name) !== size) continue
          const sizeBytes = (await stat(localOutput)).size
          let integrity: MediaIntegrityResult
          if (sizeBytes !== size) {
            integrity = { status: 'failed', failureCode: 'IOS_OUTPUT_SIZE_MISMATCH',
              message: `输出拉取大小不一致（观察 ${size} 字节，本地 ${sizeBytes} 字节）` }
          } else {
            if (this.isCancelled(taskId)) return
            if (Date.now() >= deadline) break
            const controller = new AbortController()
            const controllers = this.activeValidationControllers.get(taskId) ?? new Set<AbortController>()
            controllers.add(controller)
            this.activeValidationControllers.set(taskId, controllers)
            const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()))
            try {
              integrity = await this.mediaIntegrityChecker.check(localOutput, controller.signal)
            } catch (error) {
              if (this.isCancelled(taskId)) return
              if (Date.now() >= deadline) break
              throw error
            } finally {
              clearTimeout(timer)
              controllers.delete(controller)
              if (!controllers.size) this.activeValidationControllers.delete(taskId)
            }
          }
          if (this.isCancelled(taskId)) return
          if (Date.now() >= deadline) break
          const sha256 = integrity.status === 'passed' ? await sha256File(localOutput) : undefined
          const afterValidation = await afc.listWithSize(protocol.outputDirectory, { allowMissing: true })
          if (this.isCancelled(taskId)) return
          if (Date.now() >= deadline) break
          if (afterValidation.get(name) !== size) continue
          if (integrity.status !== 'passed') {
            // Encoding may be paused. Do not fail the video yet, nor repeatedly
            // decode identical candidates. Growth/disappearance permits retry.
            rejected.set(id, { size, integrity })
            this.database.setVideoExecutionState({
              videoRunResultId: id, attemptId, phase: 'processing', progress: 55,
            })
            videoLog(video, `输出候选尚未通过校验，等待产物变化：${integrity.message}`, 'warn')
            continue
          }
          this.database.addVideoOutput({
            videoRunResultId: id, attemptId, storagePath: localOutput, sizeBytes, sha256: sha256!,
          })
          recordIntegrity(video, integrity, attemptId)
          this.database.setVideoExecutionState({
            videoRunResultId: id, attemptId, runStatus: 'passed', phase: 'completed',
            progress: 100, finished: true, executionStatus: 'passed', executionFailureCode: null,
          })
          settled.add(id)
          lastProgressAt = Date.now()
          videoLog(video, `输出 ${name} 已回收并通过媒体完整性校验（SDK 业务结果身份仍待协议适配）`)
        }
        lastSizes = sizes
        if (settled.size === videos.length || Date.now() >= deadline) break
        const stalledMs = Date.now() - lastProgressAt
        if (stalledMs >= stallTimeoutMs) {
          stalledReason = `处理停滞（${Math.round(stalledMs / 1000)} 秒无预期产物变化）`
          break
        }
        await sleep(Math.min(2_000, Math.max(0, deadline - Date.now())))
      }
      if (this.isCancelled(taskId)) return
      if (settled.size === videos.length) {
        log(`全部 ${videos.length} 个视频已分别终结（日志标记 ${collector.count()} 个，仅供参考）`)
        return
      }
      if (!stalledReason) {
        timedOut = true
        stalledReason = `处理超时（期望 ${videos.length} 个输出，已终结 ${settled.size} 个）`
      }
      log(`${stalledReason}；保留已验证结果，不拉取仍在增长或未经验证的文件`, 'warn')
      // 7. Finalize only unresolved videos. A rejected candidate is failed
      // here, not during a temporary encoder pause. Never salvage an unstable
      // file at the deadline and reinterpret it as a successful output.
      for (const video of videos) {
        if (this.isCancelled(taskId)) return
        const id = video.videoRunResultId
        if (settled.has(id)) continue
        const attemptId = attemptIds.get(id)!
        const candidate = rejected.get(id)
        const size = lastSizes.get(expectedOutputName(protocol, video))
        if (candidate) recordIntegrity(video, candidate.integrity, attemptId)
        this.database.setVideoExecutionState({
          videoRunResultId: id, attemptId, runStatus: 'failed',
          phase: candidate ? 'validating_output' : 'collecting_output',
          progress: 100, finished: true, executionStatus: 'failed',
          executionFailureCode: candidate?.integrity.failureCode
            ?? (size === undefined ? 'IOS_OUTPUT_MISSING' : size === 0 ? 'MEDIA_EMPTY_FILE'
              : timedOut ? 'IOS_PROCESSING_TIMEOUT' : 'IOS_PROCESSING_STALLED'),
        })
        videoLog(video, `${stalledReason}${candidate ? `；${candidate.integrity.message}` : '；未取得稳定且通过校验的输出'}`, 'error')
      }
    } finally {
      await collector.stop()
    }
  }
}
