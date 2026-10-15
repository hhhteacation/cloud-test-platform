# Controlled VideoStabilizerDemo overlay

此目录是手机端协议的**权威源码**，不是可安装 App。原始 Demo、vendor framework、资源和签名凭据不纳入此目录。当前工作副本：

`/Users/hanzhen/Documents/cloud-test-data/ios-demo-workcopy-2026-10-11/`

## 重建工作副本（只在新目录执行）

下面的命令只复制原始目录；目标目录已存在就退出。工程补丁仅匹配当前记录的 Info.plist/pbxproj 基线；基线不符时停止，不强制套用。

```sh
set -eu
SOURCE='/Users/hanzhen/Downloads/苹果demo测试/VideoStabilizerDemo'
OVERLAY='/Users/hanzhen/Documents/cloud-test-platform/ios/controlled-demo'
# 换成一个尚不存在的工作副本目录，禁止填写 SOURCE。
DEST='/Users/hanzhen/Documents/cloud-test-data/ios-demo-workcopy-new'
test ! -e "$DEST"
(cd "$SOURCE" && shasum -a 256 -c "$OVERLAY/source-baseline.sha256")
mkdir "$DEST"
rsync -a --exclude='build*/' --exclude='.DS_Store' "$SOURCE/" "$DEST/"
(cd "$DEST" && git apply --check "$OVERLAY/project-overlay.patch")
(cd "$DEST" && git apply "$OVERLAY/project-overlay.patch")
for file in VSDManifestRunner.h VSDManifestRunner.m ViewController.h ViewController.m SceneDelegate.m; do
  cp "$OVERLAY/$file" "$DEST/VideoStabilizerDemo/$file"
done
plutil -lint "$DEST/VideoStabilizerDemo/Info.plist" "$DEST/VideoStabilizerDemo.xcodeproj/project.pbxproj"
```

不能把原 Demo 的旧 build/产物当作本协议 App。工作副本与仓库不会自动同步；修改权威源码后必须重新复制以上五个源码文件，并更新工作副本 provenance。

## 启动与结果协议

```text
morpho-stabilizer://run?manifest=<percent-encoded Documents/compat-platform/attempts/ATTEMPT/test-manifest.json>&sha256=<canonical manifest bytes SHA-256>
```

只允许 manifest、sha256 两个参数。Documents 根目录由 App 获取并使用 POSIX realpath 解析，不能从 URL 指定任意绝对根目录。内部路径由 attempt/video 身份固定派生；不扫描手机现存视频。manifest 必须与平台 canonical JSON 完全相同（包括结尾换行）。

仅接受 `morpho-video-stabilizer-manifest-ios/1`、`com.morphoinc.VideoStabilizerDemoAPO`、`xcode_project`、非空 template，以及固定参数方案 `compatibility/1`。全部输入预检后按 sequence 调用 SDK。单次 attempt 总输入 64 MiB；单输出 64 MiB；manifest 256 KiB；最多 256 个视频。超限拒绝，不静默截断。

结果按平台 `ios-video-result@1` 精确 schema 生成。独占临时文件写入并 fsync 后，通过 linkat 无覆盖发布；`.complete` 最后发布并绑定结果原始字节 SHA-256。SDK 返回成功却没有安全有效文件时写失败结果，不能写 passed/null。环境字段是 manifest 回显，不是 App/SDK/资源独立认证；实际 SDK getVersion 只输出诊断日志。

## 停止与信任边界

- requestStop 是协作取消，不在同步 process 执行中并发调用 vendor stop/uninit；process 返回后再停止/释放。不能承诺立即取消。
- uninit 失败后保持 busy/poisoned，不发布完成标记；回调中的 idleConfirmed 仅是进程内诊断，不是物理设备空闲证明。
- SDK 只接受路径字符串。可信 transport 必须独占 attempt 目录，防止 SDK 使用路径期间的并发重命名/替换；本实现并未独立解决跨进程 fencing。
- URL scheme 与 hash 是输入/一致性校验，不是调用者身份认证。可信 host 仍须核对真实已安装 App/SDK/资源、租约、连接和输出媒体，不接受 Demo 自报 passed 作为平台结论。
- 未接入真实 transport、正式调度/数据库/UI；未做 Xcode 链接、签名、安装和真机视频验收，也不绕过设备信任。

## 验证

在仓库根目录运行：

```sh
VSD_DEMO_SOURCE='/Users/hanzhen/Downloads/苹果demo测试/VideoStabilizerDemo' \
  CI=1 npx vitest run ios/controlled-demo/tests/manifest-runner.test.ts --maxWorkers=1
```

测试实际编译/运行 VSDManifestRunner.m，但 vendor SDK 被 NativeHarness.m 中的假实现替代，输入/输出也不是真实媒体。它验证协议、安全失败和停止保留 busy，不验证 SDK 算法。非 macOS 或无 vendor header 时明确 skip，不能记为原生验收通过。iOS arm64 `clang -fsyntax-only` 另检查 runner/UIKit 入口，不是 xcodebuild 或可安装产物。
