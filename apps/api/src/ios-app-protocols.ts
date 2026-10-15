/**
 * iOS 应用执行协议注册表：每个受测 IPA 声明输入/输出目录、产物命名规则与
 * 完成判定日志特征。iOS 侧首个协议按 VideoStabilizerDemo 的真机实测行为
 * （2026-09-22/23）固化：启动即扫描 Documents/*.mp4 顺序处理，输出
 * Documents/output/output_<原名>.mp4，每个视频成功时输出一行
 * `tag_ll process ret = 0`（源码 ViewController.m NSLog 标记）。
 */
export interface IosAppExecutionProtocol {
  id: string
  bundleId: string
  displayName: string
  /** App container-relative input directory scanned on launch. */
  inputDirectory: string
  /** App container-relative output directory. */
  outputDirectory: string
  /** Deterministic output filename: prefix + original name. */
  outputPrefix: string
  /** Per-video success log line emitted via NSLog/syslog. */
  completionLogPattern: string
  perVideoTimeoutMs: number
}

export const IOS_APP_PROTOCOLS: IosAppExecutionProtocol[] = [
  {
    id: 'morpho-video-stabilizer-ios',
    bundleId: 'com.morphoinc.VideoStabilizerDemoAPO',
    displayName: 'Morpho VideoStabilizer Demo (iOS)',
    inputDirectory: 'Documents',
    outputDirectory: 'Documents/output',
    outputPrefix: 'output_',
    completionLogPattern: 'tag_ll process ret = 0',
    perVideoTimeoutMs: 10 * 60_000,
  },
]

export function findIosExecutionProtocol(bundleId?: string) {
  if (!bundleId) return undefined
  return IOS_APP_PROTOCOLS.find((protocol) => protocol.bundleId === bundleId)
}
