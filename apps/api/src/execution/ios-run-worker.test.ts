import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PlatformDatabase } from '../database.js'
import type { AppConfig } from '../config.js'
import type { MediaIntegrityChecker } from '../media-integrity.js'
import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'
import { IosRunWorker } from './ios-run-worker.js'

vi.mock('node:child_process', () => ({ spawn: vi.fn(() => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill: vi.fn(() => { child.signalCode = 'SIGTERM'; child.emit('close', null, 'SIGTERM'); return true }),
  })
  return child
}) }))

const job = { taskId: 'task-1', runId: 'run-1', deviceId: 'device-1' }
const temporaryDirs: string[] = []
afterEach(async () => { vi.useRealTimers(); await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
async function drive(worker: IosRunWorker) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  let done = false
  const execution = worker.execute(job).finally(() => { done = true })
  for (let i = 0; i < 400 && !done; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(2_000)
  }
  expect(done).toBe(true)
  await execution
}
const ok = (stdout = ''): ProcessResult => ({ code: 0, stdout, stderr: '' })

async function fixture(run: ProcessRunner['run']) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ios-worker-boundary-'))
  temporaryDirs.push(dir)
  const database = {
    getDeviceRunExecution: vi.fn(() => ({
      ...job, taskStatus: 'queued', runStatus: 'queued', apkPath: '/fixture/app.ipa',
      apkPackageName: 'com.morphoinc.VideoStabilizerDemoAPO',
      videos: [{ videoRunResultId: 'video-1', sequence: 1, videoOriginalName: 'clip.mp4', videoPath: '/fixture/input.mp4' }],
    })),
    getDevice: vi.fn(() => ({ serial: 'fixture-udid' })), isCancelled: vi.fn(() => false),
    failDeviceRun: vi.fn(), addLog: vi.fn(), addVideoLog: vi.fn(),
    createVideoAttempt: vi.fn(() => ({ id: 'attempt-1' })), setVideoExecutionState: vi.fn(),
    addVideoOutput: vi.fn(), recordVideoMediaIntegrity: vi.fn(), upsertVideoCheck: vi.fn(),
  }
  const checker = { check: vi.fn(async () => ({ status: 'passed', message: 'verified' })) }
  const worker = new IosRunWorker(database as unknown as PlatformDatabase, checker as unknown as MediaIntegrityChecker,
    { tasksDir: dir } as AppConfig, { run }, { afcPythonPath: 'fixture-python', afcToolPath: 'fixture-afc', idevicesyslogPath: 'fixture-syslog' })
  return { worker, database, checker }
}

function afcFailure(command: string, args: string[], code = 4, stderr = 'AFC connection lost') {
  return new ProcessError('fixture command failed', command, args, { code, stdout: '', stderr })
}

describe('IosRunWorker AFC / logging boundaries (no devices or database)', () => {
  it('沙盒读取失败不能视为空目录继续推送', async () => {
    const calls: string[][] = []
    const f = await fixture(async (command, args) => {
      calls.push(args)
      if (command === 'fixture-python' && args[1] === 'ls') throw afcFailure(command, args)
      return ok()
    })
    await drive(f.worker)
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_AFC_OBSERVATION_FAILED', expect.stringContaining('AFC'))
    expect(calls.some((args) => args[1] === 'push')).toBe(false)
  })

  it('清理失败必须停止，不能继续测试旧沙盒', async () => {
    const calls: string[][] = []
    const f = await fixture(async (command, args) => {
      calls.push(args)
      if (command === 'fixture-python' && args[1] === 'ls') return ok('24\told.mp4\n')
      if (command === 'fixture-python' && args[1] === 'rm') throw afcFailure(command, args, 4, 'permission denied')
      return ok()
    })
    await drive(f.worker)
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_AFC_CLEANUP_FAILED', expect.stringContaining('permission denied'))
    expect(calls.some((args) => args[1] === 'push')).toBe(false)
  })

  it('处理阶段观察失败不能伪装为卡死或输出缺失', async () => {
    let observations = 0
    const f = await fixture(async (command, args) => {
      if (command === 'fixture-python' && args[1] === 'ls' && ++observations > 2) throw afcFailure(command, args)
      return ok()
    })
    await drive(f.worker)
    expect(f.database.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_AFC_OBSERVATION_FAILED', expect.any(String))
    expect(f.database.setVideoExecutionState.mock.calls.some(([state]) => state.executionFailureCode === 'IOS_OUTPUT_MISSING')).toBe(false)
  })

  it('业务已成功时日志写入失败不能改写视频结论', async () => {
    let observations = 0
    const f = await fixture(async (command, args) => {
      if (command === 'fixture-python' && args[1] === 'ls') {
        return ok(++observations > 2 ? '1000001\toutput_1-clip.mp4\n' : '')
      }
      if (command === 'fixture-python' && args[1] === 'pull') await writeFile(args[5], Buffer.alloc(1_000_001))
      return ok()
    })
    f.database.addVideoLog.mockImplementation(() => { throw new Error('log unavailable') })
    await drive(f.worker)
    expect(f.checker.check).toHaveBeenCalled()
    expect(f.database.failDeviceRun).not.toHaveBeenCalled()
    const terminal = f.database.setVideoExecutionState.mock.calls.map(([state]) => state).filter((state) => state.finished)
    expect(terminal).toEqual([expect.objectContaining({ runStatus: 'passed', executionStatus: 'passed' })])
  })
})
