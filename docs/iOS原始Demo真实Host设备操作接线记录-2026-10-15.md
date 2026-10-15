# iOS 原始 Demo：真实 Host 设备操作接线记录（2026-10-15）

## 本轮范围与真实结论

本轮完成 Host 的**设备观察、输入基线核验、单次启动**三项操作接线，并用隔离数据库、真实本地文件锁和模拟工具验证组合行为。新增代码不在服务启动时执行，也没有注册 HTTP 路由。

本轮没有连接或读取 iPhone，没有安装、启动、停止 Demo，没有上传/删除视频，没有应用 032 迁移，没有修改正式数据库，没有启用页面“开始测试”，也没有提交或推送代码。

仅执行本机 `xcrun devicectl device process launch --help` 核对命令选项；这不是启动命令。本轮没有拿到成功的真机启动 JSON，不能声称其字段结构已经在当前 Xcode 版本验收。

## 已实现

### 1. 独立严格启动器

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-devicectl-launch.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-devicectl-launch.test.ts`

行为：

- 仅调用一次 `xcrun devicectl device process launch`，使用明确的 UDID 和 Bundle ID。
- 不使用 `--console`、`--terminate-existing`、人类 stdout PID 或自动重试。
- 显式传入空环境变量字典，避免继承 `DEVICECTL_CHILD_*` 改变 Demo 的启动环境。
- JSON 回执写入管理员配置的私有 staging 目录；根目录必须为当前用户拥有、规范化且无符号链接路径、权限不向组/其他用户开放。
- 回执必须是普通文件、单链接、当前用户拥有、大小不超过 1 MiB；拒绝软链接、硬链接、目录、非法 UTF-8/JSON、读取中变化及路径替换。读取后保留 0600 回执与 SHA-256，不自动删除失败证据。
- 解析器只接受当前明确列出的 JSON 方言：版本、命令类型、成功状态、精确命令参数、CoreDevice ID、已观察的安装目录下的精确 executable、整数 PID 均必须匹配。
- 同实例、同 run 的并发/重放不会再次发起启动。数据库启动意图和物理锁仍由协调器/Store 负责；换一个启动器实例不构成重试或接管授权。
- 进程超时、非零返回、输出截断或取消后的启动结果为 unknown；缺失或无效 JSON 不尝试猜 PID。协调器按既有逻辑保持设备占用并进入恢复状态。

**关键限制：成功 JSON 方言的测试使用合成数据。** `result.process`、`info.arguments` 等具体字段必须在一次受控真机验收中检查；不匹配时必须拒绝，而不是放宽为任意嵌套 PID 搜索。当前单测通过不等于该解析器已兼容本机 Xcode 的真实成功回执。

### 2. 输入基线 TypeScript 客户端

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-demo-baseline-client.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-demo-baseline-client.test.ts`

将已有只读 Python 基线脚本接到 Host：

- Python/helper 使用可信配置的绝对路径，不能由页面选择任意命令。
- UDID、Bundle ID、importId、路径、字节数和 SHA-256 来自运行 claim，不采信浏览器“校验通过”标记。
- 只调用基线脚本，不上传、删除、覆盖、安装、启动或停止 App。
- 子进程结算后重新核验权限、取消状态和回执；目标、路径、摘要、唯一 MP4、输出不存在等条件必须完全匹配。
- `sdkSuccessProven` 只能是 false；回执不能附带额外成功结论。

### 3. 与现有 SQL/物理锁接线

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-raw-demo-device-operations.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/database/stores/ios-demo-sdk-run-store.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/database/ios-demo-sdk-run.test.ts`

`IosRawDemoDeviceOperations` 实现 `IosRawDemoHost` 的 `observe / verifyBaseline / launchOnce` 部分：

1. 必须已经持有同一 claim 的共享物理 fence。
2. Store 的只读 `assertHostOperation` 核对完整持久化 claim、允许状态及启动期限；不新增接纳、释放、恢复或写库捷径。
3. 观察复用 `IosDemoProcessControl.observe()`，不调用它的停止方法。
4. 基线核验清除旧进程观察；只有基线成功之后的新观察，才可用于启动。
5. 启动必须处于 `launch_requested`，且临近命令调用时再次检查权限、观察时效和 Demo 不在运行。
6. 已消费的观察不能用于第二次启动；基线不能由一次进程观察代替。

该类**不是完整 Host**：没有通过占位实现伪装日志采集就绪或真实输出回收，也没有接正式 API。组合测试中的采集与回收仍明确为 mock，不作为真机验收证据。

## 验证范围

- 定向 Vitest：7 个文件、256 项通过。
  - `ios-demo-sdk-run.test.ts`：47 项（本轮新增 7 项权限与组合接线测试）。
  - `ios-devicectl-launch.test.ts`：46 项。
  - `ios-demo-baseline-client.test.ts`：27 项。
  - `ios-demo-video-import.test.ts`：72 项。
  - `ios-demo-video-import-coordinator.test.ts`：46 项。
  - `ios-device-fence.test.ts`：17 项。
  - `ios-demo-process-control.test.ts`：1 项。
- Python 输入基线：27 项通过，没有调用真实 AFC。
- API TypeScript `--noEmit` 检查通过。
- `git diff --check` 通过。

不是全量测试、生产部署、页面验收或真机启动成功证明。

## 下一步

1. 接入真实日志采集生命周期：启动前就绪、当前运行/PID 归属、大小与超时限制、退出与关闭结算；不能把普通 syslog 字符串当成本次 SDK 通过证明。
2. 在同一运行与物理 fence 下接入已有 AFC 输出候选回收工具，保存私有证据；候选文件仍不等于 SDK 通过。
3. 补齐 032 显式部署工具与维护锁、备份、dry-run；正式 apply 必须遵循既定确认边界，不加入自动启动迁移。
4. 受控真机验收时重新核对当前手机、输入、安装身份与进程状态，暂停外部 Xcode/iMazing/手动操作；获取一次真实启动 JSON。方言不匹配时保留未知结果/恢复占用，不为获取样本再次盲目启动。
5. 日志/回收、设备退出策略、032 部署和单视频验收均落实后，再接页面入口；完成生命周期也不自动生成 SDK pass 报告。
