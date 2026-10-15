import { describe, expect, it } from 'vitest'
import { outputVideoFileName, safeVideoFileName, videoContentDisposition } from './video-filenames.js'

describe('video download filenames', () => {
  it.each([
    ['HONOR', 'ALI-AN00', 'test.mp4', 'HONOR_ALI-AN00_test_stabilized.mp4'],
    ['HONOR', 'FCP-AN10', '飞书 20260724-172236.mp4', 'HONOR_FCP-AN10_飞书 20260724-172236_stabilized.mp4'],
    ['vivo', 'V2324A', 'denoiser_DoraG_VID_821820827_2304_1728.MP4', 'vivo_V2324A_denoiser_DoraG_VID_821820827_2304_1728_stabilized.mp4'],
    ['Xiaomi', '2410DPN6CC', 'clip.v2.mp4', 'Xiaomi_2410DPN6CC_clip.v2_stabilized.mp4'],
    ['', '', '', 'UNKNOWN_UNKNOWN_input_stabilized.mp4'],
  ])('builds the screenshot pattern for %s %s', (manufacturer, model, input, expected) => {
    expect(outputVideoFileName(manufacturer, model, input)).toBe(expected)
  })

  it('preserves Unicode and spaces, strips paths and neutralizes unsafe characters', () => {
    expect(safeVideoFileName('C:\\clips\\飞书 1.mp4')).toBe('飞书 1.mp4')
    expect(safeVideoFileName('../clip"\r\n.mp4')).toBe('clip___.mp4')
    expect(safeVideoFileName('..')).toBe('video.mp4')
  })

  it('uses an ASCII fallback and UTF-8 filename for Unicode downloads', () => {
    const name = "飞书 1 (test)'!.mp4"
    const header = videoContentDisposition('attachment', name)
    expect(header).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/)
    expect(decodeURIComponent(header.split("filename*=UTF-8''")[1])).toBe(name)
    expect(header).toContain('%27%21')
    expect(videoContentDisposition('inline', 'clip"\r\n.mp4')).not.toMatch(/[\r\n]/)
  })
})
