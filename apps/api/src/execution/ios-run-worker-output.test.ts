import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { PlatformDatabase } from '../database.js'
import type { AppConfig } from '../config.js'
import type { MediaIntegrityChecker } from '../media-integrity.js'
import type { ProcessRunner } from '../process.js'
import type { MediaIntegrityResult } from '../types.js'
import { IosRunWorker } from './ios-run-worker.js'

// In-memory filesystem and diagnostics keep the real worker/AFC call path,
// while every asynchronous boundary is deterministic and cannot touch a phone.
const memory = vi.hoisted(() => ({ files: new Map<string, Buffer>() }))
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => undefined), rm: vi.fn(async () => undefined),
  readFile: vi.fn(async (name: string) => memory.files.get(name)!),
  stat: vi.fn(async (name: string) => ({ size: memory.files.get(name)?.length ?? 0 })),
}))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({})) }))
vi.mock('./ios-syslog-collector.js', () => ({ IosSyslogCollector: class {
  count() { return 0 }
  msSinceAppLog() { return Date.now() } // Deliberately silent diagnostic channel.
  async stop() {}
} }))
vi.mock('../ios-app-protocols.js', async (load) => {
  const actual = await load<typeof import('../ios-app-protocols.js')>()
  return { ...actual, findIosExecutionProtocol: (id: string) => {
    const protocol = actual.findIosExecutionProtocol(id)
    return protocol && { ...protocol, perVideoTimeoutMs: 20_000 }
  } }
})

const job = { taskId: 'task-1', runId: 'run-1', deviceId: 'device-1' }
const passed: MediaIntegrityResult = { status: 'passed', message: 'fixture verified' }
const damaged: MediaIntegrityResult = { status: 'failed', failureCode: 'MEDIA_PROBE_FAILED', message: 'encoding not finalized' }
beforeEach(() => { memory.files.clear(); vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

function fixture(options: {
  sizes: (elapsed: number) => number[]
  check?: (size: number, signal?: AbortSignal) => Promise<MediaIntegrityResult>
  onPull?: () => void
  videoCount?: number
  pullSize?: number
  pullFailureIndex?: number
  observationFailureAt?: number
  onObservation?: (count: number) => void
  unrelatedOutput?: boolean
}) {
  let launchedAt = 0
  let launched = false
  let observations = 0
  const videos = Array.from({ length: options.videoCount ?? 1 }, (_, i) => ({
    videoRunResultId: `video-${i + 1}`, sequence: i + 1, videoOriginalName: 'clip.mp4', videoPath: '/fixture/input.mp4',
  }))
  const elapsed = () => Date.now() - launchedAt
  const pulls: { size: number; at: number }[] = []
  const database = {
    getDeviceRunExecution: vi.fn(() => ({ ...job, taskStatus: 'queued', runStatus: 'queued',
      apkPath: '/fixture/app.ipa', apkPackageName: 'com.morphoinc.VideoStabilizerDemoAPO', videos })),
    getDevice: vi.fn(() => ({ serial: 'fixture-udid' })), isCancelled: vi.fn(() => false),
    failDeviceRun: vi.fn(), addLog: vi.fn(), addVideoLog: vi.fn(),
    createVideoAttempt: vi.fn((id: string) => ({ id: `attempt-${id}` })), setVideoExecutionState: vi.fn(),
    addVideoOutput: vi.fn(), recordVideoMediaIntegrity: vi.fn(), upsertVideoCheck: vi.fn(),
  }
  const run: ProcessRunner['run'] = async (command, args) => {
    if (command === 'xcrun' && args.includes('launch')) { launched = true; launchedAt = Date.now() }
    if (command === 'fixture-python' && args[1] === 'ls' && launched) {
      observations++
      options.onObservation?.(observations)
      if (observations === options.observationFailureAt) {
        return { code: 1, stderr: 'fixture observation transport failed', stdout: '' }
      }
      return { code: 0, stderr: '', stdout: options.sizes(elapsed()).flatMap((size, i) =>
        size < 0 ? [] : [`${size}\toutput_${i + 1}-clip.mp4\n`]).join('')
        + (options.unrelatedOutput ? `${elapsed() + 1}\tunrelated.mp4\n` : '') }
    }
    if (command === 'fixture-python' && args[1] === 'pull') {
      const index = Number(/output_(\d+)-/.exec(args[4])![1]) - 1
      if (index === options.pullFailureIndex) {
        return { code: 1, stderr: 'fixture copy failed', stdout: '' }
      }
      const size = options.sizes(elapsed())[index]
      pulls.push({ size, at: elapsed() })
      memory.files.set(args[5], Buffer.alloc(Math.max(0, options.pullSize ?? size)))
      options.onPull?.()
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const checker = { check: vi.fn(async (name: string, signal?: AbortSignal) =>
    options.check ? options.check(memory.files.get(name)!.length, signal) : passed) }
  const worker = new IosRunWorker(database as unknown as PlatformDatabase, checker as unknown as MediaIntegrityChecker,
    { tasksDir: '/fixture/tasks' } as AppConfig, { run },
    { afcPythonPath: 'fixture-python', afcToolPath: 'fixture-afc', idevicesyslogPath: 'fixture-syslog' })
  const terminal = () => database.setVideoExecutionState.mock.calls.map(([state]) => state).filter((state) => state.finished)
  return { worker, checker, database, pulls, terminal }
}

async function drive(worker: IosRunWorker) {
  let done = false
  const execution = worker.execute(job).finally(() => { done = true })
  for (let i = 0; i < 100 && !done; i++) {
    // Flush all promise-based filesystem/runner boundaries before moving time.
    await vi.advanceTimersByTimeAsync(0)
    if (!done && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync()
  }
  expect(done, 'worker must terminate under a bounded fake clock').toBe(true)
  await execution
}

function expectNoTimeout(f: ReturnType<typeof fixture>) {
  expect(f.database.addLog.mock.calls.some(([message]) => /卡死|超时/.test(message))).toBe(false)
  expect(f.database.failDeviceRun).not.toHaveBeenCalled()
}

describe('iOS output candidate validation (offline deterministic clock)', () => {
  it('小于 1 MB 的完整视频在正常轮询期回收，不等待卡死/超时兜底', async () => {
    const f = fixture({ sizes: () => [512] })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: 512, at: 2_000 }])
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'passed' })])
    expectNoTimeout(f)
  })

  it.each([48, 1_000_001])('暂停在 %i 字节的不完整候选不立即失败，增长后重新验证', async (initial) => {
    const final = initial + 512
    const f = fixture({ sizes: (t) => [t < 6_000 ? initial : final],
      check: async (size) => size === initial ? damaged : passed })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: initial, at: 2_000 }, { size: final, at: 8_000 }])
    expect(f.database.recordVideoMediaIntegrity).toHaveBeenCalledTimes(1)
    expect(f.database.recordVideoMediaIntegrity.mock.calls[0][1].status).toBe('passed')
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'passed' })])
    expectNoTimeout(f)
  })

  it('syslog 静默但文件持续增长超过 stall 窗口，不能提早回收', async () => {
    const f = fixture({ sizes: (t) => [512 + Math.min(t, 16_000)] })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: 16_512, at: 18_000 }])
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'passed' })])
    expectNoTimeout(f)
  })

  it.each(['pull', 'check'])('%s 期间远端大小变化，不能把旧候选写成最终输出', async (boundary) => {
    let changed = false
    const f = fixture({ sizes: () => [changed ? 1024 : 512],
      onPull: boundary === 'pull' ? () => { changed = true } : undefined,
      check: async () => { if (boundary === 'check') changed = true; return passed } })
    await drive(f.worker)
    expect(f.pulls.map(({ size }) => size)).toEqual([512, 1024])
    expect(f.database.addVideoOutput).toHaveBeenCalledTimes(1)
    expect(f.database.addVideoOutput.mock.calls[0][0].sizeBytes).toBe(1024)
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'passed' })])
  })

  it('持续损坏且大小不变的候选只解码一次，在等待到期后记录失败', async () => {
    const f = fixture({ sizes: () => [48], check: async () => damaged })
    await drive(f.worker)
    expect(f.checker.check).toHaveBeenCalledTimes(1)
    expect(f.pulls).toEqual([{ size: 48, at: 2_000 }])
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'failed', executionFailureCode: 'MEDIA_PROBE_FAILED' })])
    expect(Date.now()).toBeGreaterThanOrEqual(10_000)
  })

  it.each([-1, 0])('缺失/零字节输出 (%i) 不进入成功或媒体解码', async (size) => {
    const f = fixture({ sizes: () => [size] })
    await drive(f.worker)
    expect(f.pulls).toEqual([])
    expect(f.checker.check).not.toHaveBeenCalled()
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'failed' })])
  })

  it('一条视频成功另一条缺失，只终结未完成视频，不重复回收成功产物', async () => {
    const f = fixture({ sizes: () => [512, -1], videoCount: 2 })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: 512, at: 2_000 }])
    expect(f.terminal()).toEqual([
      expect.objectContaining({ videoRunResultId: 'video-1', runStatus: 'passed' }),
      expect.objectContaining({ videoRunResultId: 'video-2', runStatus: 'failed' }),
    ])
  })

  it.each(['pull', 'check'])('%s 期间取消，返回后不能再写输出、完整性或 passed', async (boundary) => {
    const f = fixture({ sizes: () => [512],
      onPull: boundary === 'pull' ? () => f.worker.cancelTask(job.taskId) : undefined,
      check: async () => { if (boundary === 'check') f.worker.cancelTask(job.taskId); return passed } })
    await drive(f.worker)
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([])
  })

  it('一直增长到 deadline 的文件不能通过超时 salvage 判为成功', async () => {
    const f = fixture({ sizes: (t) => [512 + t] })
    await drive(f.worker)
    expect(f.pulls).toEqual([])
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'failed' })])
    expect(Date.now()).toBe(20_000)
  })

  it('拉取后本地大小不匹配，不解码、不重复拉取同一候选、不写成功', async () => {
    const f = fixture({ sizes: () => [512], pullSize: 256 })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: 512, at: 2_000 }])
    expect(f.checker.check).not.toHaveBeenCalled()
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([expect.objectContaining({
      runStatus: 'failed', executionFailureCode: 'IOS_OUTPUT_SIZE_MISMATCH',
    })])
    expect(Date.now()).toBe(10_000)
  })

  it('失败候选消失后同大小重现，允许重新拉取并验证', async () => {
    let checks = 0
    const f = fixture({ sizes: (t) => [t >= 4_000 && t < 6_000 ? -1 : 512],
      check: async () => ++checks === 1 ? damaged : passed })
    await drive(f.worker)
    expect(f.pulls).toEqual([{ size: 512, at: 2_000 }, { size: 512, at: 8_000 }])
    expect(f.database.recordVideoMediaIntegrity).toHaveBeenCalledTimes(1)
    expect(f.terminal()).toEqual([expect.objectContaining({ runStatus: 'passed' })])
    expectNoTimeout(f)
  })

  it.each(['passed', 'throws'])('校验耗尽总 deadline 会收到 abort，返回 %s 也不写成功', async (outcome) => {
    let aborted = false
    const f = fixture({ sizes: () => [512], check: async (_size, signal) => {
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => {
        aborted = true
        resolve()
      }, { once: true }))
      if (outcome === 'throws') throw new Error('fixture validator aborted')
      return passed
    } })
    await drive(f.worker)
    expect(aborted).toBe(true)
    expect(Date.now()).toBe(20_000)
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([expect.objectContaining({
      runStatus: 'failed', executionFailureCode: 'IOS_PROCESSING_TIMEOUT',
    })])
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
  })

  it('取消会真正中止活跃校验的 signal，不等待 deadline，也不写结果', async () => {
    let aborted = false
    const f = fixture({ sizes: () => [512], check: async (_size, signal) => {
      setTimeout(() => f.worker.cancelTask(job.taskId), 500)
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => {
        aborted = true
        resolve()
      }, { once: true }))
      return passed
    } })
    await drive(f.worker)
    expect(aborted).toBe(true)
    expect(Date.now()).toBe(2_500)
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([])
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
  })

  it.each([3, 4])('拉取/校验后的第 %i 次目录观测失败，不降级成 missing 或成功', async (observationFailureAt) => {
    const f = fixture({ sizes: () => [512], observationFailureAt })
    await drive(f.worker)
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_AFC_OBSERVATION_FAILED', expect.any(String))
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([])
  })

  it('无关文件持续增长不刷新预期输出的 stall 窗口', async () => {
    const f = fixture({ sizes: () => [-1], unrelatedOutput: true })
    await drive(f.worker)
    expect(Date.now()).toBe(10_000)
    expect(f.pulls).toEqual([])
    expect(f.terminal()).toEqual([expect.objectContaining({
      runStatus: 'failed', executionFailureCode: 'IOS_OUTPUT_MISSING',
    })])
  })

  it('一条输出拉取失败保留 AFC 分类，不重复或覆盖另一条成功', async () => {
    const f = fixture({ sizes: () => [512, 512], videoCount: 2, pullFailureIndex: 1 })
    await drive(f.worker)
    expect(f.database.addVideoOutput).toHaveBeenCalledTimes(1)
    expect(f.terminal()).toEqual([
      expect.objectContaining({ videoRunResultId: 'video-1', runStatus: 'passed' }),
      expect.objectContaining({ videoRunResultId: 'video-2', runStatus: 'failed', executionFailureCode: 'IOS_AFC_PULL_FAILED' }),
    ])
    expectNoTimeout(f)
  })

  it('校验器意外异常不能产生输出或成功结果', async () => {
    const f = fixture({ sizes: () => [512], check: async () => { throw new Error('fixture decoder crashed') } })
    await drive(f.worker)
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_RUN_FAILED', 'fixture decoder crashed')
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([])
  })


  it.each([3, 4])('第 %i 次 AFC 观测期间取消且工具报错，不能把取消写成失败', async (observationFailureAt) => {
    const f = fixture({ sizes: () => [512], observationFailureAt,
      onObservation: (count) => { if (count === observationFailureAt) f.worker.cancelTask(job.taskId) } })
    await drive(f.worker)
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
    expect(f.database.addVideoOutput).not.toHaveBeenCalled()
    expect(f.database.recordVideoMediaIntegrity).not.toHaveBeenCalled()
    expect(f.terminal()).toEqual([])
  })

})
