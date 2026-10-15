#!/usr/bin/env bash
# Step 0 真机验证：Morpho 目录批处理行为（3 个视频、只发 1 次 ACTION_BATCH_PROCESS）
# 用法：bash scripts/step0-morpho-batch-verify.sh <adb-serial> <视频1> <视频2> <视频3>
# 观察点：① 输出文件名是否一一对应输入名 ② marker 是否只出现一次
#         ③ 输出是逐个出现还是最后齐出（看日志 Processing file 顺序）
#         ④ 处理完后输入 mp4 是否保留
set -euo pipefail

D="${1:?用法: bash $0 <adb-serial> <视频1.mp4> <视频2.mp4> <视频3.mp4>}"
V1="${2:?缺少视频1路径}"
V2="${3:?缺少视频2路径}"
V3="${4:?缺少视频3路径}"

PACK=/storage/emulated/0/Android/data/com.morphoinc.videopostprocessor/files/VideoStabilizerDataPack
PKG=com.morphoinc.videopostprocessor

echo "==> 设备连通性: $D"
adb -s "$D" get-state

echo "==> [1/5] 清场（旧输入/旧输出/旧 marker）"
adb -s "$D" shell "rm -rf $PACK/stabilized $PACK/.batch_processing_complete $PACK/*.mp4"

echo "==> [2/5] push 三个输入视频"
adb -s "$D" push "$V1" "$PACK/vid-a.mp4"
adb -s "$D" push "$V2" "$PACK/vid-b.mp4"
adb -s "$D" push "$V3" "$PACK/vid-c.mp4"
adb -s "$D" shell "ls -la $PACK/"

echo "==> [3/5] 清空并后台采集业务日志"
adb -s "$D" logcat -c
LOG=$(mktemp -t morpho-step0-log)
echo "    日志落盘: $LOG"
adb -s "$D" logcat -v threadtime MORPHO MorphoVideoPProc/Controller MorphoVideoPProc/Decoder MorphoVideoPProc/Encoder >"$LOG" &
LOGPID=$!
cleanup() { kill "$LOGPID" 2>/dev/null || true; }
trap cleanup EXIT

echo "==> [4/5] 发送一次批处理 Action"
adb -s "$D" shell am start -a "$PKG".ACTION_BATCH_PROCESS --es material_path "$PACK" "$PKG"/.MainActivity

echo "    轮询完成 marker（每 5 秒一次，上限 30 分钟）"
FOUND=0
for i in $(seq 1 360); do
  if adb -s "$D" shell "ls $PACK/.batch_processing_complete" >/dev/null 2>&1; then
    echo "    marker 已出现（约等了 $((i * 5)) 秒）"
    FOUND=1
    break
  fi
  sleep 5
done
if [ "$FOUND" != 1 ]; then
  echo "!! 超时：30 分钟内未出现 marker；保留日志后退出：$LOG"
  exit 1
fi
sleep 3
cleanup

echo "==> [5/5] 采集结果"
echo "--- stabilized/ 目录内容（观察点①：输出文件名与输入的对应）---"
adb -s "$D" shell "ls -la $PACK/stabilized/"
echo "--- marker 文件（观察点②）---"
adb -s "$D" shell "ls -la $PACK/.batch_processing_complete"
echo "--- 输入文件是否保留（观察点④）---"
adb -s "$D" shell "ls -la $PACK/" | grep -E "\.mp4" || echo "    （输入 mp4 已被清理）"
echo "--- 日志关键行（观察点③：Processing/Output 顺序与错误）---"
grep -E "Processing file|Output:|Input:|Error|Found" "$LOG" | tail -60 || true
echo "==> 完整日志仍在: $LOG"
