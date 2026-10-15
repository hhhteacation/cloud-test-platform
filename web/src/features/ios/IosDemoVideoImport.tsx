import { Alert, Button, Card, Checkbox, Space, Tag, Typography } from 'antd'
import { useEffect, useRef, useState } from 'react'
import { platformClient } from '../../platform/client'
import { PlatformApiError } from '../../platform/errors'
import type { CreateIosDemoVideoImport, IosDemoVideoImportCatalog, IosDemoVideoImportRecord } from './demoVideoImportTypes'

const storageKey = 'compat-platform.ios-demo-import.pending.v1'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
interface Submission { input: CreateIosDemoVideoImport; recordId?: string }
function readSubmission(): { submission?: Submission; error?: string } {
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (!raw) return {}
    const saved = JSON.parse(raw) as Submission
    if (!saved?.input || !uuid.test(saved.input.requestId) || typeof saved.input.deviceId !== 'string' || !saved.input.deviceId
      || typeof saved.input.videoArtifactId !== 'string' || !saved.input.videoArtifactId || (saved.recordId !== undefined && !uuid.test(saved.recordId))) throw new Error()
    return { submission: saved }
  } catch { return { error: '无法读取本页请求凭据。为避免重复导入，已禁止新请求，请先让管理员核对服务端导入记录。' } }
}
const message = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback
const settled = (record: IosDemoVideoImportRecord) => record.phase === 'completed' || record.phase === 'recovered' || record.phase === 'recovery_required' || record.recoveryRequired
function phaseLabel(record: IosDemoVideoImportRecord) {
  if (record.phase === 'completed') return '文件已传入（非 SDK 测试结果）'
  if (record.phase === 'recovered') return record.fileVerified ? '中断已收尾，保留已核验文件回执（非导入成功）' : '中断已收尾（不代表文件传入）'
  if (record.phase === 'recovery_releasing') return '空闲探查已完成，正在恢复释放占用'
  if (record.recoveryRequired || record.phase === 'recovery_required') return record.fileVerified
    ? '文件回执已核验，但收尾未完成，勿重复上传' : '导入未完成，保留设备占用，等待管理员恢复'
  return { reserved: '已登记，等待传输', transferring: '正在传入 Demo', verified: '文件回执已核验，正在收尾', releasing: '正在确认空闲并释放占用' }[record.phase]
}
// A late GET must not overwrite a more advanced record received from polling.
function newer(previous: IosDemoVideoImportRecord | undefined, next: IosDemoVideoImportRecord) {
  if (!previous || previous.id !== next.id) return next
  const a = previous.events.at(-1)?.sequence ?? 0, b = next.events.at(-1)?.sequence ?? 0
  return a > b || (a === b && previous.recoveryRequired && !next.recoveryRequired) ? previous : next
}
const definitivelyRejected = new Set(['INVALID_IOS_DEMO_IMPORT', 'IOS_DEMO_IMPORT_REQUEST_INVALID', 'IOS_DEMO_IMPORT_SOURCE_INVALID',
  'IOS_DEMO_IMPORT_BINDING_MISMATCH', 'IOS_DEMO_IMPORT_TARGET_UNAVAILABLE', 'IOS_DEMO_IMPORT_DEVICE_BUSY',
  'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', 'IOS_DEMO_IMPORT_SERVICE_CLOSING'])

/** File-only UI. Reads never retry mutations. A persisted request UUID survives
 * navigation/reload; an ambiguous response can ONLY be retried with that UUID. */
export function IosDemoVideoImport() {
  const [initial] = useState(readSubmission)
  const [submission, setSubmission] = useState(initial.submission)
  const submissionRef = useRef(initial.submission)
  const [storageError, setStorageError] = useState(initial.error)
  const [catalog, setCatalog] = useState<IosDemoVideoImportCatalog>()
  const [history, setHistory] = useState<IosDemoVideoImportRecord[]>([])
  const [current, setCurrent] = useState<IosDemoVideoImportRecord>()
  const [deviceId, setDeviceId] = useState(initial.submission?.input.deviceId ?? '')
  const [videoId, setVideoId] = useState(initial.submission?.input.videoArtifactId ?? '')
  const [acknowledged, setAcknowledged] = useState(false)
  const [file, setFile] = useState<File>()
  const [uploading, setUploading] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const lifetime = useRef(0)
  const mounted = useRef(false)
  const reading = useRef(false)
  const mutating = useRef(false)
  const persist = (next: Submission | undefined) => {
    if (next) sessionStorage.setItem(storageKey, JSON.stringify(next)); else sessionStorage.removeItem(storageKey)
    submissionRef.current = next; setSubmission(next)
  }
  function accept(record: IosDemoVideoImportRecord) {
    if (submissionRef.current?.input.requestId !== record.requestId) return
    const next = { input: submissionRef.current.input, recordId: record.id }
    // Even if storage becomes unavailable, keep the accepted ID in memory.
    submissionRef.current = next; setSubmission(next)
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)) }
    catch { setStorageError('请求已被接受，但本页凭据保存失败。请记录导入 ID，勿刷新后重复提交。') }
    setCurrent(previous => newer(previous, record))
    setHistory(items => [newer(items.find(item => item.id === record.id), record), ...items.filter(item => item.id !== record.id)].slice(0, 20))
  }
  async function refresh() {
    if (reading.current || mutating.current) return
    reading.current = true
    const epoch = lifetime.current
    setLoading(true); setError(undefined)
    const pending = submissionRef.current
    try {
      const [nextCatalog, nextHistory, direct] = await Promise.all([platformClient.getIosDemoVideoImportCatalog(), platformClient.listIosDemoVideoImports(),
        pending?.recordId ? platformClient.getIosDemoVideoImport(pending.recordId) : Promise.resolve(undefined)])
      if (!mounted.current || epoch !== lifetime.current) return
      setCatalog(nextCatalog); setHistory(items => nextHistory.map(item => newer(items.find(existing => existing.id === item.id), item)))
      setDeviceId(value => value || nextCatalog.targets[0]?.deviceId || '')
      setVideoId(value => value || nextCatalog.videos[0]?.id || '')
      const found = direct ?? nextHistory.find(item => item.requestId === pending?.input.requestId)
      if (found) accept(found)
    } catch (e) {
      if (mounted.current && epoch === lifetime.current) { setCatalog(undefined); setError(message(e, '读取导入记录失败；请稍后刷新，不要重复上传。')) }
    } finally { if (epoch === lifetime.current) { reading.current = false; if (mounted.current) setLoading(false) } }
  }
  useEffect(() => {
    mounted.current = true; ++lifetime.current; reading.current = false; void refresh()
    return () => { mounted.current = false; ++lifetime.current }
  }, [])
  useEffect(() => {
    if (!current || settled(current)) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const id = current.id
    async function poll() {
      try {
        const next = await platformClient.getIosDemoVideoImport(id)
        if (!cancelled && mounted.current) { accept(next); if (settled(next)) return }
      } catch (e) { if (!cancelled && mounted.current) setError(message(e, '状态查询失败；请求可能仍在执行，请勿重复上传。')) }
      if (!cancelled) timer = setTimeout(() => void poll(), 1500)
    }
    timer = setTimeout(() => void poll(), 1500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [current?.id, current?.phase, current?.recoveryRequired])

  const canStart = platformClient.mode === 'real' && catalog?.enabled && !loading && !storageError && acknowledged
    && !!deviceId && !!videoId && catalog.targets.some(item => item.deviceId === deviceId) && catalog.videos.some(item => item.id === videoId)
    && !submission && !history.some(item => item.deviceId === deviceId && item.reservationHeld)
  const canRetry = platformClient.mode === 'real' && catalog?.enabled && !loading && !storageError && acknowledged && !!submission && !submission.recordId
  async function submit() {
    if (mutating.current || reading.current || !(canStart || canRetry)) return
    mutating.current = true; setSubmitting(true); setError(undefined); setNotice(undefined)
    const epoch = lifetime.current
    try {
      let pending = submissionRef.current
      if (!pending) {
        // Persist BEFORE making a mutation. No insecure/invalid UUID fallback.
        try { pending = { input: { requestId: crypto.randomUUID(), deviceId, videoArtifactId: videoId } }; persist(pending) }
        catch { setStorageError('无法保存请求凭据，未发出导入请求。请恢复浏览器存储权限后再试。'); return }
      }
      const record = await platformClient.requestIosDemoVideoImport(pending.input)
      if (mounted.current && epoch === lifetime.current) accept(record)
    } catch (e) {
      if (mounted.current && epoch === lifetime.current) {
        // Only explicit pre-admission errors allow a different submission. A
        // generic 503/network error may follow durable acceptance: keep UUID.
        if (e instanceof PlatformApiError && e.code && definitivelyRejected.has(e.code)) {
          try { persist(undefined) } catch { setStorageError('无法清除已拒绝请求的本页凭据，请先核对导入记录。') }
        }
        setError(`${message(e, '请求响应丢失')}。请先刷新记录；需要重试时只使用同一请求，不会自动重新上传。`)
      }
    } finally { if (epoch === lifetime.current) { mutating.current = false; if (mounted.current) setSubmitting(false) } }
  }
  async function upload() {
    if (!file || !catalog?.enabled || platformClient.mode !== 'real' || submission || mutating.current || reading.current) return
    if (!/\.mp4$/i.test(file.name) || file.size < 1 || file.size > catalog.maxBytes) { setError('请选择非空 MP4，大小不超过 256 MiB。'); return }
    mutating.current = true; setUploading(true); setError(undefined); setNotice(undefined)
    const epoch = lifetime.current
    try {
      const artifact = await platformClient.uploadArtifact(file, 'video')
      if (!mounted.current || epoch !== lifetime.current) return
      if (artifact.kind !== 'video' || artifact.mimeType !== 'video/mp4' || artifact.sizeBytes < 1 || artifact.sizeBytes > catalog.maxBytes) throw new Error('平台返回的素材不满足独立导入要求。')
      setCatalog(previous => previous ? { ...previous, videos: [{ id: artifact.id, name: artifact.name, byteLength: artifact.sizeBytes }, ...previous.videos.filter(item => item.id !== artifact.id)].slice(0, 100) } : previous)
      setVideoId(artifact.id); setFile(undefined); setAcknowledged(false); setNotice('素材已保存到平台，尚未传入手机。请确认目标和素材后点击“导入视频”。')
    } catch (e) { if (mounted.current && epoch === lifetime.current) setError(message(e, '素材上传失败，未发出手机导入请求。')) }
    finally { if (epoch === lifetime.current) { mutating.current = false; if (mounted.current) setUploading(false) } }
  }
  function newRequest() {
    if (mutating.current || reading.current || !current || !['completed', 'recovered'].includes(current.phase) || current.reservationHeld || current.recoveryRequired) return
    try { persist(undefined); setCurrent(undefined); setAcknowledged(false); setError(undefined); setNotice(undefined) }
    catch { setStorageError('无法更新本页凭据，未创建新的导入请求。') }
  }
  const locked = !!submission || loading || submitting || uploading || !catalog?.enabled
  const records = [...(current ? [current] : []), ...history.filter(item => item.id !== current?.id)].slice(0, 20)
  return <Card title="仅导入视频 · 已安装 Demo" extra={<Button disabled={submitting || uploading} onClick={() => void refresh()} loading={loading}>刷新目录与记录</Button>}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Paragraph>把 MP4 传入已安装 Demo 的 Documents；不重新构建、不安装或启动应用，也不执行 SDK 测试。单次限 256 MiB，不覆盖手机上的同名素材。</Typography.Paragraph>
      <Alert type="info" showIcon message="目录不是手机就绪检测" description="目标来自管理员绑定；实际导入时才核对设备、已安装应用及文件通道。需要的系统信任和安全确认仍由你在手机上完成。" />
      {storageError && <Alert type="error" showIcon message="请求凭据需要处理" description={storageError} />}
      {error && <Alert type="error" showIcon message="操作或查询未完成" description={error} />}
      {notice && <Alert type="info" showIcon message={notice} />}
      {!loading && !catalog && <Typography.Text>未取得可信 Host 目录，已禁止导入。请检查 API 后刷新。</Typography.Text>}
      {catalog && <>
        {(!catalog.enabled || platformClient.mode !== 'real') && <Alert type="warning" showIcon message="视频导入尚未启用" description="管理员尚未完成可信 Host 配置与受控部署；此页面不会用演示数据代替真实传输。" />}
        <label>目标 iPhone<select aria-label="导入目标 iPhone" disabled={locked} value={deviceId} onChange={event => { setDeviceId(event.target.value); setAcknowledged(false) }} className="ios-import-select">
          <option value="">选择已绑定的 iPhone</option>{catalog.targets.map(item => <option key={item.deviceId} value={item.deviceId}>{item.deviceId}（就绪未检测）</option>)}
        </select></label>
        <label>已登记的 MP4<select aria-label="导入视频素材" disabled={locked} value={videoId} onChange={event => { setVideoId(event.target.value); setAcknowledged(false) }} className="ios-import-select">
          <option value="">选择视频素材</option>{catalog.videos.map(item => <option key={item.id} value={item.id}>{item.name} · {(item.byteLength / 1024 / 1024).toFixed(1)} MiB</option>)}
        </select></label>
        {!catalog.videos.length && <Typography.Text type="secondary">没有符合条件的素材，可在下面先上传到平台；这一步不会操作手机。</Typography.Text>}
        <Space wrap><input aria-label="本地 MP4 素材" type="file" accept=".mp4,video/mp4" style={{ maxWidth: '100%' }} disabled={locked} onChange={event => { setFile(event.target.files?.[0]); setNotice(undefined) }} />
          <Button disabled={locked || !file} loading={uploading} onClick={() => void upload()}>上传素材到平台（不传手机）</Button></Space>
        <Checkbox checked={acknowledged} disabled={submitting || uploading || !!submission?.recordId} onChange={event => setAcknowledged(event.target.checked)}>我已退出 Demo，并暂停 Xcode、iMazing 和手机上的其他操作</Checkbox>
        <Typography.Text type="secondary">这项确认只是操作提醒，不代替 Host 检测。若 Demo 仍运行，本次导入会被阻止，不会自动结束进程。</Typography.Text>
        <Space wrap><Button type="primary" disabled={(!canStart && !canRetry) || submitting || uploading} loading={submitting} onClick={() => void submit()}>{submission && !submission.recordId ? '重试同一导入请求' : '导入视频'}</Button>
          {current && ['completed', 'recovered'].includes(current.phase) && <Button disabled={!!storageError || submitting || loading} onClick={newRequest}>新建另一笔导入</Button>}</Space>
      </>}
      {submission && !submission.recordId && <Alert type="warning" showIcon message="保留原请求编号，等待确认" description={`请求 ${submission.input.requestId}。刷新只查询记录，不会提交。响应不明确时，只能显式重试同一请求编号；不要在其他窗口另建请求。`} />}
      <Typography.Title level={5}>最近 20 笔独立导入（非测试报告）</Typography.Title>
      {!records.length && <Typography.Text type="secondary">没有可显示的导入记录。</Typography.Text>}
      {records.map(record => <Card size="small" key={record.id}><Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap><Tag color={record.phase === 'completed' ? 'blue' : record.recoveryRequired ? 'orange' : 'default'}>{phaseLabel(record)}</Tag><Typography.Text>{record.originalName}</Typography.Text></Space>
        <Typography.Text type="secondary">设备：{record.deviceId} · 记录：{record.id}</Typography.Text>
        <Typography.Text code style={{ overflowWrap: 'anywhere' }}>{record.remotePath}</Typography.Text>
        <Typography.Text type="secondary">{record.byteLength} 字节 · {record.fileVerified ? '文件回执已核验' : '尚无文件核验回执'} · {record.reservationHeld ? '仍保留平台占用' : '占用已释放'}</Typography.Text>
        {record.failureCode && <Typography.Text type="warning">错误码：{record.failureCode}。请联系管理员核查，不要手动删除锁或重新上传。</Typography.Text>}
      </Space></Card>)}
    </Space>
  </Card>
}
