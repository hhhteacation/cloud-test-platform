/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IosXcodePreparation, IosXcodeCatalog, IosXcodePreflight } from './xcodeTypes'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = element => originalComputedStyle(element)
const { client } = vi.hoisted(() => ({ client: { createIosXcodePreparation: vi.fn(), getIosXcodeCatalog: vi.fn(), preflightIosXcode: vi.fn(), createTask: vi.fn(), installIosApp: vi.fn(), launchIosApp: vi.fn() } }))
vi.mock('../../platform/client', () => ({ platformClient: client }))
// Test selection behaviour through accessible native controls; route tests retain real Ant Design.
vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd')
  return { ...actual, Select: (props: { 'aria-label': string; mode?: string; value?: string | string[]; options: { value: string; label: string; disabled?: boolean }[]; onChange: (value: string | string[]) => void }) => <select aria-label={props['aria-label']} multiple={props.mode === 'multiple'} value={props.value ?? ''} onChange={event => props.onChange(props.mode === 'multiple' ? [...event.target.selectedOptions].map(option => option.value) : event.target.value)}>
    {props.mode !== 'multiple' && <option value="">请选择</option>}{props.options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </select> }
})
import { IosXcodeConfiguration } from './IosXcodeConfiguration'

let root: Root
let container: HTMLDivElement
const catalog = (): IosXcodeCatalog => ({
  executionEnabled: false, blockers: [{ code: 'XCODE_SIGNED_BUILD_REQUIRED', message: '需另行申请审批签名构建并验收产物' }],
  templates: [{ id: 'demo', name: 'VideoStabilizerDemo', version: 'v1', integrity: 'verified', snapshotSha256: 'a'.repeat(64), scheme: 'ImageRefinerDemo', configuration: 'Debug', bundleId: 'com.example.demo', protocolId: 'manifest-v1', sdk: { name: 'SDK.framework', version: '2.0.12', sha256: 'b'.repeat(64) }, resources: { count: 5, sha256: 'c'.repeat(64) } }],
  videos: [{ id: 'video-1', name: 'first.mp4', sizeBytes: 7, sha256: 'd'.repeat(64) }, { id: 'video-2', name: 'second.mp4', sizeBytes: 8, sha256: 'e'.repeat(64) }],
  devices: [{ id: 'iphone', name: 'iPhone', osVersion: '18', readiness: 'unknown' }],
})
const checked = (): IosXcodePreflight => ({ configurationValid: true, executionEnabled: false, checkedAt: '2026-10-12T00:00:00Z', specificationSha256: 'f'.repeat(64), specification: {} as IosXcodePreflight['specification'], blockers: catalog().blockers })
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.includes(label))!
const text = () => container.textContent ?? ''
async function render() { await act(async () => { root.render(<MemoryRouter><IosXcodeConfiguration /></MemoryRouter>); await Promise.resolve() }) }
async function select(label: string, values: string[]) {
  const element = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
  await act(async () => { for (const option of element.options) option.selected = values.includes(option.value); element.dispatchEvent(new Event('change', { bubbles: true })) })
}
async function choose() { await select('目标 iPhone', ['iphone']); await select('测试视频', ['video-1', 'video-2']) }
async function click(label: string) { await act(async () => { button(label).click(); await Promise.resolve() }) }
beforeEach(() => {
  vi.resetAllMocks(); client.getIosXcodeCatalog.mockResolvedValue(catalog()); client.preflightIosXcode.mockResolvedValue(checked())
  client.createIosXcodePreparation.mockResolvedValue({ id: 'ios-preparation-one', requestId: 'request-one', status: 'awaiting_execution_gates', executionEnabled: false,
    signingAuthorized: false, installAuthorized: false, specificationSha256: checked().specificationSha256, specification: checked().specification, blockers: checked().blockers,
    createdAt: '2026-10-12T00:00:00Z', updatedAt: '2026-10-12T00:00:00Z', events: [] } satisfies IosXcodePreparation)
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

describe('iOS Xcode real configuration page', () => {
  it('loads registered templates and fixed SDK/resources without invoking a device or task operation', async () => {
    await render()
    expect(client.getIosXcodeCatalog).toHaveBeenCalledOnce()
    expect(text()).toContain('ImageRefinerDemo / Debug'); expect(text()).toContain('2.0.12'); expect(text()).toContain('5 个资源文件')
    expect(text()).toContain('就绪状态未检测'); expect(button('开始测试').disabled).toBe(true)
    expect(client.createTask).not.toHaveBeenCalled(); expect(client.installIosApp).not.toHaveBeenCalled(); expect(client.launchIosApp).not.toHaveBeenCalled()
    expect(button('校验测试配置').disabled).toBe(true)
  })
  it('checks selected configuration IDs and never labels the check as a completed test', async () => {
    await render(); await choose(); await click('校验测试配置')
    expect(client.preflightIosXcode).toHaveBeenCalledWith({ templateId: 'demo', templateVersion: 'v1', deviceId: 'iphone', videoArtifactIds: ['video-1', 'video-2'] })
    expect(text()).toContain('配置校验通过，尚未执行测试'); expect(text()).toContain('未生成最终执行 manifest'); expect(text()).toContain('f'.repeat(64))
    expect(button('开始测试').disabled).toBe(true); expect(client.createTask).not.toHaveBeenCalled()
  })
  it('clears a successful check when selected inputs change', async () => {
    await render(); await choose(); await click('校验测试配置')
    await select('测试视频', ['video-2'])
    expect(text()).not.toContain('配置校验通过'); expect(text()).not.toContain('f'.repeat(64))
  })
  it('ignores an older check after a selection change', async () => {
    let resolve: (value: IosXcodePreflight) => void = () => {}
    client.preflightIosXcode.mockImplementation(() => new Promise<IosXcodePreflight>(done => { resolve = done }))
    await render(); await choose(); await click('校验测试配置'); await select('测试视频', ['video-2'])
    await act(async () => resolve(checked()))
    expect(text()).not.toContain('配置校验通过')
  })
  it('reports loading failures, supports retry and never invents demo data', async () => {
    client.getIosXcodeCatalog.mockRejectedValueOnce(new Error('API unavailable'))
    await render()
    expect(text()).toContain('工程配置加载失败'); expect(text()).toContain('API unavailable'); expect(container.querySelector('select')).toBeNull()
    await click('刷新工程与素材'); expect(text()).toContain('VideoStabilizerDemo'); expect(text()).not.toContain('API unavailable')
  })
  it('makes missing templates, video uploads and registered devices actionable', async () => {
    client.getIosXcodeCatalog.mockResolvedValue({ ...catalog(), templates: [], videos: [], devices: [] })
    await render()
    expect(text()).toContain('尚无登记模板'); expect(text()).toContain('没有已上传的视频'); expect(text()).toContain('管理 iOS 设备')
    expect(button('校验测试配置').disabled).toBe(true)
    expect(container.querySelector('a[href="/resources/videos"]')).not.toBeNull()
    expect(container.querySelector('a[href="/devices/ios"]')).not.toBeNull()
  })
  it('disables altered or unavailable templates', async () => {
    const data = catalog(); data.templates[0].integrity = 'unavailable'; data.templates[0].unavailableReason = 'Snapshot changed'
    client.getIosXcodeCatalog.mockResolvedValue(data); await render(); await choose()
    expect(container.querySelector<HTMLOptionElement>('option[value="demo"]')?.disabled).toBe(true)
    expect(text()).toContain('Snapshot changed'); expect(button('校验测试配置').disabled).toBe(true)
  })
  it('shows server validation errors without keeping a previous successful result', async () => {
    await render(); await choose(); await click('校验测试配置')
    client.preflightIosXcode.mockRejectedValueOnce(new Error('视频哈希不一致'))
    await click('校验测试配置')
    expect(text()).toContain('配置校验失败'); expect(text()).toContain('视频哈希不一致'); expect(text()).not.toContain('配置校验通过')
  })
  it('clears selection and checks when catalog is refreshed', async () => {
    await render(); await choose(); await click('校验测试配置'); await click('刷新工程与素材')
    expect(text()).not.toContain('配置校验通过'); expect(button('校验测试配置').disabled).toBe(true)
    expect(client.getIosXcodeCatalog).toHaveBeenCalledTimes(2)
  })
  it('does not auto-select a template when multiple verified versions exist', async () => {
    const data = catalog(); data.templates.push({ ...data.templates[0], id: 'demo-other' })
    client.getIosXcodeCatalog.mockResolvedValue(data); await render(); await choose()
    expect(button('校验测试配置').disabled).toBe(true)
    await select('可信工程模板', ['demo-other']); expect(button('校验测试配置').disabled).toBe(false)
  })
  it('requires current preflight before creating a durable preparation, never calls createTask or device commands', async () => {
    await render(); await choose()
    expect(button('创建准备记录').disabled).toBe(true)
    await click('校验测试配置'); await click('创建准备记录')
    expect(client.createIosXcodePreparation).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'demo', templateVersion: 'v1', deviceId: 'iphone', videoArtifactIds: ['video-1', 'video-2'], expectedSpecificationSha256: 'f'.repeat(64), requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) }))
    expect(text()).toContain('准备记录已保存，尚未开始测试'); expect(text()).toContain('ios-preparation-one')
    expect(button('开始测试').disabled).toBe(true); expect(button('创建准备记录').disabled).toBe(true)
    expect(client.createTask).not.toHaveBeenCalled(); expect(client.installIosApp).not.toHaveBeenCalled(); expect(client.launchIosApp).not.toHaveBeenCalled()
    expect(container.querySelector('a[href="/ios/history"]')).not.toBeNull()
  })
  it('retains the same request identity on an ambiguous network failure and retry', async () => {
    client.createIosXcodePreparation.mockRejectedValueOnce(new Error('response lost'))
    await render(); await choose(); await click('校验测试配置'); await click('创建准备记录')
    const first = client.createIosXcodePreparation.mock.calls[0][0]
    expect(text()).toContain('准备记录提交失败'); expect(text()).toContain('核对服务器是否已保存')
    await click('创建准备记录')
    expect(client.createIosXcodePreparation.mock.calls[1][0]).toEqual(first)
    expect(text()).toContain('准备记录已保存')
  })
  it('does not submit twice while a previous preparation request is pending', async () => {
    let resolve: (value: IosXcodePreparation) => void = () => {}
    client.createIosXcodePreparation.mockImplementation(() => new Promise<IosXcodePreparation>(done => { resolve = done }))
    await render(); await choose(); await click('校验测试配置'); await click('创建准备记录'); await click('创建准备记录')
    expect(client.createIosXcodePreparation).toHaveBeenCalledOnce()
    expect(button('刷新工程与素材').disabled).toBe(true)
    await act(async () => resolve({ id: 'saved' } as IosXcodePreparation))
    expect(text()).toContain('准备记录已保存')
  })
  it('invalidates the saved receipt and submission identity when inputs change', async () => {
    await render(); await choose(); await click('校验测试配置'); await click('创建准备记录')
    const first = client.createIosXcodePreparation.mock.calls[0][0]
    await select('测试视频', ['video-2'])
    expect(text()).not.toContain('准备记录已保存'); expect(button('创建准备记录').disabled).toBe(true)
    await click('校验测试配置'); await click('创建准备记录')
    expect(client.createIosXcodePreparation.mock.calls[1][0].requestId).not.toBe(first.requestId)
  })
  it('does not attach an older preparation response to a changed selection', async () => {
    let resolve: (value: IosXcodePreparation) => void = () => {}
    client.createIosXcodePreparation.mockImplementation(() => new Promise<IosXcodePreparation>(done => { resolve = done }))
    await render(); await choose(); await click('校验测试配置'); await click('创建准备记录')
    await select('测试视频', ['video-2'])
    await act(async () => resolve({ id: 'older' } as IosXcodePreparation))
    expect(text()).not.toContain('准备记录已保存'); expect(text()).not.toContain('older')
  })

})
