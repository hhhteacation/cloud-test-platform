/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IosXcodeBuild, IosXcodePreparation } from './xcodeTypes'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = element => originalComputedStyle(element)
const { client } = vi.hoisted(() => ({ client: { listIosXcodePreparations: vi.fn(), cancelIosXcodePreparation: vi.fn(), requestIosXcodeBuild: vi.fn(), getIosXcodeBuild: vi.fn(), cancelIosXcodeBuild: vi.fn(), promoteIosXcodeBuild: vi.fn() } }))
vi.mock('../../platform/client', () => ({ platformClient: client }))
import { IosXcodePreparations } from './IosXcodePreparations'
let root: Root, container: HTMLDivElement
const record = (): IosXcodePreparation => ({
  id: 'prep-one', requestId: 'request-one', status: 'awaiting_execution_gates', executionEnabled: false, signingAuthorized: false, installAuthorized: false,
  specificationSha256: 'a'.repeat(64), specification: { schemaVersion: 1, preparationMode: 'xcode_project', template: { id: 'demo', version: 'v1', snapshotSha256: 'b'.repeat(64) },
    build: { scheme: 'Demo', configuration: 'Debug', bundleId: 'com.example.demo' }, sdk: { name: 'SDK.framework', version: 'v1', sha256: 'c'.repeat(64) }, resources: { count: 0, sha256: 'd'.repeat(64) }, protocolId: 'manifest-v1', deviceId: 'iphone', videos: [{ artifactId: 'video', sha256: 'e'.repeat(64), sizeBytes: 20 }] },
  blockers: [{ code: 'BUILD_REQUIRED', message: '需要签名构建' }], createdAt: '2026-10-12T00:00:00Z', updatedAt: '2026-10-12T00:00:00Z',
  events: [{ sequence: 1, type: 'configuration_accepted', createdAt: '2026-10-12T00:00:00Z' }],
})
const text = () => container.textContent ?? ''
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.includes(label))!
async function render() { await act(async () => { root.render(<IosXcodePreparations />); await Promise.resolve() }) }
async function click(label: string) { await act(async () => { button(label).click(); await Promise.resolve() }) }
beforeEach(() => {
  vi.resetAllMocks(); client.listIosXcodePreparations.mockResolvedValue([record()])
  client.cancelIosXcodePreparation.mockResolvedValue({ ...record(), status: 'cancelled', events: [...record().events, { sequence: 2, type: 'preparation_cancelled', createdAt: '2026-10-12T00:01:00Z' }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers() })
describe('durable Xcode preparation history, separate from test results', () => {
  it('labels pending records as not run and shows immutable configuration, blockers and events', async () => {
    await render(); expect(text()).toContain('等待执行门禁（未运行）'); expect(text()).toContain('非测试结果')
    expect(text()).toContain('prep-one'); expect(text()).toContain('需要签名构建'); expect(text()).toContain('配置接纳并保存')
    expect(text()).toContain('不计入测试通过率'); expect(text()).toContain('刷新记录不会重新检测手机')
  })
  it('cancels only through the preparation interface, then shows terminal cancellation and its event', async () => {
    await render(); await click('取消准备')
    expect(client.cancelIosXcodePreparation).toHaveBeenCalledWith('prep-one')
    expect(text()).toContain('已取消准备'); expect(text()).toContain('准备已取消')
    expect(button('取消准备')).toBeUndefined()
  })
  it('retains server state on cancel failure rather than pretending cancellation succeeded', async () => {
    client.cancelIosXcodePreparation.mockRejectedValueOnce(new Error('cancel response lost'))
    await render(); await click('取消准备')
    expect(text()).toContain('cancel response lost'); expect(text()).toContain('等待执行门禁（未运行）'); expect(text()).not.toContain('已取消准备')
    await click('刷新准备记录'); expect(client.listIosXcodePreparations).toHaveBeenCalledTimes(2)
  })
  it('shows read failure, supports refresh and never substitutes mock records', async () => {
    client.listIosXcodePreparations.mockRejectedValueOnce(new Error('API unavailable'))
    await render(); expect(text()).toContain('API unavailable'); expect(text()).not.toContain('prep-one')
    await click('刷新准备记录'); expect(text()).toContain('prep-one'); expect(text()).not.toContain('API unavailable')
  })
  it('ignores a stale list response arriving after confirmed cancellation', async () => {
    await render()
    let resolve: (value: IosXcodePreparation[]) => void = () => {}
    client.listIosXcodePreparations.mockImplementationOnce(() => new Promise<IosXcodePreparation[]>(done => { resolve = done }))
    await click('刷新准备记录'); await click('取消准备')
    await act(async () => resolve([record()]))
    expect(text()).toContain('已取消准备'); expect(text()).not.toContain('等待执行门禁（未运行）')
  })
})

const buildRecord = (status: IosXcodeBuild['status'] = 'queued'): IosXcodeBuild => ({
  id: 'build-one', preparationId: 'prep-one', requestId: 'request-build', specificationSha256: 'a'.repeat(64),
  status, createdAt: '2026-10-12T00:00:00Z', updatedAt: '2026-10-12T00:00:00Z',
  executionEnabled: false, installAuthorized: false, events: [],
  ...(status === 'accepted' ? { productSha256: 'f'.repeat(64), bundleId: 'com.example.demo' } : {}),
  ...(status === 'blocked' ? { failureCode: 'SIGNING_BUILD_APPROVAL_EXPIRED' } : {}),
})
const configured = (build?: IosXcodeBuild) => client.listIosXcodePreparations.mockResolvedValue([{ ...record(), buildConfigured: true, latestBuild: build }])
const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(2000) }) }
describe('platform build controls, not a start-test substitute', () => {
  it('disables builds until administrator configuration is present', async () => {
    await render(); expect(button('申请签名构建').disabled).toBe(true)
    expect(text()).toContain('管理员尚未配置平台签名构建审批')
    await click('申请签名构建'); expect(client.requestIosXcodeBuild).not.toHaveBeenCalled()
  })
  it('submits only a fresh UUID and immutable digest and displays a durable build, never a test pass', async () => {
    configured(); client.requestIosXcodeBuild.mockResolvedValue(buildRecord())
    await render(); await click('申请签名构建')
    expect(client.requestIosXcodeBuild).toHaveBeenCalledWith('prep-one', {
      requestId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i), expectedSpecificationSha256: 'a'.repeat(64),
    })
    expect(text()).toContain('等待构建'); expect(text()).toContain('build-one')
    expect(button('申请签名构建').disabled).toBe(true); expect(button('开始测试')).toBeUndefined()
  })
  it('polls queued -> running -> accepted and stops polling after final evidence', async () => {
    vi.useFakeTimers(); configured(); client.requestIosXcodeBuild.mockResolvedValue(buildRecord())
    client.getIosXcodeBuild.mockResolvedValueOnce(buildRecord('running')).mockResolvedValueOnce(buildRecord('accepted'))
    await render(); await click('申请签名构建'); await tick()
    expect(text()).toContain('签名构建中'); await tick()
    expect(text()).toContain('签名产物已验收（未安装、未测试）'); expect(text()).toContain('f'.repeat(64))
    await tick(); expect(client.getIosXcodeBuild).toHaveBeenCalledTimes(2)
    expect(button('申请签名构建').disabled).toBe(true)
  })
  it('restores active history and never creates another build just by opening the page', async () => {
    vi.useFakeTimers(); configured(buildRecord('running')); client.getIosXcodeBuild.mockResolvedValue(buildRecord('running'))
    await render(); await tick()
    expect(client.getIosXcodeBuild).toHaveBeenCalledWith('prep-one', 'build-one')
    expect(client.requestIosXcodeBuild).not.toHaveBeenCalled()
  })
  it('shows unconfirmed cancellation until the server confirms process completion', async () => {
    vi.useFakeTimers(); configured(buildRecord('running'))
    client.cancelIosXcodeBuild.mockResolvedValue(buildRecord('cancel_requested')); client.getIosXcodeBuild.mockResolvedValue(buildRecord('cancelled'))
    await render(); await click('取消构建')
    expect(client.cancelIosXcodeBuild).toHaveBeenCalledWith('prep-one', 'build-one')
    expect(text()).toContain('正在取消构建（停止尚未确认）'); expect(text()).not.toContain('构建已取消')
    expect(button('取消构建').disabled).toBe(true); await tick(); expect(text()).toContain('构建已取消')
  })
  it('replays the same UUID after a lost POST response and an unchanged history refresh', async () => {
    configured(); client.requestIosXcodeBuild.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce(buildRecord())
    await render(); await click('申请签名构建'); expect(text()).toContain('response lost')
    const first = client.requestIosXcodeBuild.mock.calls[0][1]
    await click('刷新准备记录'); await click('申请签名构建')
    expect(client.requestIosXcodeBuild.mock.calls[1][1]).toEqual(first)
  })
  it('uses a new request only for an explicit retry of a confirmed blocked build', async () => {
    configured(); client.requestIosXcodeBuild.mockResolvedValueOnce(buildRecord('blocked')).mockResolvedValueOnce(buildRecord())
    await render(); await click('申请签名构建')
    expect(text()).toContain('SIGNING_BUILD_APPROVAL_EXPIRED'); await click('重新申请签名构建')
    expect(client.requestIosXcodeBuild.mock.calls[0][1].requestId).not.toBe(client.requestIosXcodeBuild.mock.calls[1][1].requestId)
  })
  it('retains active state on cancellation failure without claiming a stop', async () => {
    configured(buildRecord('running')); client.cancelIosXcodeBuild.mockRejectedValue(new Error('cancel response lost'))
    await render(); await click('取消构建')
    expect(text()).toContain('cancel response lost'); expect(text()).toContain('签名构建中'); expect(text()).not.toContain('构建已取消')
  })
  it('prevents overlapping polls and actions, then allows a manual status refresh after read failure', async () => {
    vi.useFakeTimers(); configured(buildRecord('running'))
    let reject!: (reason: Error) => void
    client.getIosXcodeBuild.mockImplementationOnce(() => new Promise<IosXcodeBuild>((_, fail) => { reject = fail }))
    await render(); await tick(); await tick()
    expect(client.getIosXcodeBuild).toHaveBeenCalledTimes(1); expect(button('取消构建').disabled).toBe(true)
    await act(async () => reject(new Error('read failed')))
    expect(text()).toContain('read failed'); client.getIosXcodeBuild.mockResolvedValue(buildRecord('accepted'))
    await click('刷新构建状态'); expect(text()).toContain('签名产物已验收（未安装、未测试）')
  })
  it('ignores a stale accepted response after preparation cancellation refreshes the authority', async () => {
    configured(buildRecord('running')); let resolve!: (value: IosXcodeBuild) => void
    client.getIosXcodeBuild.mockImplementationOnce(() => new Promise<IosXcodeBuild>(done => { resolve = done }))
    client.cancelIosXcodePreparation.mockResolvedValue({ ...record(), status: 'cancelled', buildConfigured: true, latestBuild: buildRecord('cancel_requested') })
    await render(); await click('刷新构建状态'); await click('取消准备')
    await act(async () => resolve(buildRecord('accepted')))
    expect(text()).toContain('已取消准备'); expect(text()).toContain('停止尚未确认'); expect(text()).not.toContain('签名产物已验收')
    expect(button('申请签名构建')).toBeUndefined()
  })
  it('does not poll or start builds after unmount, even if a pending submission resolves late', async () => {
    vi.useFakeTimers(); configured(); let resolve!: (value: IosXcodeBuild) => void
    client.requestIosXcodeBuild.mockImplementationOnce(() => new Promise<IosXcodeBuild>(done => { resolve = done }))
    await render(); await click('申请签名构建'); await act(async () => root.render(null))
    await act(async () => resolve(buildRecord())); await tick()
    expect(client.getIosXcodeBuild).not.toHaveBeenCalled(); expect(text()).toBe('')
  })
})

describe('accepted build promotion controls, explicit held formal task', () => {
  const ready = (overrides: Partial<IosXcodePreparation> = {}) => client.listIosXcodePreparations.mockResolvedValue([{ ...record(), buildConfigured: true, promotionAvailable: true, latestBuild: buildRecord('accepted'), ...overrides }])
  it('registers only immutable digests and UUID, displays the formal task without claiming an SDK pass', async () => {
    ready(); const created = vi.fn(); client.promoteIosXcodeBuild.mockResolvedValue({ id: 'task-one', status: 'awaiting_gates' })
    await act(async () => root.render(<IosXcodePreparations onTaskCreated={created} />))
    await click('登记正式任务')
    expect(client.promoteIosXcodeBuild).toHaveBeenCalledWith('prep-one', 'build-one', {
      requestId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i),
      expectedSpecificationSha256: 'a'.repeat(64), expectedProductSha256: 'f'.repeat(64),
    })
    expect(created).toHaveBeenCalledTimes(1); expect(text()).toContain('已关联正式任务：task-one'); expect(text()).toContain('不代表测试已执行')
    expect(container.querySelector('a[href="/ios/runs/task-one"]')).not.toBeNull()
    expect(button('登记正式任务')).toBeUndefined(); expect(client.requestIosXcodeBuild).not.toHaveBeenCalled()
  })
  it('disables promotion without server configuration or after preparation cancellation', async () => {
    ready({ promotionAvailable: false }); await render(); expect(button('登记正式任务').disabled).toBe(true)
    await click('登记正式任务'); expect(client.promoteIosXcodeBuild).not.toHaveBeenCalled()
    ready({ status: 'cancelled' }); await click('刷新准备记录'); expect(button('登记正式任务').disabled).toBe(true)
  })
  it('replays the same UUID after a lost response and unchanged refresh, never invents a task', async () => {
    ready(); client.promoteIosXcodeBuild.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ id: 'task-one', status: 'awaiting_gates' })
    await render(); await click('登记正式任务'); expect(text()).toContain('response lost'); expect(text()).not.toContain('已关联正式任务')
    const first = client.promoteIosXcodeBuild.mock.calls[0][2]
    await click('刷新准备记录'); await click('登记正式任务')
    expect(client.promoteIosXcodeBuild.mock.calls[1][2]).toEqual(first); expect(text()).toContain('task-one')
  })
  it('uses the server-owned task link after reopening, without creating another task', async () => {
    ready({ promotedTaskId: 'task-existing' }); await render()
    expect(text()).toContain('task-existing'); expect(button('登记正式任务')).toBeUndefined()
    expect(client.promoteIosXcodeBuild).not.toHaveBeenCalled()
  })
  it('prevents double clicks and discards stale completion after preparation cancellation', async () => {
    ready(); let resolve!: (value: unknown) => void
    const created = vi.fn(); client.promoteIosXcodeBuild.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    client.cancelIosXcodePreparation.mockResolvedValue({ ...record(), status: 'cancelled', promotionAvailable: true, latestBuild: buildRecord('accepted') })
    await act(async () => root.render(<IosXcodePreparations onTaskCreated={created} />))
    await click('登记正式任务'); await click('登记正式任务'); expect(client.promoteIosXcodeBuild).toHaveBeenCalledTimes(1)
    await click('取消准备'); await act(async () => resolve({ id: 'late-task', status: 'awaiting_gates' }))
    expect(text()).not.toContain('late-task'); expect(created).not.toHaveBeenCalled(); expect(button('登记正式任务').disabled).toBe(true)
  })
  it('ignores completion after unmount', async () => {
    ready(); let resolve!: (value: unknown) => void; const created = vi.fn()
    client.promoteIosXcodeBuild.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await act(async () => root.render(<IosXcodePreparations onTaskCreated={created} />))
    await click('登记正式任务'); await act(async () => root.render(null)); await act(async () => resolve({ id: 'late-task' }))
    expect(created).not.toHaveBeenCalled(); expect(text()).toBe('')
  })
})
