import { Alert, Button, Card, Result, Typography } from 'antd'
import { useNavigate } from 'react-router-dom'

export function UnavailablePage({ title, reason }: { title: string; reason: string }) {
  return <div className="page">
    <div className="page-heading"><Typography.Title level={2}>{title}</Typography.Title></div>
    <Card><Alert type="info" showIcon message="尚未开放" description={reason} /></Card>
  </div>
}

export function NotFoundPage() {
  const navigate = useNavigate()
  return <Result status="404" title="页面未找到" subTitle="请检查地址或从平台导航重新进入。"
    extra={<Button onClick={() => navigate('/')}>返回工作台</Button>} />
}
