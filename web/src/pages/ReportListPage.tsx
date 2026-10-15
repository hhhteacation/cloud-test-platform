import { Alert, Button, Card, Select, Space, Table, Typography } from 'antd'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { StatusTag } from '../components/StatusTag'
import { isRealPlatform } from '../platform/client'
import { usePlatformTasks } from '../platform/usePlatformData'
import type { TestTask } from '../types'
import { formatDate } from '../utils/format'

export function ReportListPage() {
  const navigate = useNavigate()
  const { tasks, loading, error } = usePlatformTasks(true)
  const [platform, setPlatform] = useState('all')
  const reports = tasks.filter((task) => ['passed', 'failed', 'cancelled'].includes(task.status)
    && ['android', 'ios'].includes(task.platform) && (platform === 'all' || task.platform === platform))
  return <div className="page">
    <div className="page-heading"><div><Typography.Title level={2}>测试报告</Typography.Title>
      <Typography.Text type="secondary">终态任务的报告入口；完整报告内容以详情实际加载结果为准。</Typography.Text></div></div>
    {!isRealPlatform && <Alert className="mode-alert" type="warning" showIcon message="当前为 Mock 报告，不代表真实 SDK 兼容性" />}
    {error && <Alert className="mode-alert" type="error" showIcon message="报告目录加载失败" description={error} />}
    <Card><Space style={{ marginBottom: 16 }}><Select aria-label="筛选报告平台" value={platform} onChange={setPlatform} style={{ width: 160 }}
      options={[{ value: 'all', label: '全部平台' }, { value: 'android', label: 'Android' }, { value: 'ios', label: 'iOS' }]} /></Space>
      <Table<TestTask> rowKey="id" loading={loading} dataSource={reports} columns={[
        { title: '任务', dataIndex: 'name' },
        { title: '平台', dataIndex: 'platform', render: (value) => value === 'ios' ? 'iOS' : 'Android' },
        { title: '状态', dataIndex: 'status', render: (status) => <StatusTag status={status} /> },
        { title: '任务创建时间', dataIndex: 'createdAt', render: formatDate },
        { title: '报告', render: (_, task) => <Button type="link" onClick={() => navigate(`/reports/${encodeURIComponent(task.id)}`)}>查看报告</Button> },
      ]} />
    </Card>
  </div>
}
