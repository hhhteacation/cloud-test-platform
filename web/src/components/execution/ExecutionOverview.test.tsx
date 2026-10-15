import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TestTask } from '../../types'
import { ExecutionOverview } from './ExecutionOverview'

const task = (status: TestTask['status']): TestTask => ({
  id: 'held-task', platform: 'ios', executionMode: 'xcode_project', name: 'Engineering task',
  status, progress: 0, deviceIds: [], runs: {}, capabilities: { canCancel: true, canDelete: false }, createdAt: '2026-10-12T00:00:00.000Z',
  asset: { id: 'clip', kind: 'video', name: 'clip.mp4', sizeBytes: 4, mimeType: 'video/mp4' },
})
describe('execution overview distinguishes held tasks from actual execution', () => {
  it('does not label a held formal task as running or animate its progress', () => {
    const html = renderToStaticMarkup(<ExecutionOverview task={task('awaiting_gates')} />)
    expect(html).toContain('等待执行门禁（未运行）')
    expect(html).not.toContain('正在执行')
    expect(html).not.toContain('ant-progress-status-active')
  })
  it.each([
    ['running', '正在执行'], ['queued', '等待执行'], ['passed', '测试完成'], ['failed', '测试失败'], ['cancelled', '已取消'],
  ] as const)('retains the existing %s label', (status, label) => {
    expect(renderToStaticMarkup(<ExecutionOverview task={task(status)} />)).toContain(label)
  })
})
