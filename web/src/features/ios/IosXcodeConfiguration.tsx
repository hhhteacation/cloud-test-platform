import { Alert, Button, Descriptions, Form, Select, Space, Spin, Typography } from 'antd'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

import { platformClient } from '../../platform/client'
import type { CreateIosXcodePreparation, IosXcodePreparation, IosXcodeCatalog, IosXcodePreflight, IosXcodePreflightInput } from './xcodeTypes'

/** Read-only preflight and explicit durable preparation; never authorizes device commands. */
export function IosXcodeConfiguration() {
  const [catalog, setCatalog] = useState<IosXcodeCatalog>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<IosXcodePreflight>()
  const [templateId, setTemplateId] = useState<string>()
  const [deviceId, setDeviceId] = useState<string>()
  const [videoIds, setVideoIds] = useState<string[]>([])
  const [refresh, setRefresh] = useState(0)
  const [preparing, setPreparing] = useState(false)
  const [preparation, setPreparation] = useState<IosXcodePreparation>()
  const [preparationError, setPreparationError] = useState<string>()
  const submission = useRef<CreateIosXcodePreparation | undefined>(undefined)
  const submitting = useRef(false)
  const generation = useRef(0)
  const mounted = useRef(false)

  useEffect(() => {
    let active = true
    mounted.current = true
    ++generation.current
    setPreparation(undefined); setPreparationError(undefined); submission.current = undefined
    setLoading(true); setError(undefined); setCatalog(undefined); setResult(undefined)
    setTemplateId(undefined); setDeviceId(undefined); setVideoIds([]); setChecking(false)
    void platformClient.getIosXcodeCatalog().then(value => {
      if (!active) return
      setCatalog(value)
      const verified = value.templates.filter(template => template.integrity === 'verified')
      if (verified.length === 1) setTemplateId(verified[0].id)
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : '工程配置加载失败')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false; mounted.current = false; ++generation.current }
  }, [refresh])

  const template = catalog?.templates.find(item => item.id === templateId)
  const invalidate = () => { ++generation.current; setPreparation(undefined); setPreparationError(undefined); submission.current = undefined; setResult(undefined); setError(undefined); setChecking(false) }
  const check = async () => {
    if (!template || template.integrity !== 'verified' || !deviceId || !videoIds.length || checking || submitting.current) return
    const token = ++generation.current
    const input: IosXcodePreflightInput = { templateId: template.id, templateVersion: template.version, deviceId, videoArtifactIds: videoIds }
    setPreparation(undefined); setPreparationError(undefined); submission.current = undefined
    setChecking(true); setError(undefined); setResult(undefined)
    try {
      const checked = await platformClient.preflightIosXcode(input)
      if (mounted.current && generation.current === token) setResult(checked)
    } catch (reason) {
      if (mounted.current && generation.current === token) setError(reason instanceof Error ? reason.message : '配置校验失败')
    } finally { if (mounted.current && generation.current === token) setChecking(false) }
  }

  const prepare = async () => {
    if (!result || !template || !deviceId || submitting.current || preparation) return
    const token = generation.current
    submitting.current = true; setPreparing(true); setPreparationError(undefined)
    try {
      // Keep this exact command after an ambiguous network error: retries are idempotent.
      submission.current ??= { templateId: template.id, templateVersion: template.version, videoArtifactIds: [...videoIds], deviceId,
        expectedSpecificationSha256: result.specificationSha256, requestId: crypto.randomUUID() }
      const saved = await platformClient.createIosXcodePreparation(submission.current)
      if (mounted.current && generation.current === token) setPreparation(saved)
    } catch (reason) {
      if (mounted.current && generation.current === token) setPreparationError(reason instanceof Error ? reason.message : '准备记录提交失败')
    } finally {
      submitting.current = false
      if (mounted.current) setPreparing(false)
    }
  }

  return <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    <Typography.Paragraph>从已登记的 Demo 模板开始，SDK 和资源版本随模板固定。配置校验只读取文件与设备档案，不构建、不安装，也不创建测试任务。</Typography.Paragraph>
    <Button onClick={() => setRefresh(value => value + 1)} disabled={loading || checking || preparing}>刷新工程与素材</Button>
    {loading && <Spin tip="正在校验模板快照并读取素材"><div style={{ minHeight: 48 }} /></Spin>}
    {error && <Alert type="error" showIcon message={catalog ? '配置校验失败' : '工程配置加载失败'} description={error} />}
    {!loading && !catalog && <Typography.Text type="secondary">请确认 API 服务可用后重试；不会用演示数据替代真实模板。</Typography.Text>}
    {catalog && <>
      <Form layout="vertical">
        <Form.Item label="可信工程模板" required>
          <Select disabled={preparing} aria-label="可信工程模板" value={templateId} placeholder="选择已登记的工程" onChange={value => { invalidate(); setTemplateId(value) }}
            options={catalog.templates.map(item => ({ value: item.id, label: `${item.name} / ${item.version}${item.integrity === 'unavailable' ? '（不可用）' : ''}`, disabled: item.integrity !== 'verified' }))} />
          {!catalog.templates.length && <Typography.Text type="secondary">尚无登记模板，请联系平台维护者。</Typography.Text>}
        </Form.Item>
        {catalog.templates.filter(item => item.integrity === 'unavailable').map(item => <Alert key={item.id} type="warning" showIcon message={`${item.name}：不可用`} description={item.unavailableReason} style={{ marginBottom: 16 }} />)}
        {template && <Descriptions bordered size="small" column={1} style={{ marginBottom: 24 }}>
          <Descriptions.Item label="模板快照 SHA-256"><Typography.Text code style={{ wordBreak: 'break-all' }}>{template.snapshotSha256}</Typography.Text></Descriptions.Item>
          <Descriptions.Item label="构建配置">{template.scheme} / {template.configuration}</Descriptions.Item>
          <Descriptions.Item label="应用标识">{template.bundleId}</Descriptions.Item>
          <Descriptions.Item label="固定 SDK">{template.sdk.name} / {template.sdk.version}</Descriptions.Item>
          <Descriptions.Item label="固定资源">{template.resources.count} 个资源文件</Descriptions.Item>
        </Descriptions>}
        <Form.Item label="测试视频（按选择顺序执行）" required>
          <Select mode="multiple" disabled={preparing} aria-label="测试视频" value={videoIds} placeholder="选择已上传的视频" onChange={value => { invalidate(); setVideoIds(value) }}
            options={catalog.videos.map(video => ({ value: video.id, label: `${video.name} · ${(video.sizeBytes / 1024 / 1024).toFixed(1)} MB` }))} />
          {!catalog.videos.length && <Typography.Text type="secondary">没有已上传的视频，可前往<Link to="/resources/videos">测试视频</Link>上传后刷新。首期协议仅支持 MP4。</Typography.Text>}
        </Form.Item>
        <Form.Item label="目标 iPhone" required>
          <Select disabled={preparing} aria-label="目标 iPhone" value={deviceId} placeholder="选择已登记的 iPhone" onChange={value => { invalidate(); setDeviceId(value) }}
            options={catalog.devices.map(device => ({ value: device.id, label: `${device.name} / iOS ${device.osVersion.replace(/^iOS\s*/i, '')} · 就绪状态未检测` }))} />
          <Typography.Text type="secondary">设备档案不代表配对、开发者模式或签名信任已通过。<Link to="/devices/ios">管理 iOS 设备</Link></Typography.Text>
        </Form.Item>
        <Space wrap>
          <Button type="primary" onClick={() => void check()} loading={checking} disabled={preparing || checking || template?.integrity !== 'verified' || !deviceId || !videoIds.length}>校验测试配置</Button>
          <Button onClick={() => void prepare()} loading={preparing} disabled={!result || preparing || !!preparation}>创建准备记录（不执行）</Button>
          <Button disabled>开始测试（尚未开放）</Button>
        </Space>
      </Form>
      {result && <Alert type="info" showIcon message="配置校验通过，尚未执行测试" description={<Space direction="vertical">
        <span>已核对模板、视频文件与设备档案。未检测手机就绪，未生成最终执行 manifest，也未创建任务。</span>
        <Typography.Text code style={{ wordBreak: 'break-all' }}>配置摘要：{result.specificationSha256}</Typography.Text>
      </Space>} />}
      {preparationError && <Alert type="error" showIcon message="准备记录提交失败" description={<span>{preparationError}。可重试同一提交；也可到<Link to="/ios/history">运行记录</Link>核对服务器是否已保存。</span>} />}
      {preparation && <Alert type="info" showIcon message="准备记录已保存，尚未开始测试" description={<Space direction="vertical">
        <span>记录 ID：{preparation.id}</span><span>状态：等待签名构建、设备门禁和正式执行接线；未占用手机，未进入运行队列。</span>
        <Link to="/ios/history">查看准备记录与取消</Link>
      </Space>} />}
      <Alert type="warning" showIcon message="尚未开放执行" description={<ul style={{ margin: 0, paddingLeft: 20 }}>{(result?.blockers ?? catalog.blockers).map(blocker => <li key={blocker.code}>{blocker.message}</li>)}</ul>} />
    </>}
  </Space>
}
