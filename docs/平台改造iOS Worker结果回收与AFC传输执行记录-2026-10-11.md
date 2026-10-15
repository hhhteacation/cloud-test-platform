# 平台改造 iOS Worker 结果回收与 AFC 传输执行记录

日期：2026-10-11  
分支：`feat/compat-platform-v1`  
仓库：`/Users/hanzhen/Documents/cloud-test-platform`

## 1. 范围与当前定位

承接手机端 controlled Demo 协议实现，补齐 **Worker 自动远程回收 → 平台结果验收**，并新增 **实际 AFC/devicectl 命令映射**。这不是再次只改页面或设计文档。

本轮实现尚未在 server/dispatcher 中注册；可信设备 gate 尚未实现，不能开启生产运行。测试中的 CLI、设备 authority、SDK/media checks 均为替身，不能称作手机端/真实 SDK 验收。

没有修改原始 Demo，没有修改正式数据库，没有运行设备探测/连接/安装/启动命令，没有执行 Xcode 工程构建，没有提交或推送代码。仅调用本机 `xcrun devicectl device process launch --help` 核对本机参数，不访问设备。Web/API 构建与 Xcode 构建是不同操作。

## 2. Worker 自动回收

文件：

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-protocol-worker.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-protocol-collection.test.ts`

### collectFromDevice

将 adapter 的 `collectOutputs`、host `IosResultFiles.read`、ledger `accept` 合并为一个被跟踪的真实 operation。远程导入和后续媒体校验都属于该 operation。

- 同 attempt 不允许重入。
- 独立的 operation timeout 只约束调用方等待，不删除尚未真正结束的 operation。
- caller abort/任务取消不能当成 settlement 或设备空闲证明。
- cancel/cleanup 等待真实 settlement；超时继续保留 reservation，不提前执行 stop。

### pollAttempt

按 manifest 顺序处理视频，跳过持久化已接受结果，轮询期间续租。

- 所有结果正式接受才返回 finished。
- 预算到期、caller abort、续租失败具有独立外层返回边界，即使 remote read 忽略 abort 也及时返回。
- 整个 polling 只注册一次外层 race，避免每轮向未完成的 budget promise 累积处理器。
- 下层 import 未 settlement 时保留 COLLECTION_BUSY，不允许重入/释放设备。
- 失败、预算到期不自动取消任务，不自动释放设备，不将 pending 转成成功。
- 已过期 lease 不复活，run deadline 到期不继续接收结果。

## 3. AFC 与启动命令映射

新增：

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-afc-demo-transport.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-afc-demo-transport.test.ts`

扩展：

- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-afc-client.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/apps/api/src/execution/ios-device-client.ts`
- `/Users/hanzhen/Documents/cloud-test-platform/scripts/ios-afc.py`
- 对应 AFC client/device client/helper 测试及 `/Users/hanzhen/Documents/cloud-test-platform/scripts/tests/test_ios_afc.py`

### 动作

| transport | 实现动作 |
|---|---|
| prepareAttempt | helper `prepare-attempt`，确认共享父目录，新建 attempt，不复用既有 attempt |
| write | 私有 host 暂存，helper `push-exclusive`，确认目标不存在且限制输入大小 |
| launch | devicectl `--payload-url`，传入 Documents 相对 manifest 路径及 hash；不主动 terminate-existing |
| read | helper `pull-bounded`，按远程元数据上限读 regular file，校验读前后状态，host 再校验 regular/no-follow/单链接/限量 |
| stop | 强制调用可信 gate 的独立停止/空闲观测，不将 launch 文本或 Demo marker 当证明 |
| cleanupAttempt | 精确作用于该 attempt；需要相同 scope 的可信 stop 成功记录，gate 再授权 cleanup |

启动 URL 示例：

```text
morpho-stabilizer://run?manifest=compat-platform%2Fattempts%2F<attemptId>%2Ftest-manifest.json&sha256=<sha256>
```

SceneDelegate 以 Documents 为根，所以 payload 不带 `Documents/`。URL/hash 是一致性机制，不是调用者身份认证。

### AFC 安全语义

- controlled action 验证 scope/path、读写方向和 byte limit 后才连接设备。
- 拒绝链接父目录、符号链接文件、多硬链接文件及未知清理成员。
- 清理前先预检整棵有界 attempt 树，再逐个非递归删除，保留 sibling attempt。
- pull 对 parent 完整 listing 确认 target absence；通用 AFC READ_ERROR 不能当作 missing。
- 已存在的本地 pull 目标不覆盖；上传的本地快照也拒绝链接/非 regular。
- 所有新 CLI action 透传 AbortSignal，helper service.close 失败使整个动作失败。
- host 暂存仅在真实 operation 结束后清理。

**仍然存在的 AFC 协议限制：** AFC 不提供等价 `open(O_NOFOLLOW|O_EXCL)` 的原子能力，stat/list 检查不是对并发命名空间写入的原子防护，MAKE_DIR 本身也不能证明原子 exclusive create。因此不能仅凭本轮 helper 声称安全 fencing 已闭环。

本轮强制注入 `IosDemoDeviceGate`：必须跨进程排他、每步核对 lease/fencing、排除其他 host writer；controlled App 不得改写输入；cleanup 前 App 必须已由独立设备层停止。尚未有这种可信 gate，所以不在正式运行器启用。

## 4. 验证与修复过程

1. 继承的预算测试在 remote read 忽略 abort 时不能及时返回；修复外层返回边界，并增加 caller abort、续租失败同类测试。
2. 初次增加 stop promise 后，初始续租失败可能产生 unhandled rejection；增加同步 rejection 处理，并保留上层错误语义。
3. 初次完整 iOS 回归暴露正常结果 import 使用 fixture 100ms/500ms 时间预算不稳定。正常文件导入场景改为 5s 测试预算；专门验证超时/忽略 abort 的短预算测试仍保留，不改生产 policy。
4. helper 保留原有 10 项测试，新增 controlled action 21 项，无设备依赖初始化。
5. 新增 Worker → 实际 client 命令构造 → host 文件暂存 → 原始结果验收 → 可信 stop → 精确 cleanup 的集成测试。CLI 不执行、authority/media/SDK 为替身。

验证结果：

- iOS execution 回归：13 文件，383/383。
- Python helper：31/31（Vitest 中由 1 项测试调用，因此不重复加入全量 Vitest 数量）。
- 全量回归：81 文件，1074/1074。
- Web/API build：通过。
- 最后将预算 race 调整为整个 poll 只注册一次后，Worker/collection 定向回归 25/25，并重新运行全量验证（见 final-full-regression.log）。

全量测试含既有 jsdom `getComputedStyle(..., pseudoElt)`/Ant Design deprecation 告警；Web 构建含大 bundle 告警。没有将这些告警称为无告警通过。

证据目录：

`/Users/hanzhen/Documents/cloud-test-data/implementation-backups/compat-ios-transport-2026-10-11-201516/evidence/`

含 collection/worker、AFC/launch 初始红测试、transport、iOS 两轮回归、Python helper、全量、最终全量及 build 日志；另保存本机 devicectl launch help。

## 5. 下一执行门槛（未完成，不得跳过）

### A. 可信 device gate 与隔离持久化接线

1. 定义并实现 registry deviceId → UDID 的可信绑定，验证 AFC/device client 同设备。
2. 跨进程物理设备排他、持久化 fencing、重启后未结束操作隔离；不能只使用本轮内存 busy。
3. 安装产物/签名/SDK/资源身份可信证据链：bundle id、Demo JSON、UI、marker 不能证明真实安装内容。
4. 独立停止/进程观测；CLI 成功文本不能提供 idle proof。
5. 实现 pairing、developer_mode、unlock、trust、reconnect readiness 状态，与等待/恢复预算接线。
6. 在临时数据库和受控服务实例注册协议运行分支，验证不侵入现有 Android/IPA 运行分支，再做正式数据接入。

### B. Xcode 与真机单视频验收

A 完成后，在受控 Demo 副本准备工程构建/签名/install；进入该阶段前明确构建配置、设备/签名主体和设备操作范围。设备使用者完成系统要求的开发者信任，再自动重新核验 readiness，不绕过系统信任。

平台选择视频 → AFC 写入 inputs → manifest payload 启动 → 真实 SDK 输出 → 原始 result/marker 回收 → host 媒体校验 → 正式报告验收。视频不需要人工导入相册，但这条实际行为尚未真机验证。
