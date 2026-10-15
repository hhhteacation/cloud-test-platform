import { describe, expect, it, vi } from 'vitest'

import type { PlatformDatabase } from '../database.js'
import type { DeviceRunJob } from '../database/contracts.js'
import type { DeviceRunWorker } from '../queue.js'
import { PlatformDispatchWorker } from './platform-dispatch-worker.js'

const job: DeviceRunJob = { taskId: 'task-1', runId: 'run-1', deviceId: 'device-1' }

type TaskRoute = { platform: 'android' | 'ios' | 'other'; executionMode?: 'ipa' | 'xcode_project' | 'unknown' }

function fixture(task: TaskRoute | undefined) {
  const failDeviceRun = vi.fn()
  const database = { getTask: vi.fn(() => task), failDeviceRun } as unknown as PlatformDatabase
  const android: DeviceRunWorker = { execute: vi.fn(async () => undefined), cancelTask: vi.fn() }
  const ios: DeviceRunWorker = { execute: vi.fn(async () => undefined), cancelTask: vi.fn() }
  const iosXcode: DeviceRunWorker = { execute: vi.fn(async () => undefined), cancelTask: vi.fn() }
  return { database, failDeviceRun, android, ios, iosXcode, worker: new PlatformDispatchWorker(database, android, ios, iosXcode) }
}

describe('PlatformDispatchWorker', () => {
  it('将 Android 任务继续路由到 Android 运行器', async () => {
    const f = fixture({ platform: 'android' })
    await f.worker.execute(job)
    expect(f.android.execute).toHaveBeenCalledWith(job)
    expect(f.ios.execute).not.toHaveBeenCalled()
    expect(f.iosXcode.execute).not.toHaveBeenCalled()
    expect(f.failDeviceRun).not.toHaveBeenCalled()
  })

  it('将 iOS IPA 任务仅路由到兼容的旧 iOS 运行器', async () => {
    const f = fixture({ platform: 'ios', executionMode: 'ipa' })
    await f.worker.execute(job)
    expect(f.ios.execute).toHaveBeenCalledWith(job)
    expect(f.iosXcode.execute).not.toHaveBeenCalled()
    expect(f.android.execute).not.toHaveBeenCalled()
  })

  it('将 iOS 工程任务仅路由到专用 Xcode 运行器', async () => {
    const f = fixture({ platform: 'ios', executionMode: 'xcode_project' })
    await f.worker.execute(job)
    expect(f.iosXcode.execute).toHaveBeenCalledWith(job)
    expect(f.ios.execute).not.toHaveBeenCalled()
    expect(f.android.execute).not.toHaveBeenCalled()
  })

  it('未配置专用 Xcode 运行器时拒绝工程任务且不降级到 IPA 或 Android', async () => {
    const f = fixture({ platform: 'ios', executionMode: 'xcode_project' })
    const worker = new PlatformDispatchWorker(f.database, f.android, f.ios)
    await worker.execute(job)
    expect(f.failDeviceRun).toHaveBeenCalledWith(
      job,
      'IOS_XCODE_EXECUTOR_NOT_CONNECTED',
      expect.stringContaining('禁止进入 IPA 安装'),
    )
    expect(f.android.execute).not.toHaveBeenCalled()
    expect(f.ios.execute).not.toHaveBeenCalled()
  })

  it('缺失任务不默认进入 Android，也不记录虚假的设备失败', async () => {
    const f = fixture(undefined)
    await f.worker.execute(job)
    expect(f.android.execute).not.toHaveBeenCalled()
    expect(f.ios.execute).not.toHaveBeenCalled()
    expect(f.iosXcode.execute).not.toHaveBeenCalled()
    expect(f.failDeviceRun).not.toHaveBeenCalled()
  })

  it('未知平台和未知 iOS 模式均失败关闭', async () => {
    const unknownPlatform = fixture({ platform: 'other' })
    await unknownPlatform.worker.execute(job)
    expect(unknownPlatform.failDeviceRun).toHaveBeenCalledWith(job, 'PLATFORM_EXECUTOR_NOT_CONNECTED', expect.any(String))

    const unknownMode = fixture({ platform: 'ios', executionMode: 'unknown' })
    await unknownMode.worker.execute(job)
    expect(unknownMode.failDeviceRun).toHaveBeenCalledWith(job, 'IOS_EXECUTION_MODE_UNSUPPORTED', expect.any(String))
    expect(unknownMode.ios.execute).not.toHaveBeenCalled()
    expect(unknownMode.iosXcode.execute).not.toHaveBeenCalled()
  })

  it('取消任务会通知 Android、IPA iOS 和 Xcode 三个运行器', () => {
    const f = fixture({ platform: 'ios', executionMode: 'xcode_project' })
    f.worker.cancelTask('task-2')
    expect(f.android.cancelTask).toHaveBeenCalledWith('task-2')
    expect(f.ios.cancelTask).toHaveBeenCalledWith('task-2')
    expect(f.iosXcode.cancelTask).toHaveBeenCalledWith('task-2')
  })
})
