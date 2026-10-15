import type { PlatformDatabase } from '../database.js'
import type { DeviceRunWorker } from '../queue.js'

/**
 * Routes each DeviceRunJob to the platform executor at the queue seam.
 * Android jobs keep the endpoint-resolving pipeline; iOS jobs bypass ADB
 * endpoint resolution entirely (USB/usbmux identity is the serial itself).
 */
export class PlatformDispatchWorker implements DeviceRunWorker {
  constructor(
    private readonly database: PlatformDatabase,
    private readonly android: DeviceRunWorker,
    private readonly ios: DeviceRunWorker,
    /** Optional until the trusted Xcode adapter is configured in the composition root. */
    private readonly iosXcode?: DeviceRunWorker,
  ) {}

  async execute(job: Parameters<DeviceRunWorker['execute']>[0]) {
    const task = this.database.getTask(job.taskId)
    if (!task) return // Deleted/missing jobs must never default to Android.
    if (task.platform === 'ios') {
      if (task.executionMode === 'xcode_project') {
        if (this.iosXcode) return this.iosXcode.execute(job)
        this.database.failDeviceRun(job, 'IOS_XCODE_EXECUTOR_NOT_CONNECTED', '工程任务的可信 Xcode 运行器尚未配置；禁止进入 IPA 安装或视频清理流程。')
        return
      }
      if (task.executionMode !== 'ipa') {
        this.database.failDeviceRun(job, 'IOS_EXECUTION_MODE_UNSUPPORTED', '未知 iOS 执行模式，未操作设备。')
        return
      }
      return this.ios.execute(job)
    }
    if (task.platform !== 'android') {
      this.database.failDeviceRun(job, 'PLATFORM_EXECUTOR_NOT_CONNECTED', '当前平台没有运行器。')
      return
    }
    return this.android.execute(job)
  }

  cancelTask(taskId: string) {
    this.android.cancelTask(taskId)
    this.ios.cancelTask(taskId)
    this.iosXcode?.cancelTask(taskId)
  }
}
