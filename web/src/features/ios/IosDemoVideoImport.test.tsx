/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformApiError } from '../../platform/errors'
import type { IosDemoVideoImportCatalog, IosDemoVideoImportRecord } from './demoVideoImportTypes'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = element => originalComputedStyle(element)
const { client } = vi.hoisted(() => ({ client: {
  mode: 'real', getIosDemoVideoImportCatalog: vi.fn(), listIosDemoVideoImports: vi.fn(), getIosDemoVideoImport: vi.fn(), requestIosDemoVideoImport: vi.fn(),
  uploadArtifact: vi.fn(), createTask: vi.fn(), installIosApp: vi.fn(), launchIosApp: vi.fn(),
} }))
vi.mock('../../platform/client', () => ({ platformClient: client }))
import { IosDemoVideoImport } from './IosDemoVideoImport'
const storageKey = 'compat-platform.ios-demo-import.pending.v1'
const requestId = 'eb187627-e3ae-4095-9658-2e0c67f22554'
const id = '43a7010c-19f2-44d4-b7a4-fba987f08772'
const catalog = (): IosDemoVideoImportCatalog => ({ enabled: true, maxBytes: 268435456, targets: [{ deviceId: 'iphone' }], videos: [{ id: 'video', name: 'sample.mp4', byteLength: 20 }, { id: 'video2', name: 'second.mp4', byteLength: 30 }] })
function record(phase: IosDemoVideoImportRecord['phase'] = 'reserved', request = requestId): IosDemoVideoImportRecord {
  return { id, requestId: request, deviceId: 'iphone', artifactId: 'video', originalName: 'sample.mp4', remotePath: `Documents/compat-upload-${id}.mp4`,
    byteLength: 20, sha256: 'a'.repeat(64), phase, createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z', deadlineAt: '2026-10-14T00:05:00.000Z',
    reservationHeld: !['completed', 'recovered'].includes(phase), recoveryRequired: phase === 'recovery_required', fileVerified: phase === 'completed' || phase === 'verified' || phase === 'releasing',
    events: [{ sequence: phase === 'reserved' ? 1 : phase === 'completed' ? 6 : 3, phase, createdAt: '2026-10-14T00:00:00.000Z' }] }
}
let root: Root, container: HTMLDivElement
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.includes(label))!
const text = () => container.textContent ?? ''
const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
async function render() { await act(async () => { root.render(<IosDemoVideoImport />); await Promise.resolve() }) }
async function click(label: string) { await act(async () => { button(label).click(); await Promise.resolve() }) }
async function acknowledge() { await act(async () => { checkbox().click() }) }
async function select(value: string) { const element = container.querySelector<HTMLSelectElement>('select[aria-label="导入视频素材"]')!; await act(async () => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })) }) }
async function chooseFile(file: File) { const element = container.querySelector<HTMLInputElement>('input[type="file"]')!; Object.defineProperty(element, 'files', { configurable: true, value: [file] }); await act(async () => { element.dispatchEvent(new Event('change', { bubbles: true })) }) }
function saved(recordId?: string) { return { input: { requestId, deviceId: 'iphone', videoArtifactId: 'video' }, ...(recordId ? { recordId } : {}) } }
beforeEach(() => {
  vi.resetAllMocks(); sessionStorage.clear(); client.mode = 'real'
  client.getIosDemoVideoImportCatalog.mockResolvedValue(catalog()); client.listIosDemoVideoImports.mockResolvedValue([])
  client.requestIosDemoVideoImport.mockImplementation(async input => record('reserved', input.requestId))
  client.getIosDemoVideoImport.mockResolvedValue(record('completed'))
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.useRealTimers(); sessionStorage.clear() })

describe('file-only iOS import panel', () => {
  it('loads only metadata and keeps mutation disabled until the operator acknowledges', async () => {
    await render()
    expect(client.getIosDemoVideoImportCatalog).toHaveBeenCalledOnce(); expect(client.listIosDemoVideoImports).toHaveBeenCalledOnce()
    expect(text()).toContain('目录不是手机就绪检测'); expect(text()).toContain('sample.mp4')
    expect(button('导入视频').disabled).toBe(true)
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled(); expect(client.createTask).not.toHaveBeenCalled(); expect(client.installIosApp).not.toHaveBeenCalled(); expect(client.launchIosApp).not.toHaveBeenCalled()
    await acknowledge(); expect(button('导入视频').disabled).toBe(false)
  })
  it('disabled Host is visible but cannot mutate, even after acknowledgement', async () => {
    client.getIosDemoVideoImportCatalog.mockResolvedValue({ ...catalog(), enabled: false, reason: 'IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED' })
    await render(); await acknowledge()
    expect(text()).toContain('视频导入尚未启用'); expect(button('导入视频').disabled).toBe(true)
    expect(button('上传素材到平台').disabled).toBe(true); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('mock mode cannot operate a phone even if a broken mock claims enabled', async () => {
    client.mode = 'mock'; await render(); await acknowledge()
    expect(button('导入视频').disabled).toBe(true); expect(text()).toContain('视频导入尚未启用')
  })
  it('catalog error is fail-closed and does not replace it with demo data', async () => {
    client.getIosDemoVideoImportCatalog.mockRejectedValue(new Error('API unavailable'))
    await render(); expect(text()).toContain('未取得可信 Host 目录'); expect(text()).toContain('API unavailable')
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('persists three IDs before POST and locks selection while its durable record is active', async () => {
    client.requestIosDemoVideoImport.mockImplementation(async input => {
      expect(JSON.parse(sessionStorage.getItem(storageKey)!).input).toEqual(input)
      return record('reserved', input.requestId)
    })
    await render(); await acknowledge(); await click('导入视频')
    expect(client.requestIosDemoVideoImport).toHaveBeenCalledOnce()
    const input = client.requestIosDemoVideoImport.mock.calls[0][0]
    expect(Object.keys(input).sort()).toEqual(['deviceId', 'requestId', 'videoArtifactId'])
    expect(input.requestId).toMatch(/^[a-f0-9-]{36}$/)
    expect(container.querySelector<HTMLSelectElement>('select')!.disabled).toBe(true)
    expect(button('导入视频').disabled).toBe(true); expect(text()).toContain('仍保留平台占用')
  })
  it('ambiguous POST is never automatically repeated, and explicit retry uses the original UUID', async () => {
    client.requestIosDemoVideoImport.mockRejectedValueOnce(new TypeError('network lost'))
    await render(); await acknowledge(); await click('导入视频')
    const original = client.requestIosDemoVideoImport.mock.calls[0][0]
    expect(text()).toContain('保留原请求编号'); expect(text()).toContain('network lost')
    await click('刷新目录与记录'); expect(client.requestIosDemoVideoImport).toHaveBeenCalledOnce()
    await click('重试同一导入请求')
    expect(client.requestIosDemoVideoImport.mock.calls[1][0]).toEqual(original)
    expect(JSON.parse(sessionStorage.getItem(storageKey)!).recordId).toBe(id)
  })
  it('reload after a lost response restores the original request, queries history without POST', async () => {
    sessionStorage.setItem(storageKey, JSON.stringify(saved()))
    client.listIosDemoVideoImports.mockResolvedValue([record('completed')])
    await render()
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled(); expect(text()).toContain('文件已传入（非 SDK 测试结果）')
    expect(JSON.parse(sessionStorage.getItem(storageKey)!).recordId).toBe(id)
    expect(button('新建另一笔导入').disabled).toBe(false)
    await click('新建另一笔导入')
    expect(sessionStorage.getItem(storageKey)).toBeNull(); expect(button('导入视频').disabled).toBe(true)
    await acknowledge(); expect(button('导入视频').disabled).toBe(false)
  })
  it('polls an accepted record outside the last 20 records directly on reload', async () => {
    sessionStorage.setItem(storageKey, JSON.stringify(saved(id)))
    client.getIosDemoVideoImport.mockResolvedValue(record('completed'))
    await render(); expect(client.getIosDemoVideoImport).toHaveBeenCalledWith(id)
    expect(text()).toContain('文件已传入（非 SDK 测试结果）'); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('query failure does not invent a new request or hide its stored UUID', async () => {
    sessionStorage.setItem(storageKey, JSON.stringify(saved()))
    client.listIosDemoVideoImports.mockRejectedValue(new Error('history offline'))
    await render(); expect(text()).toContain(requestId); expect(text()).toContain('history offline')
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled(); expect(JSON.parse(sessionStorage.getItem(storageKey)!).input.requestId).toBe(requestId)
  })
  it('recovery with a verified receipt is not labeled completed, and cannot be retried', async () => {
    sessionStorage.setItem(storageKey, JSON.stringify(saved(id)))
    client.getIosDemoVideoImport.mockResolvedValue({ ...record('recovery_required'), fileVerified: true, failureCode: 'IOS_DEMO_IMPORT_IDLE_UNCONFIRMED' })
    await render()
    expect(text()).toContain('文件回执已核验，但收尾未完成，勿重复上传'); expect(text()).toContain('仍保留平台占用')
    expect(text()).not.toContain('文件已传入（非 SDK 测试结果）'); expect(button('导入视频').disabled).toBe(true)
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('a held device from history blocks new admission even without this page credential', async () => {
    client.listIosDemoVideoImports.mockResolvedValue([record('recovery_required')])
    await render(); await acknowledge(); expect(button('导入视频').disabled).toBe(true)
  })
  it('requires acknowledgement again when selected video changes', async () => {
    await render(); await acknowledge(); expect(button('导入视频').disabled).toBe(false)
    await select('video2'); expect(checkbox().checked).toBe(false); expect(button('导入视频').disabled).toBe(true)
  })
  it('uploads a local MP4 to platform separately, never automatically into the phone', async () => {
    client.uploadArtifact.mockResolvedValue({ id: 'new-video', kind: 'video', name: 'local.mp4', mimeType: 'video/mp4', sizeBytes: 30 })
    await render(); await chooseFile(new File(['test content'], 'local.mp4', { type: 'video/mp4' })); await click('上传素材到平台')
    expect(client.uploadArtifact).toHaveBeenCalledOnce(); expect(client.uploadArtifact.mock.calls[0][1]).toBe('video')
    expect(text()).toContain('素材已保存到平台，尚未传入手机'); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="导入视频素材"]')!.value).toBe('new-video')
  })
  it.each([new File([], 'empty.mp4'), new File(['test'], 'wrong.mov')])('rejects invalid local file before artifact or device upload', async file => {
    await render(); await chooseFile(file); await click('上传素材到平台')
    expect(text()).toContain('请选择非空 MP4'); expect(client.uploadArtifact).not.toHaveBeenCalled(); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('retains UUID on generic 503 but clears it after explicit pre-admission rejection', async () => {
    client.requestIosDemoVideoImport.mockRejectedValueOnce(new PlatformApiError('internal error', 'IOS_DEMO_IMPORT_SERVICE_FAILED', 503))
    await render(); await acknowledge(); await click('导入视频')
    expect(sessionStorage.getItem(storageKey)).not.toBeNull()
    client.requestIosDemoVideoImport.mockRejectedValueOnce(new PlatformApiError('resource invalid', 'IOS_DEMO_IMPORT_SOURCE_INVALID', 400))
    await click('重试同一导入请求'); expect(sessionStorage.getItem(storageKey)).toBeNull()
    expect(text()).toContain('resource invalid')
  })
  it('broken persisted credential blocks new mutation rather than inventing a UUID', async () => {
    sessionStorage.setItem(storageKey, '{not JSON')
    await render(); await acknowledge()
    expect(text()).toContain('无法读取本页请求凭据'); expect(button('导入视频').disabled).toBe(true)
  })
  it('storage write failure prevents even the first POST', async () => {
    await render(); await acknowledge()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('disabled') })
    await click('导入视频'); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled(); expect(text()).toContain('未发出导入请求')
  })
  it('polling only GETs sequentially, completes without a second POST, cleans up on unmount', async () => {
    vi.useFakeTimers()
    client.requestIosDemoVideoImport.mockImplementation(async input => record('reserved', input.requestId))
    client.getIosDemoVideoImport.mockImplementation(async () => record('completed', client.requestIosDemoVideoImport.mock.calls[0][0].requestId))
    await render(); await acknowledge(); await click('导入视频')
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(text()).toContain('文件已传入（非 SDK 测试结果）')
    expect(client.getIosDemoVideoImport).toHaveBeenCalledOnce(); expect(client.requestIosDemoVideoImport).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(client.getIosDemoVideoImport).toHaveBeenCalledOnce()
  })
  it('a slow state poll does not spawn overlapping queries', async () => {
    vi.useFakeTimers()
    let release!: (value: IosDemoVideoImportRecord) => void
    client.getIosDemoVideoImport.mockImplementation(() => new Promise(resolve => { release = resolve }))
    await render(); await acknowledge(); await click('导入视频')
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) }); expect(client.getIosDemoVideoImport).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) }); expect(client.getIosDemoVideoImport).toHaveBeenCalledOnce()
    const input = client.requestIosDemoVideoImport.mock.calls[0][0]
    await act(async () => { release(record('completed', input.requestId)); await Promise.resolve() })
    expect(text()).toContain('文件已传入（非 SDK 测试结果）')
  })
  it('a response lost during navigation keeps the pre-POST UUID for the next page visit', async () => {
    let resolve!: (value: IosDemoVideoImportRecord) => void
    client.requestIosDemoVideoImport.mockImplementation(() => new Promise(done => { resolve = done }))
    await render(); await acknowledge(); await click('导入视频')
    const input = client.requestIosDemoVideoImport.mock.calls[0][0]
    await act(async () => root.unmount()); root = createRoot(container)
    await act(async () => { resolve(record('completed', input.requestId)); await Promise.resolve() })
    expect(JSON.parse(sessionStorage.getItem(storageKey)!).input).toEqual(input)
    expect(client.requestIosDemoVideoImport).toHaveBeenCalledOnce()
    client.listIosDemoVideoImports.mockResolvedValue([record('completed', input.requestId)])
    await render(); expect(text()).toContain('文件已传入（非 SDK 测试结果）')
    expect(client.requestIosDemoVideoImport).toHaveBeenCalledOnce()
  })
  it('a late manual refresh cannot regress an already completed poll to transferring', async () => {
    vi.useFakeTimers()
    const accepted = record('transferring')
    sessionStorage.setItem(storageKey, JSON.stringify(saved(id)))
    client.getIosDemoVideoImport.mockResolvedValueOnce(accepted)
    await render()
    let release!: (value: IosDemoVideoImportRecord) => void
    client.getIosDemoVideoImport.mockImplementationOnce(() => new Promise(done => { release = done }))
    await click('刷新目录与记录')
    client.getIosDemoVideoImport.mockResolvedValue(record('completed'))
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(text()).toContain('文件已传入（非 SDK 测试结果）')
    await act(async () => { release(accepted); await Promise.resolve() })
    expect(text()).toContain('文件已传入（非 SDK 测试结果）')
    expect(text()).not.toContain('正在传入 Demo')
    expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('rejects a local MP4 over 256 MiB before any upload', async () => {
    const file = new File(['small fixture'], 'oversized.mp4', { type: 'video/mp4' })
    Object.defineProperty(file, 'size', { value: 268435457 })
    await render(); await chooseFile(file); await click('上传素材到平台')
    expect(text()).toContain('大小不超过 256 MiB')
    expect(client.uploadArtifact).not.toHaveBeenCalled(); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
  it('late catalog response cannot mutate an unmounted panel', async () => {
    let resolve!: (value: IosDemoVideoImportCatalog) => void
    client.getIosDemoVideoImportCatalog.mockImplementation(() => new Promise(done => { resolve = done }))
    await render(); await act(async () => root.unmount()); root = createRoot(container)
    await act(async () => { resolve(catalog()); await Promise.resolve() })
    expect(container.textContent).toBe(''); expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  })
})

it.each([false, true])('recovered interruption is not labeled successful and creates no automatic retry; receipt=%s', async fileVerified => {
  sessionStorage.setItem(storageKey, JSON.stringify(saved(id)))
  const recovered = { ...record('recovered'), fileVerified, failureCode: 'AFC_INTERRUPTED' }
  client.listIosDemoVideoImports.mockResolvedValue([recovered]); client.getIosDemoVideoImport.mockResolvedValue(recovered)
  await render()
  expect(text()).toContain('中断已收尾')
  expect(text()).toContain(fileVerified ? '非导入成功' : '不代表文件传入')
  expect(text()).toContain('占用已释放')
  expect(text()).not.toContain('文件已传入（非 SDK 测试结果）')
  expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
  await click('新建另一笔导入')
  expect(sessionStorage.getItem(storageKey)).toBeNull()
  expect(client.requestIosDemoVideoImport).not.toHaveBeenCalled()
})
