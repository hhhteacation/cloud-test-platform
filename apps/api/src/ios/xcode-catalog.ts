import { createHash } from 'node:crypto'
import path from 'node:path'
import { checkedFile, checkedRoot, verifyRegisteredTemplate } from './xcode-inputs.js'

import type { AppConfig } from '../config.js'
import type { PlatformDatabase } from '../database.js'
import type { IosXcodeCatalog, IosXcodePreflight, IosXcodeTemplateOption } from './xcode-contract.js'

export interface RegisteredXcodeTemplate {
  id: string; name: string; version: string; rootRelativePath: string
  projectRelativePath: string; scheme: string; configuration: string; bundleId: string
  protocolId: string; sdkName: string; sdkVersion: string; resourcePaths: string[]
  files: { path: string; sizeBytes: number; sha256: string }[]
}
export class XcodeConfigurationError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) { super(message) }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
/** Shared registration identities; no disk check, device access or execution authorization. */
export function describeXcodeTemplate(template: RegisteredXcodeTemplate): Omit<IosXcodeTemplateOption, 'integrity' | 'unavailableReason'> {
  return {
    id: template.id, name: template.name, version: template.version,
    snapshotSha256: digest(template.files), scheme: template.scheme, configuration: template.configuration,
    bundleId: template.bundleId, protocolId: template.protocolId,
    sdk: { name: template.sdkName, version: template.sdkVersion, sha256: digest(template.files.filter(file => file.path.startsWith(`${template.sdkName}/`))) },
    resources: { count: template.resourcePaths.length, sha256: digest(template.files.filter(file => template.resourcePaths.includes(file.path))) },
  }
}

const blockers = () => [
  { code: 'XCODE_SIGNED_BUILD_REQUIRED', message: '配置校验不会生成或安装 App；需另行申请审批签名构建并验收产物，校验通过不代表签名已获授权。' },
  { code: 'IOS_DEVICE_GATE_NOT_CONNECTED', message: '设备排他、安装身份和就绪检查尚未接入；设备就绪状态未知。' },
  { code: 'IOS_PROTOCOL_DISPATCH_NOT_CONNECTED', message: '已验收产物可登记正式任务，但设备执行与结果回收尚未接通；当前不能开始测试。' },
]

/** Read-only configuration checks. Never leases a device, executes a command, or authorizes execution. */
export class IosXcodeCatalogService {
  private readonly templates: RegisteredXcodeTemplate[]
  constructor(
    private readonly config: Pick<AppConfig, 'dataDir' | 'iosXcodeTemplatesDir' | 'artifactsDir' | 'maxVideoBytes' | 'maxTaskVideos' | 'maxTaskInputVideoBytes'>,
    private readonly database: Pick<PlatformDatabase, 'listVideoArtifacts' | 'getArtifact' | 'listDevices' | 'getDevice'>,
    templates: RegisteredXcodeTemplate[],
  ) { this.templates = structuredClone(templates) }

  private async verifyTemplate(template: RegisteredXcodeTemplate) {
    await verifyRegisteredTemplate(path.resolve(this.config.iosXcodeTemplatesDir ?? path.join(this.config.dataDir, 'ios-templates')), template)
  }

  async catalog(): Promise<IosXcodeCatalog> {
    const templates = await Promise.all(this.templates.map(async template => {
      const option: IosXcodeTemplateOption = { ...describeXcodeTemplate(template), integrity: 'verified' }
      try { await this.verifyTemplate(template) } catch {
        option.integrity = 'unavailable'
        option.unavailableReason = '受控模板快照缺失、内容变化或文件不安全；请由平台维护者重新登记。'
      }
      return option
    }))
    return {
      templates,
      videos: this.database.listVideoArtifacts().map(video => ({ id: video.id, name: video.originalName, sizeBytes: video.sizeBytes, sha256: video.sha256 })),
      devices: this.database.listDevices().filter(device => device.platform === 'ios').map(device => ({ id: device.id, name: device.name, osVersion: device.osVersion, readiness: 'unknown' })),
      executionEnabled: false, blockers: blockers(),
    }
  }

  async preflight(input: unknown): Promise<IosXcodePreflight> {
    const invalid = () => new XcodeConfigurationError('INVALID_XCODE_CONFIGURATION', '请选择已登记模板、目标 iPhone 和有效视频；不接受路径或额外构建参数。')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
    const body = input as Record<string, unknown>
    const keys = ['templateId', 'templateVersion', 'videoArtifactIds', 'deviceId']
    if (Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))) throw invalid()
    for (const key of ['templateId', 'templateVersion', 'deviceId']) if (typeof body[key] !== 'string' || !body[key] || (body[key] as string).length > 128) throw invalid()
    if (!Array.isArray(body.videoArtifactIds) || !body.videoArtifactIds.length || body.videoArtifactIds.length > this.config.maxTaskVideos || body.videoArtifactIds.some(id => typeof id !== 'string' || !id || id.length > 128) || new Set(body.videoArtifactIds).size !== body.videoArtifactIds.length) throw invalid()
    const template = this.templates.find(item => item.id === body.templateId)
    if (!template) throw new XcodeConfigurationError('XCODE_TEMPLATE_NOT_FOUND', '工程模板未登记。', 404)
    if (template.version !== body.templateVersion) throw new XcodeConfigurationError('XCODE_TEMPLATE_VERSION_CHANGED', '工程模板版本已变化，请刷新后重新选择。', 409)
    try { await this.verifyTemplate(template) } catch { throw new XcodeConfigurationError('XCODE_TEMPLATE_UNAVAILABLE', '受控模板校验未通过；不能使用缺失或被修改的工程。', 409) }
    const device = this.database.getDevice(body.deviceId as string)
    if (!device || device.platform !== 'ios' || !device.serial?.trim()) throw new XcodeConfigurationError('IOS_DEVICE_NOT_REGISTERED', '请选择已登记且具有设备标识的 iPhone；登记不代表设备已就绪。', 409)
    const videos = body.videoArtifactIds.map(id => this.database.getArtifact(id))
    if (videos.some(video => !video || video.kind !== 'video')) throw new XcodeConfigurationError('XCODE_VIDEO_NOT_FOUND', '选择的视频记录不存在或不是视频。', 404)
    const presentVideos = videos.filter(video => video !== undefined)
    if (presentVideos.some(video => !Number.isSafeInteger(video.sizeBytes) || video.sizeBytes <= 0 || video.sizeBytes > Math.min(this.config.maxVideoBytes, 256 * 1024 * 1024)) || presentVideos.reduce((total, video) => total + video.sizeBytes, 0) > this.config.maxTaskInputVideoBytes) throw new XcodeConfigurationError('XCODE_VIDEO_LIMIT_EXCEEDED', '视频超过传输大小或任务总输入限制。', 413)
    try {
      const root = path.resolve(this.config.artifactsDir)
      await checkedRoot(root)
      for (const video of presentVideos) {
        if (path.extname(video.originalName).toLowerCase() !== '.mp4') throw new Error('unsupported video')
        await checkedFile(root, video.storagePath, video.sizeBytes, video.sha256)
      }
    } catch { throw new XcodeConfigurationError('XCODE_VIDEO_UNAVAILABLE', '视频文件缺失、内容变化、格式不支持或存储路径不安全；请重新上传 MP4。', 409) }
    const option = describeXcodeTemplate(template)
    const specification: IosXcodePreflight['specification'] = {
      schemaVersion: 1, preparationMode: 'xcode_project',
      template: { id: option.id, version: option.version, snapshotSha256: option.snapshotSha256 },
      build: { scheme: option.scheme, configuration: option.configuration, bundleId: option.bundleId },
      sdk: option.sdk, resources: option.resources, protocolId: option.protocolId, deviceId: device.id,
      videos: presentVideos.map(video => ({ artifactId: video.id, sha256: video.sha256, sizeBytes: video.sizeBytes })),
    }
    return { configurationValid: true, executionEnabled: false, checkedAt: new Date().toISOString(), specificationSha256: digest(specification), specification, blockers: blockers() }
  }
}
