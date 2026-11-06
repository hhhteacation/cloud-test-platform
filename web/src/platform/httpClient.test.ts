import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TestTask } from '../types'
import { HttpTestPlatformClient } from './httpClient'

function legacyTask(status: TestTask['status']): Omit<TestTask, 'capabilities'> {
  return {
    id: `task-${status}`,
    platform: 'android',
    name: '旧版后端任务',
    asset: {
      id: 'video-1',
      kind: 'video',
      name: 'input.mp4',
      sizeBytes: 100,
      mimeType: 'video/mp4',
      previewUrl: '/api/artifacts/video-1/preview',
    },
    deviceIds: ['honor-magic-v3'],
    status,
    progress: 100,
    createdAt: '2026-07-30T00:00:00.000Z',
    runs: {},
  }
}

describe('HttpTestPlatformClient device refresh', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('refreshDevices 使用 POST /devices/refresh 并返回刷新后的设备列表', async () => {
    const devices = [{
      id: 'device-1', platform: 'android', name: '测试机', manufacturer: 'Example',
      osVersion: 'Android 15', apiLevel: 35, architecture: 'arm64-v8a', executionMode: 'adb', eligible: true,
    }]
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(devices), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new HttpTestPlatformClient('/api')
    await expect(client.refreshDevices()).resolves.toEqual(devices)
    expect(fetchMock).toHaveBeenCalledWith('/api/devices/refresh', { method: 'POST' })
  })
})

describe('HttpTestPlatformClient task normalization', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('旧版后端缺少 capabilities 时补齐任务能力，避免任务列表渲染白屏', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify([legacyTask('passed')]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ))

    const client = new HttpTestPlatformClient('/api')
    const [task] = await client.listTasks()

    expect(task.capabilities).toEqual({ canCancel: false, canDelete: true })
  })

  it('后端已经返回 capabilities 时保留后端能力结果', async () => {
    const serverTask = {
      ...legacyTask('passed'),
      capabilities: {
        canCancel: false,
        canDelete: false,
        deleteBlockedReason: '服务端维护中',
      },
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(serverTask), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ))

    const client = new HttpTestPlatformClient('/api')
    const task = await client.getTask(serverTask.id)

    expect(task?.capabilities).toEqual(serverTask.capabilities)
  })

  it('一键连接全部发送显式空 JSON 对象，避免 Fastify 空 JSON body 解析失败', async () => {
    const started = { operationId: 'network-connect-1', status: 'queued', totalCount: 2 }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(started), {
      status: 202, headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new HttpTestPlatformClient('/api')
    await expect(client.startNetworkConnectionOperation()).resolves.toEqual(started)
    expect(fetchMock).toHaveBeenCalledWith('/api/devices/network/connect-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  })

  it('DELETE 联网 Endpoint 的 204 响应不会继续解析 JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
    const client = new HttpTestPlatformClient('/api')
    await expect(client.removeNetworkDevice('device-1', 'endpoint-1')).resolves.toBeUndefined()
  })

  it('联网管理模式使用 PATCH 并显式发送模式 JSON', async () => {
    const state = { deviceId: 'device-1', managementMode: 'managed' }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(state), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')

    await expect(client.setNetworkManagementMode('device-1', 'managed')).resolves.toEqual(state)
    expect(fetchMock).toHaveBeenCalledWith('/api/devices/device-1/network-management', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'managed' }),
    })
  })

  it('Shadow Observation 决策使用只读 GET 接口', async () => {
    const decisions = [{
      observation: {
        id: 'observation-1', source: 'mdns', serviceInstance: 'adb-SERIAL-1-candidate',
        transportType: 'wireless_tls', host: '192.0.2.10', port: 37123,
        observedAt: '2026-08-25T00:00:00.000Z', expiresAt: '2026-08-25T00:01:00.000Z',
        verificationStatus: 'unverified',
      },
      status: 'shadow_only', deviceId: 'device-1', reasonCode: 'SHADOW_MODE_NO_ACTION',
    }]
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(decisions), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')

    await expect(client.listNetworkObservationDecisions()).resolves.toEqual(decisions)
    expect(fetchMock).toHaveBeenCalledWith('/api/devices/network/observation-decisions', undefined)
  })

  it('Managed Adoption 运行状态使用只读 GET 接口', async () => {
    const status = {
      enabled: false, running: false, cyclesStarted: 0, cyclesCompleted: 0,
      adoptionFailures: 0, discoveryFailures: 0,
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(status), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')

    await expect(client.getManagedObservationAdoptionStatus()).resolves.toEqual(status)
    expect(fetchMock).toHaveBeenCalledWith('/api/devices/network/managed-adoption-status', undefined)
  })

})


describe('HttpTestPlatformClient Xcode configuration', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('reads the catalog and sends only registered configuration IDs to preflight', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ executionEnabled: false }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')
    await client.getIosXcodeCatalog()
    const input = { templateId: 'demo', templateVersion: 'v1', deviceId: 'iphone', videoArtifactIds: ['video-2', 'video-1'] }
    await client.preflightIosXcode(input)
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/ios/xcode/catalog', undefined)
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/ios/xcode/preflight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    })
  })
})

describe('HttpTestPlatformClient durable iOS preparations', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('uses only preparation endpoints, preserving the idempotency ID and expected configuration digest', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')
    const input = { templateId: 'demo', templateVersion: 'v1', videoArtifactIds: ['video'], deviceId: 'iphone', requestId: 'approved-request-id', expectedSpecificationSha256: 'a'.repeat(64) }
    await client.createIosXcodePreparation(input)
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    await client.listIosXcodePreparations()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations', undefined)
    await client.cancelIosXcodePreparation('record/with?special')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations/record%2Fwith%3Fspecial/cancel', { method: 'POST' })
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('/tasks'))).toBe(true)
  })
})


describe('HttpTestPlatformClient platform iOS build stages', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('preserves request identity, encodes both scopes and never calls task endpoints', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')
    const input = { requestId: 'same-request', expectedSpecificationSha256: 'a'.repeat(64) }
    await client.requestIosXcodeBuild('prep/one?', input)
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations/prep%2Fone%3F/builds', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    await client.getIosXcodeBuild('prep/one?', 'build/#')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations/prep%2Fone%3F/builds/build%2F%23', undefined)
    await client.cancelIosXcodeBuild('prep/one?', 'build/#')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/ios/xcode/preparations/prep%2Fone%3F/builds/build%2F%23/cancel', { method: 'POST' })
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('/tasks'))).toBe(true)
  })
  it('exposes the safe API rejection instead of inventing build success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'IOS_PLATFORM_BUILD_NOT_CONFIGURED', message: '管理员未配置平台签名构建审批' }), { status: 503 })))
    await expect(new HttpTestPlatformClient('/api').requestIosXcodeBuild('prep', { requestId: 'request', expectedSpecificationSha256: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'IOS_PLATFORM_BUILD_NOT_CONFIGURED', message: '管理员未配置平台签名构建审批' })
  })
})

describe('formal Xcode task promotion HTTP adapter', () => {
  it('encodes both identities and posts only the promotion command to the dedicated route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'task-one', status: 'awaiting_gates', executionMode: 'xcode_project' }), { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)
    const input = { requestId: 'stable-request', expectedSpecificationSha256: 'a'.repeat(64), expectedProductSha256: 'b'.repeat(64) }
    const task = await new HttpTestPlatformClient('/api').promoteIosXcodeBuild('prep/one?', 'build/#', input)
    expect(fetchMock).toHaveBeenCalledWith('/api/ios/xcode/preparations/prep%2Fone%3F/builds/build%2F%23/task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
    expect(task.status).toBe('awaiting_gates')
  })
  it('surfaces the safe product rejection, never falls back to generic IPA task creation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'IOS_PROMOTION_PRODUCT_CHANGED', message: '产物已变化' }), { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new HttpTestPlatformClient('/api').promoteIosXcodeBuild('prep', 'build', { requestId: 'request', expectedSpecificationSha256: 'a'.repeat(64), expectedProductSha256: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'IOS_PROMOTION_PRODUCT_CHANGED' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('HttpTestPlatformClient formal iOS device checks', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('GET reads history without issuing POST, encodes IDs and disables caches', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('null', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')
    expect(await client.getIosTaskDeviceCheck('task/with ?')).toBe(null)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/ios/xcode/tasks/task%2Fwith%20%3F/device-check', { cache: 'no-store' })
  })
  it('POST preserves UUID but sends no caller-supplied target, authority, paths or ready flag', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new HttpTestPlatformClient('/api')
    const input = { requestId: '86dfdb85-c081-450e-8929-c8917726555f', udid: 'injected', installAuthorized: true, ready: true, path: '/tmp/injected' }
    await client.requestIosTaskDeviceCheck('task/one', input)
    expect(fetchMock).toHaveBeenCalledWith('/api/ios/xcode/tasks/task%2Fone/device-check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: input.requestId }),
    })
  })
})
