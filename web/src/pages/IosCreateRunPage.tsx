import { Alert, Card, Segmented, Space, Steps, Typography } from 'antd'
import { useState } from 'react'
import { IosXcodeConfiguration } from '../features/ios/IosXcodeConfiguration'
import { IosDemoVideoImport } from '../features/ios/IosDemoVideoImport'

export function IosCreateRunPage() {
  const [mode, setMode] = useState<'ipa' | 'xcode_project' | 'demo_video_import'>('ipa')
  const steps = mode === 'ipa'
    ? ['选择 IPA 与测试方案', '校验应用与签名', '安装到 iPhone', '验证设备与应用就绪', '传输 manifest 与视频', '执行并回收结果']
    : mode === 'demo_video_import'
      ? ['确认已安装 Demo', '选择已登记 MP4', '传入 Demo', '核验文件回执']
      : ['选择可信工程模板', '固定 SDK 与资源版本', '生成 test-manifest.json', '隔离构建并签名 .app', '安装与设备就绪', '传输 manifest 与视频', '执行并回收结果']
  return <div className="page">
    <div className="page-heading"><div><Typography.Title level={2}>新建 iOS 兼容测试</Typography.Title>
      <Typography.Text type="secondary">iOS 专属配置页；可信工程支持配置校验、审批签名构建及正式任务登记，设备执行尚未开放。</Typography.Text></div></div>
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Card title="测试方式"><Segmented value={mode} onChange={(value) => setMode(value as typeof mode)}
        options={[{ value: 'ipa', label: 'IPA 安装包' }, { value: 'xcode_project', label: '可信 Xcode 工程' }, { value: 'demo_video_import', label: '仅导入视频' }]} />
        <Typography.Paragraph style={{ marginTop: 16 }}>{mode === 'ipa'
          ? '使用已适配应用协议的 IPA。现有历史任务保留，新入口须通过安全回归后开放。'
          : mode === 'demo_video_import' ? '只传入视频素材，不创建兼容测试任务。原始 Demo 须已安装；文件导入与 SDK 自动测试分别开放。'
          : '只能选择受控模板及兼容 framework / 资源包，不接受任意可执行工程。'}</Typography.Paragraph>
        {mode === 'demo_video_import' ? <IosDemoVideoImport /> : mode === 'ipa'
          ? <Alert type="warning" showIcon message="尚未开放执行" description="新入口的设备就绪检查与真机执行验收尚未完成。" />
          : <IosXcodeConfiguration /> }
      </Card>
      <Card title="目标执行流程（尚未执行）"><Steps direction="vertical" current={-1} items={steps.map((title) => ({ title }))} /></Card>
      {mode !== 'demo_video_import' && <Alert type="info" showIcon message="视频在安装和就绪后单独传入 Demo，不打进 App"
        description="配对、Developer Mode、解锁、签名和开发者信任分别检查；需要系统确认时等待用户处理，重新检测通过后才继续。" />}
    </Space>
  </div>
}
