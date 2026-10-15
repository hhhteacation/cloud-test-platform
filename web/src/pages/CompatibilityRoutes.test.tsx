/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestReport, TestTask } from '../types'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
// jsdom has no pseudo-element layout; retain computed style for actual elements.
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = (element) => originalComputedStyle(element)
const { client, taskData, devicesData } = vi.hoisted(() => ({
  client: { mode: 'real', getIosDemoVideoImportCatalog: vi.fn(), listIosDemoVideoImports: vi.fn(), getIosDemoVideoImport: vi.fn(), requestIosDemoVideoImport: vi.fn(), getIosTaskDeviceCheck: vi.fn(), requestIosTaskDeviceCheck: vi.fn(), listIosXcodePreparations: vi.fn(), cancelIosXcodePreparation: vi.fn(), createIosXcodePreparation: vi.fn(), getIosXcodeCatalog: vi.fn(), preflightIosXcode: vi.fn(), getTask: vi.fn(), getReport: vi.fn(), listDevices: vi.fn(), subscribeTask: vi.fn(), createTask: vi.fn(), uploadArtifact: vi.fn(), cancelTask: vi.fn() },
  taskData: { tasks: [] as TestTask[], loading: false, error: undefined as string | undefined, reload: vi.fn() },
  devicesData: { devices: [], loading: false, error: undefined },
}))
vi.mock('../platform/client', () => ({ platformClient: client, isRealPlatform: true }))
vi.mock('../platform/usePlatformData', () => ({ usePlatformTasks: () => taskData, usePlatformDevices: () => devicesData }))
vi.mock('../layouts/AppLayout', async () => { const { Outlet } = await import('react-router-dom'); return { AppLayout: () => <Outlet /> } })
vi.mock('./OverviewPage', () => ({ OverviewPage: () => <div>WORKBENCH</div> }))
vi.mock('./DevicesPage', () => ({ DevicesPage: () => <div>ANDROID DEVICES</div> }))
vi.mock('./IosDevicesPage', () => ({ IosDevicesPage: () => <div>IOS DEVICES</div> }))
vi.mock('../components/execution/DeviceRunDetails', () => ({ DeviceRunDetails: () => null }))
vi.mock('../components/execution/DeviceRunList', () => ({ DeviceRunList: () => null }))
vi.mock('../components/execution/ExecutionOverview', () => ({ ExecutionOverview: ({ task }: { task: TestTask }) => <div>{task.name}</div> }))
vi.mock('../components/execution/PhaseCard', () => ({ PhaseCard: () => null }))
vi.mock('../components/report/DeviceResultMatrix', () => ({ DeviceResultMatrix: () => null }))
vi.mock('../components/report/DeviceRunDetailDrawer', () => ({ DeviceRunDetailDrawer: () => null }))
vi.mock('../components/report/MultiVideoComparison', () => ({ MultiVideoComparison: () => null }))
import App from '../App'

const asset = { id: 'v1', kind: 'video' as const, name: 'input.mp4', sizeBytes: 2048, mimeType: 'video/mp4' }
function task(id: string, platform: TestTask['platform'], status: TestTask['status'] = 'running'): TestTask {
  return { id, platform, name: `TASK-${id}`, asset, deviceIds: [], status, progress: 20, createdAt: '2026-10-10T00:00:00Z', runs: {}, capabilities: { canCancel: false, canDelete: false } }
}
let root: Root
let container: HTMLDivElement
let navigate: ReturnType<typeof useNavigate>
function Location() {
  const location = useLocation()
  navigate = useNavigate()
  return <output data-testid="location">{location.pathname}{location.search}{location.hash}</output>
}
const path = () => container.querySelector('output')?.textContent
const text = () => container.textContent ?? ''
async function render(entry: string) {
  await act(async () => { root.render(<MemoryRouter initialEntries={[entry]}><App /><Location /></MemoryRouter>); await Promise.resolve() })
}
async function go(destination: string | number) {
  await act(async () => { if (typeof destination === 'number') navigate(destination); else navigate(destination); await Promise.resolve() })
}
beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  client.getIosDemoVideoImportCatalog.mockResolvedValue({ enabled: false, reason: 'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', maxBytes: 268435456, targets: [], videos: [] })
  client.listIosDemoVideoImports.mockResolvedValue([])
  client.getIosTaskDeviceCheck.mockResolvedValue(null)
  client.listIosXcodePreparations.mockResolvedValue([])
  client.getIosXcodeCatalog.mockResolvedValue({ templates: [], videos: [], devices: [], executionEnabled: false, blockers: [] })
  client.getTask.mockResolvedValue(undefined)
  client.getReport.mockResolvedValue(undefined)
  client.listDevices.mockResolvedValue([])
  client.subscribeTask.mockReturnValue(() => {})
  taskData.tasks = [task('android-active', 'android'), task('ios-active', 'ios', 'queued'), task('android-done', 'android', 'passed'), task('ios-done', 'ios', 'failed')]
  taskData.error = undefined
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

describe('compatibility routes and real page boundaries', () => {
  it('offers standalone video import only inside the iOS configuration page, default disabled', async () => {
    await render('/ios/runs/new')
    const label = [...container.querySelectorAll('.ant-segmented-item-label')].find(item => item.textContent?.includes('仅导入视频'))!
    expect(label).toBeDefined()
    await act(async () => { (label as HTMLElement).click(); await Promise.resolve() })
    expect(text()).toContain('视频导入尚未启用')
    expect(client.getIosDemoVideoImportCatalog).toHaveBeenCalledOnce()
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
    await go('/android/runs/new')
    expect(text()).not.toContain('仅导入视频')
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it.each(['android', 'ios'] as const)('%s run console contains only its active tasks', async (platform) => {
    await render(`/${platform}/runs`)
    expect(text()).toContain(`TASK-${platform}-active`)
    expect(text()).not.toContain(`TASK-${platform}-done`)
    expect(text()).not.toContain(platform === 'ios' ? 'TASK-android' : 'TASK-ios')
  })
  it.each(['android', 'ios'] as const)('%s history contains only its recorded tasks', async (platform) => {
    await render(`/${platform}/history`)
    expect(text()).toContain(`TASK-${platform}-active`)
    expect(text()).toContain(`TASK-${platform}-done`)
    expect(text()).not.toContain(platform === 'ios' ? 'TASK-android' : 'TASK-ios')
  })
  it('shows held engineering tasks separately from the execution queue and excludes them from reports', async () => {
    taskData.tasks.push({ ...task('ios-held', 'ios', 'awaiting_gates'), executionMode: 'xcode_project', progress: 0 })
    await render('/ios/runs')
    const pending = [...container.querySelectorAll('.ant-card')].find(card => card.textContent?.includes('等待执行门禁（未运行）'))
    const active = [...container.querySelectorAll('.ant-card')].find(card => card.textContent?.includes('当前运行'))
    expect(pending?.textContent).toContain('TASK-ios-held')
    expect(active?.textContent).not.toContain('TASK-ios-held')
    expect(active?.textContent).toContain('TASK-ios-active')
    await go('/android/runs'); expect(text()).not.toContain('TASK-ios-held')
    await go('/ios/history'); expect(text()).toContain('TASK-ios-held')
    await go('/reports'); expect(text()).not.toContain('TASK-ios-held')
    expect(client.createTask).not.toHaveBeenCalled()
  })
  it('opens a held engineering task with a no-execution explanation, cancellation and no start control', async () => {
    const held: TestTask = { ...task('ios-held', 'ios', 'awaiting_gates'), executionMode: 'xcode_project', progress: 0,
      capabilities: { canCancel: true, canDelete: false },
      executionGate: { code: 'IOS_EXECUTION_GATES_PENDING', message: '未排队、未安装、未测试。' } }
    client.getTask.mockResolvedValue(held)
    client.cancelTask.mockResolvedValue({ ...held, status: 'cancelled', capabilities: { canCancel: false, canDelete: true } })
    await render('/ios/runs/ios-held')
    expect(text()).toContain('工程正式任务等待执行门禁（未运行）')
    expect(text()).toContain('尚未进入设备执行')
    expect(text()).toContain('未排队、未安装、未测试')
    expect([...container.querySelectorAll('button')].filter(button => button.textContent?.includes('开始测试')).every(button => button.disabled)).toBe(true)
    const cancel = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('取消任务'))!
    await act(async () => cancel.click())
    expect(client.cancelTask).toHaveBeenCalledWith('ios-held')
    expect(client.createTask).not.toHaveBeenCalled()
  })
  it('migrates legacy query filters and applies them to history', async () => {
    await render('/tasks?platform=ios&status=failed&search=done#results')
    expect(path()).toBe('/ios/history?status=failed&search=done#results')
    expect(text()).toContain('TASK-ios-done'); expect(text()).not.toContain('TASK-ios-active')
  })
  it('restores independent pages on forward/back navigation', async () => {
    await render('/android/runs'); await go('/ios/runs'); expect(text()).toContain('iOS 运行台')
    await go(-1); expect(path()).toBe('/android/runs'); expect(text()).not.toContain('TASK-ios-active')
    await go(1); expect(path()).toBe('/ios/runs'); expect(text()).not.toContain('TASK-android-active')
  })
  it('keeps Android creation fixed and without IPA / Xcode controls', async () => {
    await render('/android/runs/new')
    expect(text()).toContain('APK'); expect(text()).not.toContain('IPA'); expect(text()).not.toContain('Xcode')
    expect(container.querySelector('input[type="file"][accept^=".apk"]')).not.toBeNull()
    expect(container.querySelector('input[type="file"][accept^=".ipa"]')).toBeNull()
  })
  it('presents only gated iOS modes with no side effects', async () => {
    await render('/ios/runs/new')
    expect(text()).toContain('IPA 安装包'); expect(text()).toContain('可信 Xcode 工程'); expect(text()).toContain('尚未开放执行')
    expect(text()).not.toContain('APK'); expect(text()).not.toContain('ADB')
    expect(container.querySelector('input[type="file"]')).toBeNull()
    const label = [...container.querySelectorAll('label')].find((element) => element.textContent?.includes('可信 Xcode 工程'))!
    await act(async () => label.click())
    expect(text()).toContain('隔离构建并签名 .app')
    expect(client.createTask).not.toHaveBeenCalled(); expect(client.uploadArtifact).not.toHaveBeenCalled()
  })
  it.each([['/create?platform=ios', '/ios/runs/new'], ['/devices?platform=ios', '/devices/ios'], ['/create', '/android/runs/new'], ['/platform/ios', '/ios/runs']])('migrates %s to %s', async (entry, expected) => {
    await render(entry); expect(path()).toBe(expected)
  })
  it('rejects invalid legacy context rather than selecting Android', async () => {
    await render('/tasks?platform=bad'); expect(path()).toBe('/tasks?platform=bad'); expect(text()).toContain('平台参数无效')
  })
  it('keeps the actual task visible when optional device lookup fails', async () => {
    client.getTask.mockResolvedValue(task('ios-observed', 'ios'))
    client.listDevices.mockRejectedValue(new Error('device service unavailable'))
    await render('/ios/runs/ios-observed')
    expect(text()).toContain('TASK-ios-observed')
    expect(text()).toContain('设备信息加载失败')
    expect(text()).not.toContain('任务不存在')
  })
  it('does not let an older failed fetch override a newer task event', async () => {
    let rejectFetch!: (error: Error) => void
    client.getTask.mockReturnValue(new Promise((_, reject) => { rejectFetch = reject }))
    client.subscribeTask.mockImplementation((_id, onTask) => {
      onTask(task('ios-event', 'ios'))
      return () => {}
    })
    await render('/ios/runs/ios-event')
    expect(text()).toContain('TASK-ios-event')
    await act(async () => { rejectFetch(new Error('stale failure')); await Promise.resolve() })
    expect(text()).toContain('TASK-ios-event')
    expect(text()).not.toContain('任务加载失败')
    client.subscribeTask.mockReturnValue(() => {})
  })
  it('resolves legacy task platform from the actual record, preserving query/hash', async () => {
    client.getTask.mockResolvedValue(task('ios-active', 'ios'))
    await render('/execution/ios-active?tab=logs#evidence')
    expect(path()).toBe('/ios/runs/ios-active?tab=logs#evidence')
  })
  it.each([undefined, task('unknown', 'harmonyos')])('does not guess the platform of missing/unknown legacy task', async (value) => {
    client.getTask.mockResolvedValue(value); await render('/execution/unknown')
    expect(path()).toBe('/execution/unknown'); expect(text()).toContain(value ? '无法确认任务平台' : '任务不存在')
  })
  it('distinguishes legacy fetch failure and supports retry', async () => {
    client.getTask.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    await render('/execution/id'); expect(text()).toContain('任务加载失败：offline')
    const retry = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('重新加载'))!
    await act(async () => retry.click()); expect(text()).toContain('任务不存在')
  })
  it('corrects a detail link with the wrong platform', async () => {
    client.getTask.mockResolvedValue(task('ios-active', 'ios'))
    await render('/android/runs/ios-active?tab=logs#evidence')
    expect(path()).toBe('/ios/runs/ios-active?tab=logs#evidence')
  })
  it('does not call load errors nonexistent tasks', async () => {
    client.getTask.mockRejectedValue(new Error('offline')); await render('/android/runs/id')
    expect(text()).toContain('任务加载失败'); expect(text()).toContain('offline'); expect(text()).not.toContain('任务不存在')
  })
  it('keeps stale detail responses from replacing a different task', async () => {
    let resolveOld: (task: TestTask) => void = () => {}
    client.getTask.mockImplementationOnce(() => new Promise<TestTask>((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce(task('new', 'ios'))
    await render('/ios/runs/old'); await go('/ios/runs/new-record')
    await act(async () => resolveOld(task('old', 'android')))
    expect(path()).toBe('/ios/runs/new-record'); expect(text()).toContain('TASK-new'); expect(text()).not.toContain('TASK-old')
  })
  it('keeps settings and unknown routes from falling through to the workbench', async () => {
    await render('/settings'); expect(path()).toBe('/settings'); expect(text()).toContain('尚未开放')
    await go('/unknown'); expect(path()).toBe('/unknown'); expect(text()).toContain('页面未找到'); expect(text()).not.toContain('WORKBENCH')
  })
  it('provides an independent report directory with both platforms', async () => {
    await render('/reports'); expect(text()).toContain('TASK-android-done'); expect(text()).toContain('TASK-ios-done'); expect(text()).not.toContain('TASK-ios-active')
  })
  it('labels iOS report accurately even when optional device lookup fails', async () => {
    const report: TestReport = { ...task('ios-done', 'ios', 'failed'), conclusion: 'blocked', generatedAt: '2026-10-10T00:00:00Z' }
    client.getReport.mockResolvedValue(report); client.listDevices.mockRejectedValue(new Error('device offline'))
    await render('/reports/ios-done')
    expect(text()).toContain('iOS 兼容性测试报告'); expect(text()).toContain('执行受阻'); expect(text()).toContain('设备信息加载失败')
    expect(text()).not.toContain('Android 兼容性测试报告'); expect(text()).not.toContain('等待设备 / 环境')
    const back = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('返回执行详情'))!
    await act(async () => back.click()); expect(path()).toBe('/ios/runs/ios-done')
  })
  it('does not misrepresent failed report fetch as absence', async () => {
    client.getReport.mockRejectedValue(new Error('report offline')); await render('/reports/id')
    expect(text()).toContain('报告加载失败'); expect(text()).not.toContain('报告不存在')
  })
})
