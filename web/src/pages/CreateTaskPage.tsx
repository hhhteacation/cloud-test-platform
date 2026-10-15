import { CheckCircleFilled, PlayCircleOutlined } from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  List,
  Row,
  Segmented,
  Tag,
  Typography,
  message,
  Upload,
} from 'antd'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { DeviceMatrixSelector } from '../components/task/DeviceMatrixSelector'
import { ApkSelector } from '../components/task/ApkSelector'
import { SubmitProgress } from '../components/task/SubmitProgress'
import { VideoSelector, type SelectedVideo } from '../components/task/VideoSelector'
import { runPath } from '../navigation/platformNavigation'
import { isRealPlatform, platformClient } from '../platform/client'
import { PlatformApiError } from '../platform/errors'
import type { Artifact, TaskConnectionMode } from '../types'
import { usePlatformDevices } from '../platform/usePlatformData'
import {
  TEST_NOTES,
  createTaskWithUploads,
  getDefaultDeviceIds,
  getSelectableDevices,
  validateCreateTaskForm,
} from '../features/tasks/createTaskModel'
import { MAX_TASK_INPUT_VIDEO_BYTES, MAX_TASK_VIDEOS, validateUploadFile } from '../utils/uploadValidation'

export function CreateTaskPage({ fixedPlatform }: { fixedPlatform?: 'android' | 'ios' } = {}) {
  const navigate = useNavigate()
  const [targetPlatform, setTargetPlatform] = useState<'android' | 'ios'>(fixedPlatform ?? 'android')
  const { devices, loading: devicesLoading, error: devicesError } = usePlatformDevices(false, targetPlatform)
  const [form] = Form.useForm<{ name: string }>()
  const [apkFile, setApkFile] = useState<File>()
  const [uploadedApk, setUploadedApk] = useState<Artifact>()
  const [selectedVideos, setSelectedVideos] = useState<SelectedVideo[]>([])
  const selectedVideosRef = useRef<SelectedVideo[]>([])
  const [deviceIds, setDeviceIds] = useState<string[]>([])
  const [connectionMode, setConnectionMode] = useState<TaskConnectionMode>('auto')
  const [submitting, setSubmitting] = useState(false)
  const [submitStep, setSubmitStep] = useState(-1)
  const [submitError, setSubmitError] = useState<string>()
  const [apkValidationError, setApkValidationError] = useState<string>()
  const initializedDefaultDevices = useRef(false)

  const switchTargetPlatform = (next: 'android' | 'ios') => {
    if (next === targetPlatform) return
    setTargetPlatform(next)
    setApkFile(undefined)
    setUploadedApk(undefined)
    setDeviceIds([])
    setApkValidationError(undefined)
    setSubmitError(undefined)
    initializedDefaultDevices.current = false
  }

  useEffect(() => {
    if (!devices.length || initializedDefaultDevices.current) return
    initializedDefaultDevices.current = true
    setDeviceIds(getDefaultDeviceIds(devices, platformClient.mode, targetPlatform))
  }, [devices, targetPlatform])

  useEffect(() => {
    selectedVideosRef.current = selectedVideos
  }, [selectedVideos])

  useEffect(() => () => {
    for (const video of selectedVideosRef.current) URL.revokeObjectURL(video.previewUrl)
  }, [])

  const selectableDevices = getSelectableDevices(devices, platformClient.mode, targetPlatform)

  const selectApk = (file: File) => {
    const error = validateUploadFile(file, targetPlatform === 'ios' ? 'ipa' : 'apk')
    if (error) {
      message.error(error)
      return Upload.LIST_IGNORE
    }
    setSubmitError(undefined)
    setApkValidationError(undefined)
    setUploadedApk(undefined)
    setApkFile(file)
    return false
  }

  const selectVideo = (file: File) => {
    const error = validateUploadFile(file, 'video')
    if (error) {
      message.error(error)
      return Upload.LIST_IGNORE
    }
    setSubmitError(undefined)
    setSelectedVideos((current) => {
      if (current.length >= MAX_TASK_VIDEOS) {
        message.error(`单任务最多允许 ${MAX_TASK_VIDEOS} 条视频`)
        return current
      }
      const key = videoKey(file)
      if (current.some((item) => item.key === key)) {
        message.error(`视频 ${file.name} 已经在任务列表中`)
        return current
      }
      const totalBytes = current.reduce((total, item) => total + item.file.size, 0) + file.size
      if (totalBytes > MAX_TASK_INPUT_VIDEO_BYTES) {
        message.error('单任务输入视频总量不能超过 10 GB')
        return current
      }
      return [...current, { key, file, previewUrl: URL.createObjectURL(file) }]
    })
    return false
  }

  const removeVideo = (index: number) => {
    setSelectedVideos((current) => {
      const removed = current[index]
      if (!removed) return current
      URL.revokeObjectURL(removed.previewUrl)
      return current.filter((_, candidateIndex) => candidateIndex !== index)
    })
  }

  const moveVideo = (index: number, direction: -1 | 1) => {
    setSelectedVideos((current) => {
      const target = index + direction
      if (target < 0 || target >= current.length) return current
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const handleSubmit = async ({ name }: { name: string }) => {
    setSubmitError(undefined)
    setApkValidationError(undefined)

    const validationError = validateCreateTaskForm({
      apkFile,
      videoFiles: selectedVideos.map((video) => video.file),
      deviceIds,
      devices,
      devicesLoading,
      devicesError,
      connectionMode,
      platformMode: platformClient.mode,
      targetPlatform,
    })
    if (validationError) return showSubmitError(validationError, setSubmitError)

    // validateCreateTaskForm 已确保 APK 和至少一个视频存在。
    const selectedApk = apkFile
    const videoFiles = selectedVideos.map((video) => video.file)
    if (!selectedApk || !videoFiles.length) return

    setSubmitting(true)
    try {
      const task = await createTaskWithUploads(
        platformClient,
        { name, apkFile: selectedApk, videoFiles, deviceIds, connectionMode, targetPlatform },
        { onStep: setSubmitStep, onApkUploaded: setUploadedApk },
      )
      message.success(isRealPlatform
        ? (targetPlatform === 'ios' ? '真实 iOS 测试任务已创建' : '真实 ADB 测试任务已创建')
        : 'Mock 测试任务已创建')
      navigate(runPath(task) ?? `/execution/${encodeURIComponent(task.id)}`)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '创建任务失败'
      setSubmitError(errorMessage)
      if (
        error instanceof PlatformApiError &&
        (error.code === 'INVALID_TEST_APK' || error.code === 'UNSUPPORTED_APK_PROTOCOL')
      ) {
        setApkValidationError(errorMessage)
      }
      message.error({ content: errorMessage, duration: 6 })
      setSubmitStep(-1)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="page">
      <PageHeading realMode={isRealPlatform} targetPlatform={targetPlatform} />

      {!isRealPlatform && (
        <Alert
          className="mode-alert"
          type="warning"
          showIcon
          message="当前显式启用了浏览器 Mock 演示模式"
          description="Mock 不会连接数据库或真机。请移除 VITE_PLATFORM_MODE=mock，并使用 pnpm dev 同时启动前端和 Fastify 后端。"
        />
      )}
      {devicesError && <Alert type="error" showIcon message="设备列表加载失败" description={devicesError} />}

      <Form
        form={form}
        layout="vertical"
        initialValues={{ name: 'APK + MP4 Android 多真机兼容性测试' }}
        onFinish={handleSubmit}
      >
        <Row gutter={20}>
          <Col span={15}>
            <Card title="测试配置" className="form-card">
              {!fixedPlatform && <Form.Item label="目标平台">
                <Segmented
                  block
                  value={targetPlatform}
                  disabled={submitting}
                  onChange={(value) => switchTargetPlatform(value as 'android' | 'ios')}
                  options={[
                    { value: 'android', label: 'Android 兼容测试' },
                    { value: 'ios', label: 'iOS 兼容测试' },
                  ]}
                />
              </Form.Item>}
              <Form.Item name="name" label="任务名称" rules={[{ required: true, message: '请输入任务名称' }]}>
                <Input size="large" maxLength={120} />
              </Form.Item>
              <Form.Item label="测试范围">
                <Alert
                  message="SDK 视频处理兼容性"
                  description="安装 APK、传输输入视频、执行真实 SDK、验证并回收 output.mp4 与 result.json。"
                  type="info"
                  showIcon
                />
              </Form.Item>
              {isRealPlatform && (
                <Form.Item label="Logcat 采集说明">
                  <Alert
                    message="每台设备执行前会清空该设备的全部 Logcat 缓冲区"
                    description="平台会为每个设备执行独立保存全量 Logcat，并且只停止本次执行创建的采集进程。清空不会停止 IDE 或其他工具的 Logcat 进程，但会删除同一设备上尚未保存的历史日志。"
                    type="warning"
                    showIcon
                  />
                </Form.Item>
              )}
              <Form.Item label={targetPlatform === 'ios' ? '测试应用（IPA）' : '测试应用（APK）'} required>
                <ApkSelector
                  file={apkFile}
                  artifact={uploadedApk}
                  disabled={submitting}
                  targetPlatform={targetPlatform}
                  onSelect={selectApk}
                  onRemove={() => {
                    setApkFile(undefined)
                    setUploadedApk(undefined)
                    setApkValidationError(undefined)
                  }}
                />
                {apkValidationError && (
                  <Alert
                    className="field-error-alert"
                    type="error"
                    showIcon
                    message="APK 协议校验未通过"
                    description={apkValidationError}
                  />
                )}
              </Form.Item>
              <Form.Item label="输入视频（MP4）" required>
                <VideoSelector
                  videos={selectedVideos}
                  disabled={submitting}
                  onSelect={selectVideo}
                  onRemove={removeVideo}
                  onMove={moveVideo}
                />
              </Form.Item>
            </Card>
          </Col>
          <Col span={9}>
            {targetPlatform === 'ios' ? (
              <Card title="连接方式" className="form-card">
                <Alert
                  message="iOS 通过数据线直连宿主 Mac"
                  description="任务执行时自动覆盖安装 IPA、推送视频到应用沙盒、启动处理并回收产物；无需选择连接方式。"
                  type="info"
                  showIcon
                />
              </Card>
            ) : (
              <Card title="连接方式" className="form-card">
              <Segmented
                block
                value={connectionMode}
                disabled={submitting}
                onChange={(value) => setConnectionMode(value as TaskConnectionMode)}
                options={[
                  { value: 'auto', label: '自动选择' },
                  { value: 'usb', label: '仅数据线' },
                  { value: 'network', label: '仅联网' },
                ]}
              />
              <Typography.Paragraph type="secondary" className="connection-mode-help">
                {connectionMode === 'auto' ? '优先使用 USB；USB 不可用时使用联网连接。' : connectionMode === 'usb' ? '任务只使用已授权且在线的 USB 连接。' : '任务只使用已连接的联网 ADB Endpoint。'}
              </Typography.Paragraph>
              </Card>
            )}
            <DeviceMatrixSelector
              devices={selectableDevices}
              selectedIds={deviceIds}
              connectionMode={connectionMode}
              loading={devicesLoading}
              disabled={submitting}
              realMode={isRealPlatform}
              targetPlatform={targetPlatform}
              onChange={setDeviceIds}
              note="同一 APK 和有序视频列表会发送到所有选中设备；不同设备可并行执行，同一设备按列表顺序逐条执行。"
            />
            <Card title="测试说明" className="form-card">
              <List
                size="small"
                dataSource={[...TEST_NOTES]}
                renderItem={(item) => <List.Item><CheckCircleFilled className="list-check" />{item}</List.Item>}
              />
            </Card>
          </Col>
        </Row>

        {submitting && <SubmitProgress current={submitStep} />}
        {submitError && (
          <Alert
            className="submit-error-alert"
            type="error"
            showIcon
            message="测试任务未创建"
            description={submitError}
            closable
            onClose={() => setSubmitError(undefined)}
          />
        )}

        <div className="form-actions">
          <Button disabled={submitting} onClick={() => navigate(`/${targetPlatform}/runs`)}>取消</Button>
          <Button type="primary" htmlType="submit" loading={submitting} icon={<PlayCircleOutlined />} size="large">
            {submitting ? '正在提交…' : '开始测试'}
          </Button>
        </div>
      </Form>
    </div>
  )
}

function PageHeading({ realMode, targetPlatform }: { realMode: boolean; targetPlatform: 'android' | 'ios' }) {
  return (
    <div className="page-heading">
      <div>
        <Typography.Title level={2}>新建 {targetPlatform === 'ios' ? 'iOS' : 'Android'} 兼容测试</Typography.Title>
        <Typography.Text type="secondary">
          上传 {targetPlatform === 'ios' ? 'IPA' : 'APK'} 和多条有序 MP4，启动多台 {targetPlatform === 'ios' ? 'iOS' : 'Android'} 真机的视频处理兼容性测试。
        </Typography.Text>
      </div>
      <Tag color={realMode ? 'green' : 'blue'}>{realMode ? 'ADB 真机模式' : 'MVP · Mock 模式'}</Tag>
    </div>
  )
}


function videoKey(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}`
}

function showSubmitError(errorMessage: string, setError: (message: string) => void) {
  setError(errorMessage)
  message.error({ content: errorMessage, duration: 5 })
}
