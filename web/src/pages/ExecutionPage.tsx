import {
  ArrowLeftOutlined,
  StopOutlined,
} from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Col,
  Row,
  Space,
  Tag,
  Typography,
  message,
} from 'antd'
import { useEffect, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'

import { runPath, type CompatibilityPlatform } from '../navigation/platformNavigation'
import { StatusTag } from '../components/StatusTag'
import { DeviceRunDetails } from '../components/execution/DeviceRunDetails'
import { DeviceRunList } from '../components/execution/DeviceRunList'
import { ExecutionOverview } from '../components/execution/ExecutionOverview'
import { IosTaskDeviceCheckPanel } from '../features/ios/IosTaskDeviceCheckPanel'
import { PhaseCard } from '../components/execution/PhaseCard'
import { isRealPlatform, platformClient } from '../platform/client'
import type { DeviceProfile, TestTask } from '../types'

export function ExecutionPage({ expectedPlatform }: { expectedPlatform?: CompatibilityPlatform } = {}) {
  const location = useLocation()
  const { id } = useParams()
  const navigate = useNavigate()
  const [task, setTask] = useState<TestTask>()
  const [devices, setDevices] = useState<DeviceProfile[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string>()
  const [deviceError, setDeviceError] = useState<string>()

  useEffect(() => {
    if (!id) return
    let active = true
    setLoading(true)
    setTask(undefined)
    setLoadError(undefined)
    setDeviceError(undefined)
    setDevices([])
    setSelectedDeviceId(undefined)
    let receivedEvent = false

    void platformClient.getTask(id).then((nextTask) => {
      if (!active || receivedEvent) return
      setTask(nextTask)
      setSelectedDeviceId(nextTask?.deviceIds[0])
    }).catch((error) => {
      if (active && !receivedEvent) setLoadError(error instanceof Error ? error.message : '任务加载失败')
    }).finally(() => { if (active) setLoading(false) })

    // Device metadata is optional; an observation failure must not hide the task.
    void platformClient.listDevices().then((nextDevices) => {
      if (active) setDevices(nextDevices)
    }).catch((error) => {
      if (active) setDeviceError(error instanceof Error ? error.message : '设备信息加载失败')
    })

    const unsubscribe = platformClient.subscribeTask(id, (nextTask) => {
      if (!active) return
      receivedEvent = true
      setLoadError(undefined)
      setLoading(false)
      setTask(nextTask)
      setSelectedDeviceId((current) => current ?? nextTask.deviceIds[0])
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [id])

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId)
  const selectedRun = selectedDeviceId ? task?.runs[selectedDeviceId] : undefined
  const protocolLabel = !isRealPlatform
    ? 'DemoPlaybackAdapter'
    : task?.platform === 'ios'
      ? task?.apk?.packageName ? `iOS 执行协议 · ${task.apk.packageName}` : task.executionMode === 'xcode_project' ? '工程应用协议待执行验证' : '未识别 IPA 执行协议'
      : task?.apk?.protocol?.name ?? '未识别 APK 执行协议'
  const platformBadge = !isRealPlatform ? 'Mock 模拟' : task?.platform === 'ios' ? 'iOS 真机' : 'ADB 真机'

  const cancelTask = async () => {
    if (!task) return
    try {
      await platformClient.cancelTask(task.id)
      const latest = await platformClient.getTask(task.id)
      if (latest) setTask(latest)
      message.success('已发送取消任务指令')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '取消任务失败')
    }
  }

  if (loading) return <Card loading />
  if (loadError) return <Alert type="error" showIcon message="任务加载失败" description={loadError} />
  if (!task) return <Alert type="error" showIcon message="任务不存在" />

  const canonicalPath = runPath(task)
  if (!canonicalPath) return <Alert type="error" showIcon message="无法确认任务平台" />
  if (expectedPlatform && task.platform !== expectedPlatform) {
    return <Navigate to={`${canonicalPath}${location.search}${location.hash}`} replace />
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <Button type="link" icon={<ArrowLeftOutlined />} onClick={() => navigate(`/${task.platform}/history`)}>返回运行记录</Button>
          <Typography.Title level={2}>{task.name}</Typography.Title>
          <Space wrap>
            <StatusTag status={task.status} />
            <Tag color={isRealPlatform ? 'green' : 'blue'}>{platformBadge}</Tag>
            <Tag>{protocolLabel}</Tag>
            <Typography.Text type="secondary">任务 ID：{task.id}</Typography.Text>
          </Space>
        </div>
        <Space>
          {task.status === 'passed' || task.status === 'failed' || task.status === 'cancelled' ? (
            <Button type="primary" onClick={() => navigate(`/reports/${encodeURIComponent(task.id)}`)}>查看报告</Button>
          ) : (
            <Button danger icon={<StopOutlined />} onClick={cancelTask}>取消任务</Button>
          )}
        </Space>
      </div>

      {deviceError && <Alert className="mode-alert" type="warning" showIcon message="设备信息加载失败，仍展示已记录的任务" description={deviceError} />}
      {task.executionGate && <Alert type="warning" showIcon message="工程正式任务等待执行门禁（未运行）" description={task.executionGate.message} />}
      {!isRealPlatform && (
        <Alert
          className="mode-alert"
          type="warning"
          showIcon
          message="当前是 Mock 任务，不代表真机 SDK 测试通过"
        />
      )}

      {isRealPlatform && task.platform === 'ios' && task.executionMode === 'xcode_project' && <IosTaskDeviceCheckPanel key={task.id} taskId={task.id} taskStatus={task.status} />}

      <ExecutionOverview task={task} />

      <Row gutter={18}>
        <Col span={7}>
          <DeviceRunList
            task={task}
            devices={devices}
            selectedDeviceId={selectedDeviceId}
            onSelectDevice={setSelectedDeviceId}
          />
          {task.status === 'awaiting_gates'
            ? <Card title="尚未进入设备执行"><Typography.Paragraph>设备矩阵仅为测试计划；当前未排队、未安装、未传视频、未启动 SDK，执行阶段尚未开始。</Typography.Paragraph></Card>
            : <PhaseCard run={selectedRun} />}
        </Col>
        <Col span={17}>
          <DeviceRunDetails device={selectedDevice} run={selectedRun} protocolLabel={protocolLabel} platform={task?.platform} />
        </Col>
      </Row>
    </div>
  )
}


