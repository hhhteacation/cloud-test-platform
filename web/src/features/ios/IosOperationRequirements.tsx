import { Alert, Card, Space, Typography } from 'antd'

/** Operation-specific explanation only. No historical probe or browser choice
 * authorizes a write or starts a device operation. */
export function IosOperationRequirements() {
  return <Space direction="vertical" style={{ width: '100%' }}>
    <Card size="small" title="仅传视频进已安装 Demo · 不构建、不启动、不执行 SDK">
      <ul>
        <li>绑定已登记的 iPhone 和目标 Demo，实际确认该 App 的 Documents 文件通道可访问。</li>
        <li>与其他设备操作统一排他；针对这个启动即处理视频的 Demo，导入期间保持停止，避免输入变化。这不是所有 App 都需要的系统条件。</li>
        <li>使用本次导入的独立文件名，不覆盖已有视频；临时文件回读校验后，再发布到 Documents 根目录。</li>
        <li>校验输入快照、远端字节数与 SHA-256；成功仅表示文件已传入，不表示 SDK 测试通过。</li>
      </ul>
      <Typography.Paragraph type="secondary">该操作不以重新构建、重新签名、DDI、开发通信隧道或 SDK 测试协议为准入条件，也不要求所有签名方式都去“VPN 与设备管理”点开发者信任。系统若拒绝文件访问，会保留真实错误，不绕过授权。</Typography.Paragraph>
      <Alert type="info" showIcon message="真实上传入口尚未开放" description="当前设备检查不是独立的文件通道检查；App 已安装、历史基础检查通过或 Documents 可读取，都不等于当前可写入。仍需接通统一设备锁、停止确认、导入记录与恢复处理。" />
    </Card>
    <Card size="small" title="完整自动测试 · 构建 → 安装 → 传视频 → 启动 → 执行 → 回收">
      <ul>
        <li>构建/安装：可信工程与资源、签名产物复验、目标设备安装条件。</li>
        <li>启动/执行：安装后重新确认应用身份、启动授权、文件通道、测试协议与设备独占；具体系统授权按签名和启动方式判断。</li>
        <li>结果/释放：本次任务的完成记录与输出验收、停止和空闲证明、设备锁释放。</li>
      </ul>
      <Typography.Text type="secondary">完整链路仍未开放；不能用“视频传入成功”代替“自动测试成功”，也不会自动确认开发者信任或开发者模式。</Typography.Text>
    </Card>
  </Space>
}
