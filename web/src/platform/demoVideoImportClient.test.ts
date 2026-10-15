/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpTestPlatformClient } from './httpClient'
import { MockTestPlatformClient } from './mockClient'
import { PlatformApiError } from './errors'
const input = { requestId: '43a7010c-19f2-44d4-b7a4-fba987f08772', deviceId: 'iphone', videoArtifactId: 'video' }
afterEach(() => vi.unstubAllGlobals())
describe('standalone video import HTTP client', () => {
  it('all reads use no-store; record path encodes IDs, without POST or probe payload', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    const client = new HttpTestPlatformClient('/api')
    await client.getIosDemoVideoImportCatalog(); await client.listIosDemoVideoImports(); await client.getIosDemoVideoImport('../a/b?x')
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/ios/demo-video-imports/catalog', '/api/ios/demo-video-imports', '/api/ios/demo-video-imports/..%2Fa%2Fb%3Fx'])
    for (const call of fetch.mock.calls) { expect(call[1]).toMatchObject({ cache: 'no-store' }); expect(call[1].body).toBeUndefined() }
  })
  it('POST sends only request/device/artifact IDs, even if caller adds authority fields', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'accepted' }), { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    const client = new HttpTestPlatformClient('/api')
    const extended = { ...input, path: '/local/private.mp4', trusted: true, udid: 'secret' }
    await client.requestIosDemoVideoImport(extended)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(input)
  })
  it('network failure is not automatically retried or turned into a successful import', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('connection lost')); vi.stubGlobal('fetch', fetch)
    await expect(new HttpTestPlatformClient('/api').requestIosDemoVideoImport(input)).rejects.toThrow('connection lost')
    expect(fetch).toHaveBeenCalledOnce()
  })
  it('propagates sanitized machine errors and preserves ambiguous 503 for the UI', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'IOS_DEMO_IMPORT_SERVICE_FAILED', message: 'check existing record' }), { status: 503 })))
    await expect(new HttpTestPlatformClient('/api').requestIosDemoVideoImport(input)).rejects.toMatchObject({ code: 'IOS_DEMO_IMPORT_SERVICE_FAILED', status: 503 })
  })
  it('mock reads are disabled and mutations explicitly fail, never simulate phone success', async () => {
    const client = new MockTestPlatformClient()
    expect(await client.getIosDemoVideoImportCatalog()).toMatchObject({ enabled: false, targets: [], videos: [] })
    expect(await client.listIosDemoVideoImports()).toEqual([])
    await expect(client.getIosDemoVideoImport('any')).rejects.toBeInstanceOf(PlatformApiError)
    await expect(client.requestIosDemoVideoImport(input)).rejects.toMatchObject({ code: 'MOCK_NO_DEMO_IMPORT', status: 503 })
  })
})
