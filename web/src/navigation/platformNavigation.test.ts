import { describe, expect, it } from 'vitest'
import type { TestTask } from '../types'
import { filterPlatformTasks, legacyDestination, NAVIGATION, navigationContext, runPath } from './platformNavigation'

const task = (id: string, platform: TestTask['platform'], status: TestTask['status']) => ({ id, platform, status }) as TestTask

describe('compatibility navigation contract', () => {
  it('has the seven agreed sections, with independent platform entries', () => {
    expect(NAVIGATION.map((item) => item.label)).toEqual(['工作台', 'Android 兼容测试', 'iOS 兼容测试', '测试资源', '设备管理', '测试报告', '平台设置'])
    expect(NAVIGATION.filter((item) => 'children' in item).flatMap((item) => 'children' in item ? item.children.map((child) => child.key) : [])).toEqual([
      '/android/runs', '/android/history', '/ios/runs', '/ios/history', '/resources/apps', '/resources/videos', '/resources/sdks', '/resources/templates', '/devices/android', '/devices/ios',
    ])
  })
  it.each(['android', 'ios'] as const)('maps %s deep links and creation to their menu parent', (platform) => {
    expect(navigationContext(`/${platform}/runs/run-1`)).toEqual({ selectedKey: `/${platform}/runs`, openKey: platform, breadcrumbs: [platform === 'ios' ? 'iOS 兼容测试' : 'Android 兼容测试', '运行台', '运行详情'] })
    expect(navigationContext(`/${platform}/runs/new`).breadcrumbs.at(-1)).toBe('新建测试')
    expect(navigationContext(`/${platform}/history`).selectedKey).toBe(`/${platform}/history`)
  })
  it.each(['/ios/history', '/reports/run-1'])('keeps trailing slash context consistent for %s', (path) => {
    expect(navigationContext(`${path}/`)).toEqual(navigationContext(path))
  })
  it('selects global reports/settings correctly', () => {
    expect(navigationContext('/reports/a').breadcrumbs).toEqual(['测试报告', '报告详情'])
    expect(navigationContext('/settings')).toEqual({ selectedKey: '/settings', breadcrumbs: ['平台设置'] })
  })
  it.each(['/missing', '/settings/no', '/resources/apps/no', '/android/history/no', '/ios/runs/id/no', '/reports/a/b'])('does not invent context for unknown route %s', (path) => {
    expect(navigationContext(path)).toEqual({ breadcrumbs: ['页面未找到'] })
  })
  it('uses only the recorded platform and encodes task ids', () => {
    expect(runPath(task('run/测试', 'ios', 'running'))).toBe('/ios/runs/run%2F%E6%B5%8B%E8%AF%95')
    expect(runPath(task('run-1', 'android', 'running'))).toBe('/android/runs/run-1')
    expect(runPath(task('run-1', 'harmonyos', 'running'))).toBeUndefined()
  })
  it('defaults only absent legacy platform to Android and preserves query context', () => {
    expect(legacyDestination('tasks', '?status=failed&search=hello')).toBe('/android/history?status=failed&search=hello')
    expect(legacyDestination('create', '?platform=ios&plan=p1')).toBe('/ios/runs/new?plan=p1')
    expect(legacyDestination('devices', '?platform=ios')).toBe('/devices/ios')
  })
  it.each(['?platform=', '?platform=harmonyos', '?platform=wrong', '?platform=ios&platform=android'])('rejects invalid or ambiguous legacy context %s', (query) => {
    expect(legacyDestination('tasks', query)).toBeUndefined()
  })
  it('separates all history from active queues without changing input', () => {
    const tasks = [task('a1', 'android', 'running'), task('a2', 'android', 'passed'), task('i1', 'ios', 'queued'), task('i2', 'ios', 'failed'), task('h1', 'harmonyos', 'running')]
    expect(filterPlatformTasks(tasks, 'android', true).map((t) => t.id)).toEqual(['a1'])
    expect(filterPlatformTasks(tasks, 'ios', true).map((t) => t.id)).toEqual(['i1'])
    expect(filterPlatformTasks(tasks, 'ios', false).map((t) => t.id)).toEqual(['i1', 'i2'])
    expect(tasks).toHaveLength(5)
  })
})
