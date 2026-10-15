import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TestReport } from '../../types'
import { MultiVideoComparison } from './MultiVideoComparison'

function report(): TestReport {
  const asset = {
    id: 'input', kind: 'video' as const, name: '飞书 20260724-172236.mp4', sizeBytes: 10, mimeType: 'video/mp4',
    previewUrl: '/api/artifacts/input/content', downloadUrl: '/api/artifacts/input/download',
  }
  const output = {
    id: 'output', taskId: 'task', deviceRunId: 'run', kind: 'processed_video' as const,
    name: 'HONOR_FCP-AN10_飞书 20260724-172236_stabilized.mp4', sizeBytes: 10, mimeType: 'video/mp4' as const,
    sha256: 'sha', previewUrl: '/api/outputs/output/content', downloadUrl: '/api/outputs/output/download',
  }
  return {
    id: 'task', platform: 'android', name: 'download links', asset, deviceIds: ['device'], status: 'passed', progress: 100,
    createdAt: '2026-10-15T00:00:00Z', generatedAt: '2026-10-15T00:00:00Z', conclusion: 'passed',
    capabilities: { canCancel: false, canDelete: true }, runs: {},
    videos: [{ id: 'video', taskId: 'task', artifactId: asset.id, sequence: 0, displayName: asset.name, asset }],
    videoRuns: { video: { device: {
      id: 'result', taskId: 'task', taskVideoId: 'video', deviceRunId: 'run', deviceId: 'device', status: 'passed', progress: 100,
      checks: [], logs: [], attempts: [], outputs: [output], primaryOutput: output, mediaIntegrityStatus: 'passed',
    } } },
  }
}

describe('video comparison downloads', () => {
  it('renders original and output download links with the correct filenames while retaining preview URLs', () => {
    const html = renderToStaticMarkup(<MultiVideoComparison report={report()} devices={[]} />)
    expect(html).toContain('href="/api/artifacts/input/download"')
    expect(html).toContain('download="飞书 20260724-172236.mp4"')
    expect(html).toContain('href="/api/outputs/output/download"')
    expect(html).toContain('download="HONOR_FCP-AN10_飞书 20260724-172236_stabilized.mp4"')
    expect(html).toContain('下载原视频')
    expect(html).toContain('下载输出视频')
    expect(html).toContain('src="/api/artifacts/input/content"')
    expect(html).toContain('src="/api/outputs/output/content"')
  })

  it('falls back to the preview URL for older input metadata without a download URL', () => {
    const data = report()
    delete data.videos![0].asset.downloadUrl
    const html = renderToStaticMarkup(<MultiVideoComparison report={data} devices={[]} />)
    expect(html).toContain('href="/api/artifacts/input/content"')
    expect(html).toContain('download="飞书 20260724-172236.mp4"')
  })
})
