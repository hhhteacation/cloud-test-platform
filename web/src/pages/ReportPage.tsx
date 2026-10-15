import { ArrowLeftOutlined, DownloadOutlined } from '@ant-design/icons'
import { Alert, Button, Card, Col, Descriptions, Progress, Row, Space, Statistic, Tag, Typography } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'

import { isCompatibilityPlatform, PLATFORM_LABELS, runPath } from '../navigation/platformNavigation'
import { DeviceResultMatrix } from '../components/report/DeviceResultMatrix'
import { DeviceRunDetailDrawer } from '../components/report/DeviceRunDetailDrawer'
import { MultiVideoComparison } from '../components/report/MultiVideoComparison'
import { isRealPlatform, platformClient } from '../platform/client'
import type { DeviceProfile, DeviceRunResult, TestReport } from '../types'
import { formatBytes, formatDate } from '../utils/format'

export function ReportPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [report, setReport] = useState<TestReport>()
  const [devices, setDevices] = useState<DeviceProfile[]>([])
  const [selectedRun, setSelectedRun] = useState<DeviceRunResult>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string>()
  const [deviceError, setDeviceError] = useState<string>()

  useEffect(() => {
    let active = true
    setLoading(true)
    setReport(undefined)
    setSelectedRun(undefined)
    setDevices([])
    setLoadError(undefined)
    setDeviceError(undefined)
    if (!id) { setLoading(false); return }
    void platformClient.getReport(id).then((nextReport) => {
      if (active) setReport(nextReport)
    }).catch((error) => {
      if (active) setLoadError(error instanceof Error ? error.message : '报告加载失败')
    }).finally(() => { if (active) setLoading(false) })
    void platformClient.listDevices().then((nextDevices) => {
      if (active) setDevices(nextDevices)
    }).catch((error) => {
      if (active) setDeviceError(error instanceof Error ? error.message : '设备信息加载失败')
    })
    return () => { active = false }
  }, [id])

  const runs = useMemo(() => Object.values(report?.runs ?? {}), [report])
  const deviceById = useMemo(() => new Map(devices.map((device) => [device.id, device])), [devices])
  const protocolLabel = isRealPlatform
    ? report?.apk?.protocol?.name ?? (report?.platform === 'ios' ? '未记录 iOS 执行协议' : '未识别 APK 执行协议')
    : 'DemoPlaybackAdapter'
  const videoEntriesForSelectedRun = selectedRun && report
    ? (report.videos ?? [{ id: report.asset.id, sequence: 0, displayName: report.asset.name }]).map((video) => ({
        sequence: video.sequence,
        displayName: video.displayName,
        result: report.videoRuns?.[video.id]?.[selectedRun.deviceId],
      }))
    : undefined

  if (loading) return <Card loading />
  if (loadError) return <Alert type="error" showIcon message="报告加载失败" description={loadError} />
  if (!report) return <Alert type="error" showIcon message="报告不存在" />
  if (!isCompatibilityPlatform(report.platform)) return <Alert type="error" showIcon message="无法确认报告平台" />

  const downloadJson = () => {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${report.id}-report.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <Button type="link" icon={<ArrowLeftOutlined />} onClick={() => navigate(runPath(report) ?? '/reports')}>返回执行详情</Button>
          <Typography.Title level={2}>{PLATFORM_LABELS[report.platform]} 兼容性测试报告</Typography.Title>
          <Space wrap>
            <Tag color={isRealPlatform ? 'green' : 'blue'}>{isRealPlatform ? (report.platform === 'ios' ? 'iOS 真实执行记录' : 'ADB 真实执行记录') : '模拟结果'}</Tag>
            <Tag>{protocolLabel}</Tag>
            <Typography.Text type="secondary">生成于 {formatDate(report.generatedAt)}</Typography.Text>
          </Space>
        </div>
        <Button type="primary" icon={<DownloadOutlined />} onClick={downloadJson}>导出 JSON 报告</Button>
      </div>

      {deviceError && <Alert type="warning" showIcon message="设备信息加载失败，仍展示已记录的报告结果" description={deviceError} />}
      <ReportSummary report={report} />
      <ReportStats report={report} runs={runs} />
      <ArtifactSummary report={report} />
      <MultiVideoComparison report={report} devices={devices} />
      <DeviceResultMatrix runs={runs} devices={devices} onOpenDetails={setSelectedRun} />
      <DeviceRunDetailDrawer
        open={Boolean(selectedRun)}
        run={selectedRun}
        device={selectedRun ? deviceById.get(selectedRun.deviceId) : undefined}
        protocolName={protocolLabel}
        protocol={report.apk?.protocol}
        videoEntries={videoEntriesForSelectedRun}
        onClose={() => setSelectedRun(undefined)}
      />
    </div>
  )
}

function ReportSummary({ report }: { report: TestReport }) {
  const labels = {
    passed: '兼容性通过',
    failed: '兼容性失败',
    blocked: '执行受阻',
    cancelled: '任务已取消',
    not_executed: '测试尚未执行',
  }
  const type = report.conclusion === 'passed' ? 'success' : report.conclusion === 'not_executed' ? undefined : 'danger'

  return (
    <Card className="report-banner">
      <div>
        <Typography.Text type="secondary">测试结论</Typography.Text>
        <Typography.Title level={3} type={type}>{labels[report.conclusion]}</Typography.Title>
        <Typography.Text type="secondary">
          {isRealPlatform
            ? '每一行代表一台设备的已记录运行；报告结论以执行证据为准，不以是否连接后端推断成功。'
            : '该报告来自 Mock Runner，不代表真实 SDK 或真机兼容性通过。'}
        </Typography.Text>
      </div>
      <Progress type="circle" percent={report.passRate ?? 0} status={report.conclusion === 'failed' ? 'exception' : report.conclusion === 'passed' ? 'success' : 'normal'} />
    </Card>
  )
}

function ReportStats({ report, runs }: { report: TestReport; runs: DeviceRunResult[] }) {
  const videoResults = Object.values(report.videoRuns ?? {}).flatMap((byDevice) => Object.values(byDevice))
  const passedVideoResults = videoResults.filter((result) => result.status === 'passed').length
  const failedVideoResults = videoResults.filter((result) => result.status === 'failed').length
  return (
    <Row gutter={16} className="stats-row">
      <Col span={6}><Card><Statistic title="测试视频" value={report.videos?.length ?? 1} suffix="条" /></Card></Col>
      <Col span={6}><Card><Statistic title="测试设备" value={runs.length} suffix="台" /></Card></Col>
      <Col span={6}><Card><Statistic title="视频结果通过" value={passedVideoResults} suffix={`/ ${videoResults.length || runs.length}`} valueStyle={{ color: '#16a34a' }} /></Card></Col>
      <Col span={6}><Card><Statistic title="视频结果失败" value={failedVideoResults} suffix="条" valueStyle={{ color: failedVideoResults ? '#dc2626' : undefined }} /></Card></Col>
    </Row>
  )
}

function ArtifactSummary({ report }: { report: TestReport }) {
  return (
    <Card title="测试输入" className="table-card">
      <Descriptions bordered column={2} size="small">
        <Descriptions.Item label={report.platform === 'ios' ? '测试应用 / IPA' : '测试 APK'}>{report.apk?.name ?? '未记录'}</Descriptions.Item>
        <Descriptions.Item label="安装包大小">{report.apk ? formatBytes(report.apk.sizeBytes) : '-'}</Descriptions.Item>
        <Descriptions.Item label={report.platform === 'ios' ? 'Bundle ID' : 'APK 包名'}>{report.apk?.packageName ?? '等待后端校验'}</Descriptions.Item>
        <Descriptions.Item label="安装包 SHA-256"><Typography.Text code copyable>{report.apk?.sha256 ?? '-'}</Typography.Text></Descriptions.Item>
        <Descriptions.Item label="输入视频数量">{report.videos?.length ?? 1} 条</Descriptions.Item>
        <Descriptions.Item label="输入总大小">{formatBytes((report.videos ?? [{ asset: report.asset }]).reduce((total, video) => total + video.asset.sizeBytes, 0))}</Descriptions.Item>
        <Descriptions.Item label="输入视频" span={2}>
          <Space direction="vertical" size={2}>
            {(report.videos ?? [{ id: report.asset.id, sequence: 0, displayName: report.asset.name, asset: report.asset }]).map((video) => (
              <Typography.Text key={video.id}>{video.sequence + 1}. {video.displayName}（{formatBytes(video.asset.sizeBytes)}）</Typography.Text>
            ))}
          </Space>
        </Descriptions.Item>
      </Descriptions>
    </Card>
  )
}
