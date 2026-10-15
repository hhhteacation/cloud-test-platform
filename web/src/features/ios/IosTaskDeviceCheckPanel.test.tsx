/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TestTask } from '../../types'
import type { IosTaskDeviceCheck } from './deviceCheckTypes'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = element => originalComputedStyle(element)
const { client } = vi.hoisted(() => ({ client: { getIosTaskDeviceCheck: vi.fn(), requestIosTaskDeviceCheck: vi.fn() } }))
vi.mock('../../platform/client', () => ({ platformClient: client }))
import { IosTaskDeviceCheckPanel } from './IosTaskDeviceCheckPanel'

let root: Root, container: HTMLDivElement
const record = (overrides: Partial<IosTaskDeviceCheck> = {}): IosTaskDeviceCheck => ({
  id: 'check-one', taskId: 'task-one', deviceId: 'iphone', status: 'observed', createdAt: '2026-10-13T00:00:00.000Z',
  reservationHeld: false, recoveryRequired: false, executionEnabled: false, installAuthorized: false,
  unknownChecks: ['screen_lock', 'application_identity_and_protocol', 'developer_trust', 'afc_access', 'exclusive_ownership_and_idle'],
  observation: { status: 'prerequisites_observed', observedAt: '2026-10-13T00:00:00.000Z', blockers: [], appInstalled: true }, ...overrides,
})
const text = () => container.textContent ?? ''
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.includes(label))!
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }
async function render(taskId = 'task-one', taskStatus: TestTask['status'] = 'awaiting_gates') {
  await act(async () => { root.render(<IosTaskDeviceCheckPanel key={taskId} taskId={taskId} taskStatus={taskStatus} />); await flush() })
}
async function click(label: string) { await act(async () => { button(label).click(); await flush() }) }
beforeEach(() => {
  vi.resetAllMocks(); client.getIosTaskDeviceCheck.mockResolvedValue(null); client.requestIosTaskDeviceCheck.mockResolvedValue(record())
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers() })

describe('formal task device observation, no execution authorization', () => {
  it('entering and refreshing reads history only, preserves explicit unknowns and disabled start', async () => {
    await render(); await click('刷新检查记录')
    expect(client.getIosTaskDeviceCheck).toHaveBeenCalledTimes(2)
    expect(client.requestIosTaskDeviceCheck).not.toHaveBeenCalled()
    expect(text()).toContain('尚无设备检查记录'); expect(text()).toContain('开发者信任')
    expect(text()).toContain('Demo 文件传输通道'); expect(text()).toContain('统一设备排他与空闲确认')
    expect(button('开始测试').disabled).toBe(true)
  })
  it('only the explicit button sends one UUID, observed/installed is not device-ready or a passed test', async () => {
    await render(); await click('检查设备前置条件')
    expect(client.requestIosTaskDeviceCheck).toHaveBeenCalledTimes(1)
    const [id, input] = client.requestIosTaskDeviceCheck.mock.calls[0]
    expect(id).toBe('task-one'); expect(Object.keys(input)).toEqual(['requestId'])
    expect(input.requestId).toMatch(/^[a-f0-9-]{36}$/)
    expect(text()).toContain('基础条件已观测（不等于可执行）'); expect(text()).toContain('尚未验证产物身份与协议')
    expect(text()).toContain('不计入测试通过率'); expect(button('开始测试').disabled).toBe(true)
  })
  it('lost POST responses retry the same UUID rather than creating duplicate queries', async () => {
    client.requestIosTaskDeviceCheck.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(record())
    await render(); await click('检查设备前置条件')
    expect(text()).toContain('回复失败不代表未开始或设备空闲')
    await click('重试同一检查请求')
    expect(client.requestIosTaskDeviceCheck.mock.calls[1]).toEqual(client.requestIosTaskDeviceCheck.mock.calls[0])
    expect(text()).toContain('基础条件已观测')
  })
  it('polls only GET for an active reservation and never auto re-POSTs', async () => {
    vi.useFakeTimers()
    client.requestIosTaskDeviceCheck.mockResolvedValue(record({ status: 'checking', reservationHeld: true, observation: undefined }))
    await render(); await click('检查设备前置条件')
    expect(button('检查设备前置条件').disabled).toBe(true)
    client.getIosTaskDeviceCheck.mockResolvedValue(record())
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); await flush() })
    expect(text()).toContain('基础条件已观测'); expect(client.requestIosTaskDeviceCheck).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); await flush() })
    expect(client.getIosTaskDeviceCheck).toHaveBeenCalledTimes(2)
  })
  it('expired/restarted reservations need recovery, not automatic takeover or empty-device inference', async () => {
    vi.useFakeTimers(); client.getIosTaskDeviceCheck.mockResolvedValue(record({ status: 'checking', reservationHeld: true, recoveryRequired: true, observation: undefined }))
    await render(); expect(text()).toContain('检查预约待恢复'); expect(button('检查设备前置条件').disabled).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); await flush() })
    expect(client.getIosTaskDeviceCheck).toHaveBeenCalledTimes(1); expect(client.requestIosTaskDeviceCheck).not.toHaveBeenCalled()
  })
  it('poll read failures stop automatic polling but do not mark the reservation released', async () => {
    vi.useFakeTimers(); client.getIosTaskDeviceCheck.mockResolvedValueOnce(record({ status: 'checking', reservationHeld: true, observation: undefined })).mockRejectedValue(new Error('read failed'))
    await render(); await act(async () => { await vi.advanceTimersByTimeAsync(2000); await flush() })
    expect(text()).toContain('已停止自动刷新'); expect(text()).toContain('检查预约仍持有')
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); await flush() })
    expect(client.getIosTaskDeviceCheck).toHaveBeenCalledTimes(2); expect(button('检查设备前置条件').disabled).toBe(true)
  })
  it('does not query cancelled tasks even while showing pending history', async () => {
    vi.useFakeTimers(); client.getIosTaskDeviceCheck.mockResolvedValue(record({ status: 'checking', reservationHeld: true, observation: undefined }))
    await render('task-one', 'cancelled'); await act(async () => { await vi.advanceTimersByTimeAsync(5000); await flush() })
    expect(client.getIosTaskDeviceCheck).toHaveBeenCalledTimes(1); expect(button('检查设备前置条件').disabled).toBe(true)
    expect(client.requestIosTaskDeviceCheck).not.toHaveBeenCalled()
  })
  it('ignores late responses after route/task replacement', async () => {
    let resolve!: (value: IosTaskDeviceCheck) => void
    client.requestIosTaskDeviceCheck.mockImplementation(() => new Promise(r => { resolve = r }))
    await render(); await click('检查设备前置条件'); await render('task-two')
    await act(async () => { resolve(record()); await flush() })
    expect(text()).not.toContain('check-one'); expect(text()).toContain('尚无设备检查记录')
  })
  it.each(['identity', 'authority'] as const)('rejects wrong-task or forged permission responses: %s', async kind => {
    const value = record()
    if (kind === 'identity') value.taskId = 'other'
    else Object.assign(value, { executionEnabled: true })
    client.getIosTaskDeviceCheck.mockResolvedValue(value); await render()
    expect(text()).toContain('检查记录身份或权限异常'); expect(text()).not.toContain('基础条件已观测')
    expect(button('开始测试').disabled).toBe(true)
  })
  it('translates a missing App blocker without pretending to install it', async () => {
    client.getIosTaskDeviceCheck.mockResolvedValue(record({ status: 'blocked', observation: { status: 'app_missing', observedAt: '2026-10-13T00:00:00.000Z', appInstalled: false, blockers: ['DEMO_APP_NOT_INSTALLED'] } }))
    await render(); expect(text()).toContain('未检测到目标 Demo（本检查不会安装）')
    expect(button('开始测试').disabled).toBe(true)
  })
  it('separates video-only conditions from build/install/SDK conditions without enabling device actions', async () => {
    await render()
    expect(text()).toContain('仅传视频进已安装 Demo')
    expect(text()).toContain('不构建、不启动、不执行 SDK')
    expect(text()).toContain('不以重新构建、重新签名、DDI、开发通信隧道或 SDK 测试协议为准入条件')
    expect(text()).toContain('完整自动测试 · 构建')
    expect(text()).toContain('真实上传入口尚未开放')
    expect(text()).toContain('Documents 根目录')
    expect(client.requestIosTaskDeviceCheck).not.toHaveBeenCalled()
    expect(button('开始测试').disabled).toBe(true)
  })
  it('does not treat a historical observed App as current file-write permission', async () => {
    client.getIosTaskDeviceCheck.mockResolvedValue(record())
    await render()
    expect(text()).toContain('基础条件已观测（不等于可执行）')
    expect(text()).toContain('都不等于当前可写入')
    expect(text()).toContain('具体系统授权按签名和启动方式判断')
    expect(text()).toContain('不表示 SDK 测试通过')
    expect(client.requestIosTaskDeviceCheck).not.toHaveBeenCalled()
    expect(button('开始测试').disabled).toBe(true)
  })

})
