import type { IosDemoVideoImportCatalog, IosDemoVideoImportRecord, CreateIosDemoVideoImport } from '../features/ios/demoVideoImportTypes'
import type { CreateIosTaskDeviceCheck, IosTaskDeviceCheck } from '../features/ios/deviceCheckTypes'
import type { CreateIosXcodeTaskPromotion, CreateIosXcodeBuild, IosXcodeBuild, CreateIosXcodePreparation, IosXcodePreparation, IosXcodeCatalog, IosXcodePreflight, IosXcodePreflightInput } from '../features/ios/xcodeTypes'
import type {
  Artifact,
  ArtifactKind,
  CreateTaskInput,
  DevicePlatform,
  DeviceProfile,
  DeviceEndpoint,
  DeviceDiscoveryCandidate,
  IosDeviceSession,
  TaskUpdateListener,
  TestPlatformClient,
  TestReport,
  TestTask,
  TaskDeletionReceipt,
  NetworkConnectionOperation,
  NetworkConnectionOperationStart,
  NetworkConnectionStateSummary,
  NetworkManagementMode,
  NetworkObservationDecision,
  ManagedObservationAdoptionStatus,
} from '../types'

import { ensureTaskCapabilities } from '../features/tasks/taskCapabilities'
import { PlatformApiError } from './errors'

const TERMINAL_STATUSES = new Set(['passed', 'failed', 'cancelled'])

interface ApiErrorBody {
  code?: string
  message?: string
}


export class HttpTestPlatformClient implements TestPlatformClient {
  getIosDemoVideoImportCatalog() { return this.request<IosDemoVideoImportCatalog>('/ios/demo-video-imports/catalog', { cache: 'no-store' }) }
  listIosDemoVideoImports() { return this.request<IosDemoVideoImportRecord[]>('/ios/demo-video-imports', { cache: 'no-store' }) }
  getIosDemoVideoImport(id: string) { return this.request<IosDemoVideoImportRecord>(`/ios/demo-video-imports/${encodeURIComponent(id)}`, { cache: 'no-store' }) }
  requestIosDemoVideoImport(input: CreateIosDemoVideoImport) {
    return this.request<IosDemoVideoImportRecord>('/ios/demo-video-imports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: input.requestId, deviceId: input.deviceId, videoArtifactId: input.videoArtifactId }) })
  }
  readonly mode = 'real' as const
  getIosTaskDeviceCheck(taskId: string) {
    return this.request<IosTaskDeviceCheck | null>(`/ios/xcode/tasks/${encodeURIComponent(taskId)}/device-check`, { cache: 'no-store' })
  }
  requestIosTaskDeviceCheck(taskId: string, input: CreateIosTaskDeviceCheck) {
    return this.request<IosTaskDeviceCheck>(`/ios/xcode/tasks/${encodeURIComponent(taskId)}/device-check`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: input.requestId }),
    })
  }


  constructor(private readonly apiBaseUrl: string) {}

  promoteIosXcodeBuild(preparationId: string, buildId: string, input: CreateIosXcodeTaskPromotion) {
    return this.request<TestTask>(`/ios/xcode/preparations/${encodeURIComponent(preparationId)}/builds/${encodeURIComponent(buildId)}/task`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  }
  requestIosXcodeBuild(preparationId: string, input: CreateIosXcodeBuild) {
    return this.request<IosXcodeBuild>(`/ios/xcode/preparations/${encodeURIComponent(preparationId)}/builds`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  }
  getIosXcodeBuild(preparationId: string, buildId: string) {
    return this.request<IosXcodeBuild>(`/ios/xcode/preparations/${encodeURIComponent(preparationId)}/builds/${encodeURIComponent(buildId)}`)
  }
  cancelIosXcodeBuild(preparationId: string, buildId: string) {
    return this.request<IosXcodeBuild>(`/ios/xcode/preparations/${encodeURIComponent(preparationId)}/builds/${encodeURIComponent(buildId)}/cancel`, { method: 'POST' })
  }

  createIosXcodePreparation(input: CreateIosXcodePreparation) {
    return this.request<IosXcodePreparation>('/ios/xcode/preparations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  }

  listIosXcodePreparations() { return this.request<IosXcodePreparation[]>('/ios/xcode/preparations') }

  cancelIosXcodePreparation(id: string) {
    return this.request<IosXcodePreparation>(`/ios/xcode/preparations/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
  }

  getIosXcodeCatalog() {
    return this.request<IosXcodeCatalog>('/ios/xcode/catalog')
  }

  preflightIosXcode(input: IosXcodePreflightInput) {
    return this.request<IosXcodePreflight>('/ios/xcode/preflight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    })
  }

  private platformQuery(platform?: DevicePlatform) {
    return platform && platform !== 'android' ? `?platform=${platform}` : ''
  }

  listDevices(platform?: DevicePlatform) {
    return this.request<DeviceProfile[]>(`/devices${this.platformQuery(platform)}`)
  }

  refreshDevices(platform?: DevicePlatform) {
    return this.request<DeviceProfile[]>(`/devices/refresh${this.platformQuery(platform)}`, { method: 'POST' })
  }

  discoverDevices(platform?: DevicePlatform) {
    return this.request<DeviceDiscoveryCandidate[]>(`/devices/discover${this.platformQuery(platform)}`, { method: 'POST' })
  }

  discoverNetworkDevices() {
    return this.request<DeviceDiscoveryCandidate[]>('/devices/network/discover', { method: 'POST' })
  }

  listNetworkObservationDecisions() {
    return this.request<NetworkObservationDecision[]>('/devices/network/observation-decisions')
  }

  getManagedObservationAdoptionStatus() {
    return this.request<ManagedObservationAdoptionStatus>('/devices/network/managed-adoption-status')
  }

  recoverNetworkConnection(deviceId: string) {
    return this.request<DeviceEndpoint>(`/devices/${deviceId}/network/recover`, { method: 'POST' })
  }

  connectNetworkDevice(deviceId: string, host: string, port: number) {
    return this.request<DeviceEndpoint>(`/devices/${deviceId}/endpoints/network`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host, port }),
    })
  }

  disconnectNetworkDevice(deviceId: string, endpointId: string) {
    return this.request<DeviceEndpoint>(`/devices/${deviceId}/endpoints/network/${endpointId}/disconnect`, { method: 'POST' })
  }

  refreshNetworkDevice(deviceId: string, endpointId: string) {
    return this.request<DeviceEndpoint>(`/devices/${deviceId}/endpoints/network/${endpointId}/refresh`, { method: 'POST' })
  }

  removeNetworkDevice(deviceId: string, endpointId: string) {
    return this.request<void>(`/devices/${deviceId}/endpoints/network/${endpointId}`, { method: 'DELETE' })
  }

  setNetworkManagementMode(deviceId: string, mode: NetworkManagementMode) {
    return this.request<NetworkConnectionStateSummary>(`/devices/${deviceId}/network-management`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
  }

  startNetworkConnectionOperation() {
    // Send an explicit empty JSON object so Fastify does not interpret a JSON
    // content type with an empty body as FST_ERR_CTP_EMPTY_JSON_BODY.
    return this.request<NetworkConnectionOperationStart>('/devices/network/connect-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  }

  getNetworkConnectionOperation(operationId: string) {
    return this.request<NetworkConnectionOperation>(`/devices/network/connect-operations/${encodeURIComponent(operationId)}`)
  }

  cancelNetworkConnectionOperation(operationId: string) {
    return this.request<NetworkConnectionOperation>(`/devices/network/connect-operations/${encodeURIComponent(operationId)}/cancel`, { method: 'POST' })
  }

  registerDevice(serial: string, platform?: DevicePlatform) {
    return this.request<DeviceProfile>('/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serial, platform: platform ?? 'android' }),
    })
  }

  installIosApp(deviceId: string, artifactId: string) {
    return this.request<IosDeviceSession>(`/devices/${encodeURIComponent(deviceId)}/ios/app/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactId }),
    })
  }

  launchIosApp(deviceId: string, bundleId: string) {
    return this.request<IosDeviceSession>(`/devices/${encodeURIComponent(deviceId)}/ios/app/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundleId }),
    })
  }

  listIosSessions(deviceId: string) {
    return this.request<IosDeviceSession[]>(`/devices/${encodeURIComponent(deviceId)}/ios/sessions`)
  }

  iosEvidenceUrl(deviceId: string, sessionId: string, file: 'syslog.txt' | 'screenshot.png' | 'operation.json') {
    return `${this.apiBaseUrl}/devices/${encodeURIComponent(deviceId)}/ios/sessions/${encodeURIComponent(sessionId)}/${file}`
  }

  async uploadArtifact(file: File, kind: ArtifactKind) {
    const body = new FormData()
    body.append('file', file, file.name)

    return this.request<Artifact>(`/artifacts?kind=${kind}`, {
      method: 'POST',
      body,
    })
  }

  async createTask(input: CreateTaskInput) {
    const task = await this.request<TestTask>('/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return ensureTaskCapabilities(task)
  }

  async listTasks() {
    const tasks = await this.request<TestTask[]>('/tasks')
    return tasks.map(ensureTaskCapabilities)
  }

  async getTask(taskId: string) {
    try {
      const task = await this.request<TestTask>(`/tasks/${taskId}`)
      return ensureTaskCapabilities(task)
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 404) return undefined
      throw error
    }
  }

  subscribeTask(taskId: string, listener: TaskUpdateListener) {
    let stopped = false
    let timer: number | undefined

    const poll = async () => {
      try {
        const task = await this.getTask(taskId)
        if (stopped || !task) return
        listener(task)
        if (TERMINAL_STATUSES.has(task.status)) return
      } catch (error) {
        console.error('轮询任务失败', error)
      }

      if (!stopped) timer = window.setTimeout(poll, 1000)
    }

    timer = window.setTimeout(poll, 1000)

    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }

  async getReport(taskId: string) {
    try {
      const report = await this.request<TestReport>(`/tasks/${taskId}/report`)
      return ensureTaskCapabilities(report)
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 404) return undefined
      throw error
    }
  }

  async cancelTask(taskId: string) {
    await this.request(`/tasks/${taskId}/cancel`, { method: 'POST' })
  }

  deleteTask(taskId: string) {
    return this.request<TaskDeletionReceipt>(`/tasks/${taskId}`, { method: 'DELETE' })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.apiBaseUrl}${path}`, init)
    if (!response.ok) {
      let body: ApiErrorBody = {}
      try {
        body = (await response.json()) as ApiErrorBody
      } catch {
        // 非 JSON 错误仍由统一错误对象处理。
      }
      throw new PlatformApiError(
        body.message || `请求失败（HTTP ${response.status}）`,
        body.code,
        response.status,
      )
    }

    if (response.status === 204) return undefined as T
    const data = (await response.json()) as T
    return this.normalizeUrls(data)
  }

  private normalizeUrls<T>(value: T): T {
    const baseOrigin = this.apiBaseUrl.startsWith('http')
      ? new URL(this.apiBaseUrl).origin
      : ''

    const visit = (candidate: unknown): unknown => {
      if (Array.isArray(candidate)) return candidate.map(visit)
      if (!candidate || typeof candidate !== 'object') return candidate

      return Object.fromEntries(
        Object.entries(candidate).map(([key, item]) => {
          if (
            (key === 'previewUrl' || key === 'downloadUrl' || key === 'logcatUrl' || key === 'screenshotUrl') &&
            typeof item === 'string' &&
            item.startsWith('/') &&
            baseOrigin
          ) {
            return [key, `${baseOrigin}${item}`]
          }
          return [key, visit(item)]
        }),
      )
    }

    return visit(value) as T
  }
}
