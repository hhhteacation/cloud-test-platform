import { Alert, Button, Card, Space, Tag, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { platformClient } from '../../platform/client'
import type { TestTask } from '../../types'
import { IosOperationRequirements } from './IosOperationRequirements'
import { IOS_DEVICE_UNKNOWN_CHECKS, type IosTaskDeviceCheck } from './deviceCheckTypes'

const unknownLabels: Record<string, string> = {
  screen_lock: '屏幕解锁状态', application_identity_and_protocol: 'App 产物身份与测试协议',
  developer_trust: '开发者信任/启动授权（按签名方式判断）', afc_access: 'Demo 文件传输通道', exclusive_ownership_and_idle: '统一设备排他与空闲确认',
}
const blockerLabels: Record<string, string> = {
  PAIRING_NOT_CONFIRMED: '未确认与此 Mac 配对', DEVELOPER_MODE_NOT_CONFIRMED: '未确认开发者模式',
  WIRED_CONNECTION_NOT_CONFIRMED: '未确认有线连接', DEVICE_TUNNEL_NOT_CONFIRMED: '未确认设备通信隧道',
  DDI_NOT_CONFIRMED: '未确认开发支持服务', DEVICE_BOOT_NOT_CONFIRMED: '未确认设备已启动',
  DEMO_APP_NOT_INSTALLED: '未检测到目标 Demo（本检查不会安装）', DEVICE_IDENTITY_MISMATCH: '设备身份不匹配',
  DEVICE_CHANGED_DURING_OBSERVATION: '检查期间设备状态变化', DEVICE_OBSERVATION_FAILED: '设备查询失败，不代表 App 缺失或未信任',
}
const statusLabels = { checking: '正在检查（未执行测试）', observed: '基础条件已观测（不等于可执行）', blocked: '前置检查受阻（未运行）', cancelled: '检查已取消（非测试结果）' }

/** Entering/refreshing this page reads history only. Only an explicit POST may query the phone. */
export function IosTaskDeviceCheckPanel({ taskId, taskStatus }: { taskId: string; taskStatus: TestTask['status'] }) {
  const [record, setRecord] = useState<IosTaskDeviceCheck | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string>()
  const [pollStopped, setPollStopped] = useState(false)
  const alive = useRef(false), inFlight = useRef(false), generation = useRef(0)
  const pendingRequest = useRef<string | undefined>(undefined), polls = useRef(0)

  const accept = useCallback((next: IosTaskDeviceCheck | null) => {
    if (next && (next.taskId !== taskId || next.executionEnabled !== false || next.installAuthorized !== false)) {
      throw new Error('检查记录身份或权限异常；不显示为可执行，请刷新记录。')
    }
    setRecord(next)
  }, [taskId])
  const refresh = useCallback(async () => {
    if (inFlight.current || !alive.current) return false
    inFlight.current = true
    const revision = ++generation.current
    setBusy(true)
    try {
      const next = await platformClient.getIosTaskDeviceCheck(taskId)
      if (alive.current && generation.current === revision) { accept(next); setError(undefined) }
      return true
    } catch (cause) {
      if (alive.current && generation.current === revision) setError(cause instanceof Error ? cause.message : '读取检查记录失败')
      return false
    } finally {
      if (generation.current === revision) { inFlight.current = false; if (alive.current) setBusy(false) }
    }
  }, [accept, taskId])

  useEffect(() => {
    alive.current = true
    void refresh()
    return () => { alive.current = false; generation.current++; inFlight.current = false }
  }, [refresh])

  useEffect(() => {
    if (record?.status !== 'checking' || record.recoveryRequired || taskStatus !== 'awaiting_gates' || pollStopped) return
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      if (stopped) return
      if (inFlight.current) { timer = setTimeout(poll, 2_000); return }
      if (++polls.current > 60) { setPollStopped(true); return }
      const ok = await refresh()
      if (!ok && !stopped) { setPollStopped(true); return }
      if (!stopped) timer = setTimeout(poll, 2_000)
    }
    timer = setTimeout(poll, 2_000)
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [record?.id, record?.status, record?.recoveryRequired, taskStatus, pollStopped, refresh])

  const request = async () => {
    if (inFlight.current || taskStatus !== 'awaiting_gates' || record?.reservationHeld || record?.recoveryRequired) return
    // Lost POST responses retry the same UUID; never start another physical query by guessing it did not run.
    pendingRequest.current ??= crypto.randomUUID()
    inFlight.current = true
    const revision = ++generation.current
    setBusy(true); setError(undefined)
    try {
      const next = await platformClient.requestIosTaskDeviceCheck(taskId, { requestId: pendingRequest.current })
      if (alive.current && generation.current === revision) {
        accept(next); pendingRequest.current = undefined; polls.current = 0; setPollStopped(false)
      }
    } catch (cause) {
      if (alive.current && generation.current === revision) setError(`${cause instanceof Error ? cause.message : '检查请求回复未确认'}。重试沿用提交标识；回复失败不代表未开始或设备空闲。`)
    } finally {
      if (generation.current === revision) { inFlight.current = false; if (alive.current) setBusy(false) }
    }
  }
  return <Card title="设备前置检查 · 非测试结果">
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Paragraph>进入页面与刷新只读取历史。主动检查只查询任务绑定的 iPhone 和 App，不安装、不传视频、不启动 SDK，也不自动打开开始测试。设备查询可能激活系统开发支持服务。</Typography.Paragraph>
      <Space wrap>
        <Button onClick={request} loading={busy} disabled={busy || taskStatus !== 'awaiting_gates' || !!record?.reservationHeld || !!record?.recoveryRequired}>
          {pendingRequest.current ? '重试同一检查请求' : '检查设备前置条件（不安装、不启动）'}
        </Button>
        <Button disabled={busy} onClick={() => { polls.current = 0; setPollStopped(false); void refresh() }}>刷新检查记录（不重新检测手机）</Button>
        <Button disabled>开始测试（执行链路未接通）</Button>
      </Space>
      {error && <Alert type="error" showIcon message="检查状态未确认" description={error} />}
      {pollStopped && <Alert type="warning" showIcon message="已停止自动刷新；可手动读取记录，不代表检查已停止或设备空闲。" />}
      {record ? <>
        <Space wrap><Tag color={record.status === 'observed' ? 'blue' : 'orange'}>{statusLabels[record.status]}</Tag><Typography.Text>检查 ID：{record.id}</Typography.Text></Space>
        <Typography.Text type="secondary">观测时间：{record.observation?.observedAt ?? record.finishedAt ?? record.createdAt}；历史观测不代表当前设备仍保持该状态。</Typography.Text>
        {record.observation?.appInstalled !== undefined && <Typography.Text>目标 App：{record.observation.appInstalled ? '观测到已安装（尚未验证产物身份与协议）' : '未检测到'}</Typography.Text>}
        {record.observation?.blockers.map(code => <Typography.Text key={code}>{blockerLabels[code] ?? code}</Typography.Text>)}
        {record.failureCode && <Alert type="warning" message="本次检查未确认基础条件" description={record.failureCode} />}
        {record.reservationHeld && <Alert type="warning" message={record.recoveryRequired ? '检查预约待恢复，禁止自动抢占或重试视为空闲' : '检查预约仍持有，需等设备查询实际结束'} description="预约只约束本入口的设备检查，尚不代表平台所有设备操作已统一排他。取消任务也不能直接判定设备查询已退出。" />}
      </> : <Typography.Text>尚无设备检查记录；未确认就绪。</Typography.Text>}
      <IosOperationRequirements />
      <Typography.Text strong>完整自动测试仍未确认，不能据此授权执行：</Typography.Text>
      <ul>{IOS_DEVICE_UNKNOWN_CHECKS.map(code => <li key={code}>{unknownLabels[code]}</li>)}</ul>
      <Typography.Text type="secondary">开发者信任等系统确认不会由平台绕过。本记录不计入测试通过率。</Typography.Text>
    </Space>
  </Card>
}
