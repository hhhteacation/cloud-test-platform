import { readFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { FastifyInstance } from 'fastify'

import { IosDeviceClient, IosDeviceOperationError } from '../execution/ios-device-client.js'
import type { AppConfig } from '../config.js'
import type { PlatformDatabase } from '../database.js'
import type { ProcessRunner } from '../process.js'

const EVIDENCE_FILES = new Set(['operation.json', 'syslog.txt', 'screenshot.png'])

function sessionTimestamp() {
  return new Date().toISOString().replaceAll(/[:.]/g, '-')
}

function maintenanceRoot(config: AppConfig, deviceId: string) {
  return path.join(config.dataDir, 'device-maintenance', deviceId)
}

function isSafeSessionId(value: string) {
  return /^[\w-]+$/.test(value) && !value.includes('..')
}

async function writeJson(targetPath: string, payload: unknown) {
  await writeFile(targetPath, JSON.stringify(payload, null, 2), 'utf8')
}

function statusCodeFor(code: string) {
  if (code === 'IOS_DEVICE_NOT_FOUND' || code === 'IOS_APP_NOT_INSTALLED') return 409
  if (code.startsWith('IOS_')) return 422
  return 500
}

/**
 * M2 device-level iOS app operations: install an uploaded IPA, launch a bundle
 * id, and collect syslog/screenshot evidence per operation session. These run
 * outside the task pipeline; the task-level execution lands in M3.
 */
export function registerIosDeviceRoutes(
  app: FastifyInstance,
  dependencies: { database: PlatformDatabase; config: AppConfig; runner: ProcessRunner },
) {
  const { database, config, runner } = dependencies

  app.post<{ Params: { deviceId: string }; Body: { artifactId?: string } }>(
    '/api/devices/:deviceId/ios/app/install',
    async (request, reply) => {
      const device = database.getDevice(request.params.deviceId)
      if (!device) return reply.code(404).send({ code: 'DEVICE_NOT_FOUND', message: '设备不存在' })
      if (device.platform !== 'ios') {
        return reply.code(409).send({ code: 'NOT_AN_IOS_DEVICE', message: '该操作仅支持 iOS 设备' })
      }
      const artifactId = request.body?.artifactId
      if (!artifactId) {
        return reply.code(400).send({ code: 'ARTIFACT_ID_REQUIRED', message: '缺少 artifactId' })
      }
      const artifact = database.getArtifact(artifactId)
      if (!artifact) return reply.code(404).send({ code: 'ARTIFACT_NOT_FOUND', message: 'IPA 素材不存在' })
      if (artifact.kind !== 'ipa') {
        return reply.code(409).send({ code: 'ARTIFACT_NOT_IPA', message: '该素材不是 IPA 安装包' })
      }

      const sessionId = `${sessionTimestamp()}-install`
      const sessionDir = path.join(maintenanceRoot(config, device.id), sessionId)
      await mkdir(sessionDir, { recursive: true })
      const client = new IosDeviceClient(device.serial!, runner)
      const startedAt = new Date().toISOString()
      try {
        const install = await client.installApp(artifact.storagePath)
        const record = {
          sessionId,
          operation: 'install',
          deviceId: device.id,
          deviceSerial: device.serial,
          artifactId,
          bundleId: artifact.packageName,
          status: 'succeeded',
          startedAt,
          finishedAt: new Date().toISOString(),
          output: install.rawOutput,
        }
        await writeJson(path.join(sessionDir, 'operation.json'), record)
        return reply.code(201).send(record)
      } catch (error) {
        const detail = error instanceof IosDeviceOperationError
          ? { code: error.code, message: error.message }
          : { code: 'IOS_INSTALL_FAILED', message: error instanceof Error ? error.message : String(error) }
        const record = {
          sessionId,
          operation: 'install',
          deviceId: device.id,
          deviceSerial: device.serial,
          artifactId,
          bundleId: artifact.packageName,
          status: 'failed',
          failureCode: detail.code,
          startedAt,
          finishedAt: new Date().toISOString(),
        }
        await writeJson(path.join(sessionDir, 'operation.json'), record)
        return reply.code(statusCodeFor(detail.code)).send({ ...detail, sessionId })
      }
    },
  )

  app.post<{ Params: { deviceId: string }; Body: { bundleId?: string } }>(
    '/api/devices/:deviceId/ios/app/launch',
    async (request, reply) => {
      const device = database.getDevice(request.params.deviceId)
      if (!device) return reply.code(404).send({ code: 'DEVICE_NOT_FOUND', message: '设备不存在' })
      if (device.platform !== 'ios') {
        return reply.code(409).send({ code: 'NOT_AN_IOS_DEVICE', message: '该操作仅支持 iOS 设备' })
      }
      const bundleId = request.body?.bundleId?.trim()
      if (!bundleId) {
        return reply.code(400).send({ code: 'BUNDLE_ID_REQUIRED', message: '缺少 bundleId' })
      }

      const sessionId = `${sessionTimestamp()}-launch`
      const sessionDir = path.join(maintenanceRoot(config, device.id), sessionId)
      await mkdir(sessionDir, { recursive: true })
      const client = new IosDeviceClient(device.serial!, runner)
      const startedAt = new Date().toISOString()
      try {
        const launch = await client.launchApp(bundleId)
        const [syslog, screenshotError] = await Promise.allSettled([
          client.sampleSyslog(6_000, { filter: bundleId.split('.').at(-1) }),
          client.captureScreenshot(path.join(sessionDir, 'screenshot.png')),
        ])
        const syslogSample = syslog.status === 'fulfilled' ? syslog.value : undefined
        const record = {
          sessionId,
          operation: 'launch',
          deviceId: device.id,
          deviceSerial: device.serial,
          bundleId,
          pid: launch.pid,
          status: 'succeeded',
          startedAt,
          finishedAt: new Date().toISOString(),
          launchOutput: launch.rawOutput,
          syslogLines: syslogSample ? syslogSample.text.split('\n').filter(Boolean).length : 0,
          syslogTruncated: syslogSample?.truncated ?? false,
          screenshotCaptured: screenshotError.status === 'fulfilled',
          ...(syslog.status === 'rejected'
            ? { syslogFailure: syslog.reason instanceof Error ? syslog.reason.message : String(syslog.reason) }
            : {}),
          ...(screenshotError.status === 'rejected'
            ? { screenshotFailure: screenshotError.reason instanceof Error ? screenshotError.reason.message : String(screenshotError.reason) }
            : {}),
        }
        if (syslogSample) {
          await writeFile(path.join(sessionDir, 'syslog.txt'), syslogSample.text, 'utf8')
        }
        await writeJson(path.join(sessionDir, 'operation.json'), record)
        return reply.code(201).send(record)
      } catch (error) {
        const detail = error instanceof IosDeviceOperationError
          ? { code: error.code, message: error.message }
          : { code: 'IOS_LAUNCH_FAILED', message: error instanceof Error ? error.message : String(error) }
        const record = {
          sessionId,
          operation: 'launch',
          deviceId: device.id,
          deviceSerial: device.serial,
          bundleId,
          status: 'failed',
          failureCode: detail.code,
          startedAt,
          finishedAt: new Date().toISOString(),
        }
        await writeJson(path.join(sessionDir, 'operation.json'), record)
        return reply.code(statusCodeFor(detail.code)).send({ ...detail, sessionId })
      }
    },
  )

  app.get<{ Params: { deviceId: string } }>(
    '/api/devices/:deviceId/ios/sessions',
    async (request, reply) => {
      const device = database.getDevice(request.params.deviceId)
      if (!device) return reply.code(404).send({ code: 'DEVICE_NOT_FOUND', message: '设备不存在' })
      const root = maintenanceRoot(config, device.id)
      let entries: string[] = []
      try {
        entries = (await readdir(root)).filter((name) => !name.startsWith('.'))
      } catch {
        return []
      }
      const sessions = await Promise.all(entries.map(async (sessionId) => {
        try {
          const record = JSON.parse(
            await readFile(path.join(root, sessionId, 'operation.json'), 'utf8'),
          ) as Record<string, unknown>
          return { sessionId, ...record }
        } catch {
          return { sessionId, operation: 'unknown', status: 'corrupted' as const }
        }
      }))
      return sessions.sort((a, b) => String(b.sessionId).localeCompare(String(a.sessionId)))
    },
  )

  app.get<{ Params: { deviceId: string; sessionId: string; file: string } }>(
    '/api/devices/:deviceId/ios/sessions/:sessionId/:file',
    async (request, reply) => {
      const { file } = request.params
      if (!EVIDENCE_FILES.has(file)) {
        return reply.code(404).send({ code: 'EVIDENCE_FILE_NOT_FOUND', message: '证据文件不存在' })
      }
      if (!isSafeSessionId(request.params.sessionId)) {
        return reply.code(404).send({ code: 'EVIDENCE_FILE_NOT_FOUND', message: '证据文件不存在' })
      }
      const targetPath = path.join(
        maintenanceRoot(config, request.params.deviceId),
        request.params.sessionId,
        file,
      )
      try {
        const content = await readFile(targetPath)
        if (file.endsWith('.png')) reply.type('image/png')
        else if (file.endsWith('.json')) reply.type('application/json')
        else reply.type('text/plain; charset=utf-8')
        return reply.send(content)
      } catch {
        return reply.code(404).send({ code: 'EVIDENCE_FILE_NOT_FOUND', message: '证据文件不存在' })
      }
    },
  )
}
