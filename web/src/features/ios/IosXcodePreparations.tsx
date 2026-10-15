import { Alert, Button, Card, List, Space, Tag, Typography } from 'antd'
import { useEffect, useRef, useState } from 'react'
import { platformClient } from '../../platform/client'
import type { CreateIosXcodeTaskPromotion, IosXcodeBuild, IosXcodePreparation } from './xcodeTypes'

/** Preparation history is separate from actual test status, pass rate and reports. */
export function IosXcodePreparations({ onTaskCreated }: { onTaskCreated?: () => void } = {}) {
  const [records, setRecords] = useState<IosXcodePreparation[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const [cancelling, setCancelling] = useState<string>()
  const alive = useRef(false), version = useRef(0), cancellingId = useRef<string | undefined>(undefined)
  useEffect(() => {
    alive.current = true
    const token = ++version.current
    setLoading(true); setError(undefined)
    void platformClient.listIosXcodePreparations().then(result => {
      if (alive.current && version.current === token) setRecords(result)
    }).catch(reason => {
      if (alive.current && version.current === token) setError(reason instanceof Error ? reason.message : '准备记录加载失败')
    }).finally(() => { if (alive.current && version.current === token) setLoading(false) })
    return () => { alive.current = false; ++version.current }
  }, [refresh])
  const cancel = async (id: string) => {
    if (cancellingId.current) return
    cancellingId.current = id; setCancelling(id); setError(undefined)
    const token = ++version.current
    try {
      const result = await platformClient.cancelIosXcodePreparation(id)
      if (alive.current && version.current === token) setRecords(previous => previous.map(record => record.id === id ? result : record))
    } catch (reason) {
      if (alive.current && version.current === token) setError(reason instanceof Error ? reason.message : '取消失败，请刷新核对服务器状态')
    } finally {
      cancellingId.current = undefined
      if (alive.current) { setCancelling(undefined); setLoading(false) }
    }
  }
  return <Card title="Xcode 工程准备记录（最近 50 条，非测试结果）" extra={<Button disabled={loading || !!cancelling} onClick={() => setRefresh(value => value + 1)}>刷新准备记录</Button>} style={{ marginBottom: 24 }}>
    <Typography.Paragraph type="secondary">准备记录可申请管理员审批范围内的签名构建；构建记录不代表安装或 SDK 测试已执行，不计入测试通过率。阻断项是提交时快照，刷新记录不会重新检测手机。</Typography.Paragraph>
    {error && <Alert type="error" showIcon message="准备记录操作失败" description={error} />}
    <List rowKey="id" loading={loading} dataSource={records} locale={{ emptyText: error ? '无法确认准备记录，请恢复连接后刷新' : '暂无工程准备记录' }} renderItem={record => <List.Item actions={record.status === 'awaiting_execution_gates' ? [
      <Button key="cancel" danger disabled={!!cancelling} loading={cancelling === record.id} onClick={() => void cancel(record.id)}>取消准备</Button>,
    ] : []}>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap><Typography.Text strong>{record.specification.template.id} / {record.specification.template.version}</Typography.Text>
          <Tag color={record.status === 'cancelled' ? 'default' : 'orange'}>{record.status === 'cancelled' ? '已取消准备' : '等待执行门禁（未运行）'}</Tag></Space>
        <Typography.Text>{record.id} · 目标设备 {record.specification.deviceId} · {record.specification.videos.length} 个视频</Typography.Text>
        <Typography.Text code style={{ wordBreak: 'break-all' }}>配置摘要：{record.specificationSha256}</Typography.Text>
        {record.status !== 'cancelled' && <ul>{record.blockers.map(blocker => <li key={blocker.code}>{blocker.message}</li>)}</ul>}
        <PreparationBuild record={record} onTaskCreated={onTaskCreated} />
        <Typography.Text type="secondary">提交标识：{record.requestId} · 更新于 {record.updatedAt}</Typography.Text>
        {record.events.map(event => <Typography.Text key={event.sequence} type="secondary">{event.type === 'configuration_accepted' ? '配置接纳并保存' : '准备已取消'} · {event.createdAt}</Typography.Text>)}
      </Space>
    </List.Item>} />
  </Card>
}

const buildLabels: Record<IosXcodeBuild['status'], string> = {
  queued: '等待构建', running: '签名构建中', cancel_requested: '正在取消构建（停止尚未确认）',
  accepted: '签名产物已验收（未安装、未测试）', blocked: '构建阻断', cancelled: '构建已取消',
}
function PreparationBuild({ record, onTaskCreated }: { record: IosXcodePreparation; onTaskCreated?: () => void }) {
  const [build, setBuild] = useState(record.latestBuild)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const alive = useRef(false), inFlight = useRef(false), revision = useRef(0)
  const request = useRef<{ requestId: string; expectedSpecificationSha256: string } | undefined>(undefined)
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++revision.current } }, [])
  useEffect(() => { ++revision.current; setBuild(record.latestBuild); request.current = undefined; setError(undefined) }, [record.latestBuild?.id, record.latestBuild?.status, record.status])
  const update = async (operation: () => Promise<IosXcodeBuild>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError(undefined)
    const token = revision.current
    try {
      const result = await operation()
      if (alive.current && token === revision.current) {
        setBuild(result)
        if (result.status === 'blocked' || result.status === 'cancelled') request.current = undefined
      }
    } catch (reason) {
      if (alive.current && token === revision.current) setError(reason instanceof Error ? reason.message : '构建请求失败，请刷新核对状态')
    } finally { inFlight.current = false; if (alive.current) setBusy(false) }
  }
  const submit = () => {
    // Retain UUID on a lost response; a second click must replay, not create another signed build.
    request.current ??= { requestId: crypto.randomUUID(), expectedSpecificationSha256: record.specificationSha256 }
    return update(() => platformClient.requestIosXcodeBuild(record.id, request.current!))
  }
  useEffect(() => {
    if (!build || !['queued', 'running', 'cancel_requested'].includes(build.status)) return
    let stopped = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (stopped) return
      await update(() => platformClient.getIosXcodeBuild(record.id, build.id))
      if (!stopped) timer = setTimeout(() => void poll(), 2000)
    }
    timer = setTimeout(() => void poll(), 2000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [build?.id, build?.status, record.id])
  const active = !!build && ['queued', 'running', 'cancel_requested'].includes(build.status)
  return <Space direction="vertical">
    {build?.status === 'accepted' && <BuildPromotion record={record} build={build} onTaskCreated={onTaskCreated} />}
    {build && <><Typography.Text strong>{buildLabels[build.status]}</Typography.Text>
      <Typography.Text type="secondary">构建记录：{build.id}</Typography.Text>
      {build.productSha256 && <Typography.Text code>产物摘要：{build.productSha256}</Typography.Text>}
      {build.failureCode && <Typography.Text type="danger">阻断代码：{build.failureCode}，请管理员核对本地构建证据。</Typography.Text>}
    </>}
    {error && <Alert type="error" showIcon message="构建操作失败" description={error} />}
    {record.status !== 'cancelled' && <Space wrap>
      <Button disabled={!record.buildConfigured || busy || active || build?.status === 'accepted'} loading={busy && !build} onClick={() => void submit()}>{build?.status === 'blocked' || build?.status === 'cancelled' ? '重新申请签名构建' : '申请签名构建'}</Button>
      {!record.buildConfigured && <Typography.Text type="secondary">管理员尚未配置平台签名构建审批</Typography.Text>}
    </Space>}
    {build && <Space wrap>
      <Button disabled={busy} onClick={() => void update(() => platformClient.getIosXcodeBuild(record.id, build.id))}>刷新构建状态</Button>
      {active && <Button danger disabled={busy || build.status === 'cancel_requested'} onClick={() => void update(() => platformClient.cancelIosXcodeBuild(record.id, build.id))}>取消构建</Button>}
    </Space>}
  </Space>
}

function BuildPromotion({ record, build, onTaskCreated }: { record: IosXcodePreparation; build: IosXcodeBuild; onTaskCreated?: () => void }) {
  const [taskId, setTaskId] = useState(record.promotedTaskId)
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>()
  const alive = useRef(false), inFlight = useRef(false), revision = useRef(0)
  const command = useRef<CreateIosXcodeTaskPromotion | undefined>(undefined)
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++revision.current } }, [])
  useEffect(() => {
    ++revision.current; command.current = undefined; setTaskId(record.promotedTaskId); setError(undefined)
  }, [record.id, record.status, record.promotedTaskId, build.id])
  const promote = async () => {
    if (inFlight.current || taskId || record.status === 'cancelled' || !build.productSha256) return
    inFlight.current = true; setBusy(true); setError(undefined)
    const token = revision.current
    // A lost response retains the same request UUID. Refresh obtains server-owned promotion identity.
    command.current ??= { requestId: crypto.randomUUID(), expectedSpecificationSha256: record.specificationSha256, expectedProductSha256: build.productSha256 }
    try {
      const task = await platformClient.promoteIosXcodeBuild(record.id, build.id, command.current)
      if (alive.current && token === revision.current) { setTaskId(task.id); onTaskCreated?.() }
    } catch (reason) {
      if (alive.current && token === revision.current) setError(reason instanceof Error ? reason.message : '任务登记失败，请刷新核对')
    } finally { inFlight.current = false; if (alive.current) setBusy(false) }
  }
  return <Space direction="vertical">
    {taskId ? <><Typography.Text>已关联正式任务：{taskId}（不代表测试已执行）</Typography.Text><Button href={`/ios/runs/${encodeURIComponent(taskId)}`}>查看正式任务</Button></> : <>
      <Button disabled={busy || record.status === 'cancelled' || !record.promotionAvailable || !build.productSha256} loading={busy} onClick={() => void promote()}>登记正式任务（等待门禁）</Button>
      <Typography.Text type="secondary">仅登记任务、产物和视频/设备矩阵，不安装、不传视频、不启动测试。</Typography.Text>
    </>}
    {error && <Alert type="error" showIcon message="正式任务登记失败" description={error} />}
  </Space>
}
