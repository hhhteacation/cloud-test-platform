import type { TestTask } from '../types'

export type CompatibilityPlatform = 'android' | 'ios'
export const PLATFORM_LABELS: Record<CompatibilityPlatform, string> = { android: 'Android', ios: 'iOS' }

export const NAVIGATION = [
  { key: '/', label: '工作台' },
  { key: 'android', label: 'Android 兼容测试', children: [
    { key: '/android/runs', label: '运行台' },
    { key: '/android/history', label: '运行记录' },
  ] },
  { key: 'ios', label: 'iOS 兼容测试', children: [
    { key: '/ios/runs', label: '运行台' },
    { key: '/ios/history', label: '运行记录' },
  ] },
  { key: 'resources', label: '测试资源', children: [
    { key: '/resources/apps', label: '应用安装包' },
    { key: '/resources/videos', label: '测试视频' },
    { key: '/resources/sdks', label: 'SDK 与资源包' },
    { key: '/resources/templates', label: '工程模板与测试方案' },
  ] },
  { key: 'devices', label: '设备管理', children: [
    { key: '/devices/android', label: 'Android 设备' },
    { key: '/devices/ios', label: 'iOS 设备' },
  ] },
  { key: '/reports', label: '测试报告' },
  { key: '/settings', label: '平台设置' },
] as const

export function isCompatibilityPlatform(value: unknown): value is CompatibilityPlatform {
  return value === 'android' || value === 'ios'
}

export function runPath(task: Pick<TestTask, 'id' | 'platform'>): string | undefined {
  return isCompatibilityPlatform(task.platform) ? `/${task.platform}/runs/${encodeURIComponent(task.id)}` : undefined
}

export function navigationContext(pathname: string): { selectedKey?: string; openKey?: string; breadcrumbs: string[] } {
  // React Router accepts trailing slashes; menu context must match the rendered route.
  pathname = pathname.replace(/\/+$/, '') || '/'
  for (const item of NAVIGATION) {
    if ('children' in item) {
      for (const child of item.children) {
        const isRunDetail = child.key.endsWith('/runs') &&
          pathname.startsWith(`${child.key}/`) && pathname.slice(child.key.length + 1).split('/').length === 1 &&
          pathname.length > child.key.length + 1
        if (pathname === child.key || isRunDetail) {
          const detail = pathname !== child.key
            ? pathname.endsWith('/new') ? '新建测试' : '运行详情'
            : undefined
          return { selectedKey: child.key, openKey: item.key, breadcrumbs: [item.label, child.label, ...(detail ? [detail] : [])] }
        }
      }
    } else if (pathname === item.key || (item.key === '/reports' && /^\/reports\/[^/]+$/.test(pathname))) {
      return { selectedKey: item.key, breadcrumbs: [item.label, ...(item.key === '/reports' && pathname !== item.key ? ['报告详情'] : [])] }
    }
  }
  return { breadcrumbs: ['页面未找到'] }
}

/** Only a missing platform gets the historical Android default. Invalid context fails closed. */
export function legacyDestination(entry: 'tasks' | 'create' | 'devices', search: string): string | undefined {
  const query = new URLSearchParams(search)
  if (query.getAll('platform').length > 1) return undefined
  const platform = query.get('platform') ?? 'android'
  if (!isCompatibilityPlatform(platform)) return undefined
  query.delete('platform')
  const path = entry === 'devices' ? `/devices/${platform}` : `/${platform}/${entry === 'create' ? 'runs/new' : 'history'}`
  const remaining = query.toString()
  return `${path}${remaining ? `?${remaining}` : ''}`
}

export function filterPlatformTasks(tasks: TestTask[], platform: CompatibilityPlatform, activeOnly: boolean): TestTask[] {
  return tasks.filter((task) => task.platform === platform && (!activeOnly || task.status === 'queued' || task.status === 'running'))
}
