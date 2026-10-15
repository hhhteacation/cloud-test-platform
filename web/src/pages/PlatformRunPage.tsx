import { Alert, Button, Card, List, Space, Typography } from 'antd'
import { useNavigate } from 'react-router-dom'

import { StatusTag } from '../components/StatusTag'
import { filterPlatformTasks, PLATFORM_LABELS, runPath, type CompatibilityPlatform } from '../navigation/platformNavigation'
import { isRealPlatform } from '../platform/client'
import { usePlatformTasks } from '../platform/usePlatformData'

export function PlatformRunPage({ platform }: { platform: CompatibilityPlatform }) {
  const navigate = useNavigate()
  const { tasks, loading, error } = usePlatformTasks(true)
  const activeTasks = filterPlatformTasks(tasks, platform, true)
  const heldTasks = tasks.filter(task => task.platform === platform && task.status === 'awaiting_gates')
  return <div className="page">
    <div className="page-heading"><div><Typography.Title level={2}>{PLATFORM_LABELS[platform]} 运行台</Typography.Title>
      <Typography.Text type="secondary">等待门禁、排队及运行中的任务分开展示；完整历史请进入运行记录。</Typography.Text></div>
      <Space><Button onClick={() => navigate(`/${platform}/history`)}>运行记录</Button>
        <Button type="primary" onClick={() => navigate(`/${platform}/runs/new`)}>新建 {PLATFORM_LABELS[platform]} 测试</Button></Space></div>
    {!isRealPlatform && <Alert className="mode-alert" type="warning" showIcon message="当前为 Mock 演示数据，不代表真机执行" />}
    {platform === 'ios' && <Alert className="mode-alert" type="info" showIcon message="现有 iOS 任务可追溯；IPA / Xcode 新建入口尚未开放执行" />}
    {error && <Alert className="mode-alert" type="error" showIcon message="任务加载失败" description={error} />}
    {platform === 'ios' && <Card title="等待执行门禁（未运行）" style={{ marginBottom: 24 }}>
      <Typography.Paragraph type="secondary">工程正式任务已登记，但尚未排队、安装或测试；不计入测试通过率。</Typography.Paragraph>
      <List loading={loading} dataSource={heldTasks} locale={{ emptyText: error ? '无法确认等待门禁的任务，请恢复连接后重试' : '暂无等待门禁的任务' }}
        renderItem={task => <List.Item actions={[<Button key="open" type="link" onClick={() => navigate(runPath(task)!)}>查看正式任务</Button>]}>
          <List.Item.Meta title={task.name} description={`${task.id} · ${task.deviceIds.length} 台目标设备（未运行）`} /><StatusTag status={task.status} />
        </List.Item>} />
    </Card>}
    <Card title="当前运行"><List loading={loading} dataSource={activeTasks} locale={{ emptyText: error ? '无法确认当前运行，请恢复连接后重试' : '暂无当前运行' }}
      renderItem={(task) => <List.Item actions={[<Button key="open" type="link" onClick={() => navigate(runPath(task)!)}>查看执行</Button>]}>
        <List.Item.Meta title={task.name} description={`${task.id} · ${task.deviceIds.length} 台设备`} /><StatusTag status={task.status} />
      </List.Item>} /></Card>
  </div>
}
