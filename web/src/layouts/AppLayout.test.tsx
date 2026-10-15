/* @vitest-environment jsdom */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppLayout } from './AppLayout'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
const originalComputedStyle = window.getComputedStyle.bind(window)
window.getComputedStyle = (element) => originalComputedStyle(element)
const viewport = vi.hoisted(() => ({ lg: true, xl: true }))
vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd')
  return { ...actual, Grid: { ...actual.Grid, useBreakpoint: () => viewport } }
})
vi.mock('../platform/client', () => ({ platformRuntime: { mode: 'mock', apiBaseUrl: '' } }))

let root: Root
let container: HTMLDivElement
let navigate: ReturnType<typeof useNavigate>
function Page() {
  const location = useLocation()
  navigate = useNavigate()
  return <output>{location.pathname}</output>
}
async function render(path: string) {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[path]}><Routes><Route element={<AppLayout />}><Route path="*" element={<Page />} /></Route></Routes></MemoryRouter>)
  })
}
beforeEach(() => {
  viewport.lg = true; viewport.xl = true
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

describe('actual navigation layout', () => {
  it('renders seven sections and selects the iOS deep-link parent with breadcrumbs', async () => {
    await render('/ios/runs/run-1')
    const menu = container.querySelector('[aria-label="平台主导航"]')!
    const sections = [...menu.children].map((item) => item.querySelector('.ant-menu-title-content')?.textContent)
    expect(sections).toEqual(['工作台', 'Android 兼容测试', 'iOS 兼容测试', '测试资源', '设备管理', '测试报告', '平台设置'])
    expect(menu.querySelector('.ant-menu-item-selected')?.textContent).toBe('运行台')
    expect(menu.querySelector('.ant-menu-submenu-open')?.textContent).toContain('iOS 兼容测试')
    expect(container.querySelector('.ant-breadcrumb')?.textContent).toContain('iOS 兼容测试/运行台/运行详情')
    expect(container.querySelector('[role="combobox"]')).toBeNull()
  })
  it('updates selection on navigation and enters settings instead of workbench', async () => {
    await render('/android/history')
    await act(async () => navigate('/ios/history'))
    expect(container.querySelector('.ant-menu-item-selected')?.textContent).toBe('运行记录')
    expect(container.querySelector('.ant-breadcrumb')?.textContent).toContain('iOS 兼容测试')
    const settings = [...container.querySelectorAll('.ant-menu-item')].find((item) => item.textContent === '平台设置')!
    await act(async () => (settings as HTMLElement).click())
    expect(container.querySelector('output')?.textContent).toBe('/settings')
    expect(container.querySelector('.ant-menu-item-selected')?.textContent).toBe('平台设置')
  })
  it('retains a labeled expand control in collapsed desktop mode', async () => {
    await render('/android/runs')
    await act(async () => (container.querySelector('[aria-label="收起侧边栏"]') as HTMLElement).click())
    expect(container.querySelector('.ant-layout-sider-collapsed')).not.toBeNull()
    expect(container.querySelector('[aria-label="展开侧边栏"]')).not.toBeNull()
  })
  it('allows expanding a sidebar automatically collapsed on medium screens', async () => {
    viewport.xl = false
    await render('/ios/history')
    expect(container.querySelector('.ant-layout-sider-collapsed')).not.toBeNull()
    await act(async () => (container.querySelector('[aria-label="展开侧边栏"]') as HTMLElement).click())
    expect(container.querySelector('.ant-layout-sider-collapsed')).toBeNull()
    expect(container.querySelector('[aria-label="收起侧边栏"]')).not.toBeNull()
  })
  it('provides mobile drawer navigation that closes after selecting a page', async () => {
    viewport.lg = false; viewport.xl = false
    await render('/devices/ios')
    expect(container.querySelector('.app-sider')).toBeNull()
    await act(async () => (container.querySelector('[aria-label="打开主导航"]') as HTMLElement).click())
    const drawer = document.body.querySelector('.ant-drawer-open')!
    expect(drawer).not.toBeNull()
    expect(drawer.querySelector('.ant-menu-item-selected')?.textContent).toBe('iOS 设备')
    const android = [...drawer.querySelectorAll('.ant-menu-item')].find((item) => item.textContent === 'Android 设备')!
    await act(async () => (android as HTMLElement).click())
    expect(container.querySelector('output')?.textContent).toBe('/devices/android')
    expect(document.body.querySelector('.ant-drawer-open')).toBeNull()
  })
})
