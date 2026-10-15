import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { DemoImportHostConfigReference } from './ios/demo-video-import-host-config.js'
import type { SignedBuildOptions } from './ios/signed-build.js'
import { bundledMediaTools } from './media-tools.js'

export interface AppConfig {
  host: '127.0.0.1' | '::1'
  port: number
  rootDir: string
  dataDir: string
  /** Administrator-owned template snapshots; never accepted from HTTP requests. */
  iosXcodeTemplatesDir?: string
  /** Server-owned cross-process iOS device fence directory. */
  iosXcodeDeviceFenceDir?: string
  /** Disabled unless explicit administrator-reviewed signing inputs are configured. */
  iosPlatformSignedBuild?: SignedBuildOptions
  /** Explicit reviewed file-only Host configuration. Absent means disabled. */
  iosDemoVideoImport?: DemoImportHostConfigReference
  databasePath: string
  artifactsDir: string
  tasksDir: string
  quarantineDir: string
  trashDir: string
  adbPath: string
  aaptPath: string
  ffmpegPath: string
  ffprobePath: string
  deviceSerial?: string
  maxApkBytes: number
  maxVideoBytes: number
  maxTaskVideos: number
  maxTaskInputVideoBytes: number
  minFreeDiskBytes: number
  maxConcurrentUploads: number
  taskOutputExpansionFactor?: number
  taskVideoRunOverheadBytes?: number
  maxProcessOutputBytes: number
  maxLogcatBytes: number
  processKillGraceMs: number
  endpointResolutionDeadlineMs: number
  attemptRecoveryDeadlineMs: number
  pollIntervalMs: number
  managedObservationAdoptionEnabled: boolean
  managedObservationAdoptionDeviceIds?: string[]
  /**
   * Files in this directory are pushed into the Morpho VideoStabilizerDataPack
   * directory before the batch launch. The APK self-copies its bundled configs
   * at process start and only activates the denoiser (feature=0xc) when
   * morpho_video_denoiser_setting.xml is already on disk at that moment
   * (2026-09-14 PJV110 verified: push after warm start + second launch = 0xc
   * and full completion). A missing directory means stabilizer-only runs.
   */
  morphoDataPackAssetsDir: string
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const projectRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${name} 必须是大于 0 的整数，当前值：${raw}`)
  }
  return value
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${name} 必须是大于 0 的数字，当前值：${raw}`)
  }
  return value
}

function strictBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean) {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = raw.trim().toLowerCase()
  if (value === 'true') return true
  if (value === 'false') return false
  throw new ConfigError(`${name} 必须显式配置为 true 或 false，当前值：${raw}`)
}

function csvValues(env: NodeJS.ProcessEnv, name: string) {
  return (env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean)
}

function loopbackHost(env: NodeJS.ProcessEnv): AppConfig['host'] {
  const value = env.API_HOST?.trim() || '127.0.0.1'
  if (value !== '127.0.0.1' && value !== '::1' && value !== 'localhost') {
    throw new ConfigError('Phase 0 仅允许本机访问，API_HOST 只能配置为 127.0.0.1、::1 或 localhost')
  }
  return value === 'localhost' ? '127.0.0.1' : value
}

function absoluteDataDir(env: NodeJS.ProcessEnv) {
  const configured = env.CLOUD_TEST_DATA_DIR?.trim()
  if (!configured) return path.join(projectRoot, 'data')
  if (!path.isAbsolute(configured)) {
    throw new ConfigError('CLOUD_TEST_DATA_DIR 必须是绝对路径，避免从不同目录启动时写入不同数据目录')
  }
  return path.normalize(configured)
}

function absoluteDirectory(env: NodeJS.ProcessEnv, name: string, fallback: string) {
  const configured = env[name]?.trim()
  if (!configured) return fallback
  if (!path.isAbsolute(configured)) {
    throw new ConfigError(`${name} 必须是绝对路径，当前值：${configured}`)
  }
  return path.normalize(configured)
}

function platformSignedBuildOptions(env: NodeJS.ProcessEnv, templatesRoot: string): SignedBuildOptions | undefined {
  if (!strictBoolean(env, 'IOS_PLATFORM_SIGNED_BUILD_ENABLED', false)) return undefined
  const required = (name: string) => { const value = env[name]; if (!value) throw new ConfigError(`平台签名构建需要 ${name}`); return value }
  const absolute = (name: string) => {
    const value = required(name)
    if (!path.isAbsolute(value) || path.resolve(value) !== value || value.includes('\\')) throw new ConfigError(`${name} 必须是规范绝对路径`)
    return value
  }
  const relative = (name: string) => {
    const value = required(name)
    if (path.isAbsolute(value) || value.includes('\\') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new ConfigError(`${name} 必须是安全相对路径`)
    return value
  }
  const digest = (name: string) => { const value = required(name); if (!/^[a-f0-9]{64}$/.test(value)) throw new ConfigError(`${name} 必须是 SHA-256`); return value }
  return {
    templatesRoot, buildsRoot: absolute('IOS_SIGNED_BUILD_OUTPUT_DIR'), developerDirectory: absolute('IOS_SIGNED_BUILD_DEVELOPER_DIR'),
    materialsRoot: absolute('IOS_SIGNING_MATERIALS_DIR'), scratchRoot: absolute('IOS_SIGNING_CHECK_SCRATCH_DIR'),
    materialsPolicyRelativePath: relative('IOS_SIGNING_POLICY_RELATIVE_PATH'), reviewedMaterialsPolicySha256: digest('IOS_SIGNING_POLICY_SHA256'),
    approvalRelativePath: relative('IOS_SIGNED_BUILD_APPROVAL_RELATIVE_PATH'), reviewedApprovalSha256: digest('IOS_SIGNED_BUILD_APPROVAL_SHA256'),
  }
}

function demoImportHostReference(env: NodeJS.ProcessEnv): DemoImportHostConfigReference | undefined {
  if (!strictBoolean(env, 'IOS_DEMO_IMPORT_ENABLED', false)) return undefined
  const file = env.IOS_DEMO_IMPORT_HOST_CONFIG_PATH
  const sha256 = env.IOS_DEMO_IMPORT_HOST_CONFIG_SHA256
  if (!file || !path.isAbsolute(file) || path.resolve(file) !== file || /[\\\x00-\x1f\x7f]/.test(file)
    || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ConfigError('IOS_DEMO_IMPORT_HOST_CONFIG_INVALID')
  }
  return Object.freeze({ path: file, sha256 })
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const androidSdk = env.ANDROID_SDK_ROOT ?? path.join(env.HOME ?? '', 'Library/Android/sdk')
  const dataDir = absoluteDataDir(env)
  const deviceSerial = env.ADB_SERIAL?.trim() || undefined
  const maxLogcatBytes = positiveInteger(env, 'MAX_LOGCAT_BYTES', 256 * 1024 * 1024)

  return {
    iosDemoVideoImport: demoImportHostReference(env),
    iosPlatformSignedBuild: platformSignedBuildOptions(env, absoluteDirectory(env, 'IOS_XCODE_TEMPLATES_DIR', path.join(dataDir, 'ios-templates'))),
    host: loopbackHost(env),
    port: positiveInteger(env, 'API_PORT', 3000),
    rootDir: projectRoot,
    dataDir,
    databasePath: path.join(dataDir, 'cloud-test.sqlite'),
    artifactsDir: path.join(dataDir, 'artifacts'),
    tasksDir: path.join(dataDir, 'tasks'),
    quarantineDir: path.join(dataDir, '.quarantine'),
    trashDir: path.join(dataDir, '.trash'),
    adbPath: env.ADB_PATH?.trim() || path.join(androidSdk, 'platform-tools/adb'),
    aaptPath: env.AAPT_PATH?.trim() || path.join(androidSdk, 'build-tools/36.0.0/aapt'),
    ffmpegPath: env.FFMPEG_PATH?.trim() || bundledMediaTools.ffmpegPath,
    ffprobePath: env.FFPROBE_PATH?.trim() || bundledMediaTools.ffprobePath,
    deviceSerial,
    maxApkBytes: positiveInteger(env, 'MAX_APK_BYTES', 1024 * 1024 * 1024),
    maxVideoBytes: positiveInteger(env, 'MAX_VIDEO_BYTES', 4 * 1024 * 1024 * 1024),
    maxTaskVideos: positiveInteger(env, 'MAX_TASK_VIDEOS', 10),
    maxTaskInputVideoBytes: positiveInteger(env, 'MAX_TASK_INPUT_VIDEO_BYTES', 10 * 1024 * 1024 * 1024),
    minFreeDiskBytes: positiveInteger(env, 'MIN_FREE_DISK_BYTES', 10 * 1024 * 1024 * 1024),
    maxConcurrentUploads: positiveInteger(env, 'MAX_CONCURRENT_UPLOADS', 2),
    taskOutputExpansionFactor: positiveNumber(env, 'TASK_OUTPUT_EXPANSION_FACTOR', 1.5),
    taskVideoRunOverheadBytes: positiveInteger(env, 'TASK_VIDEO_RUN_OVERHEAD_BYTES', maxLogcatBytes + 64 * 1024 * 1024),
    maxProcessOutputBytes: positiveInteger(env, 'MAX_PROCESS_OUTPUT_BYTES', 4 * 1024 * 1024),
    maxLogcatBytes,
    processKillGraceMs: positiveInteger(env, 'PROCESS_KILL_GRACE_MS', 3000),
    endpointResolutionDeadlineMs: positiveInteger(env, 'ENDPOINT_RESOLUTION_DEADLINE_MS', 15_000),
    attemptRecoveryDeadlineMs: positiveInteger(env, 'ATTEMPT_RECOVERY_DEADLINE_MS', 15_000),
    pollIntervalMs: positiveInteger(env, 'POLL_INTERVAL_MS', 1000),
    managedObservationAdoptionEnabled: strictBoolean(env, 'MANAGED_OBSERVATION_ADOPTION_ENABLED', false),
    managedObservationAdoptionDeviceIds: csvValues(env, 'MANAGED_OBSERVATION_ADOPTION_DEVICE_IDS'),
    iosXcodeTemplatesDir: absoluteDirectory(env, 'IOS_XCODE_TEMPLATES_DIR', path.join(dataDir, 'ios-templates')),
    iosXcodeDeviceFenceDir: absoluteDirectory(env, 'IOS_XCODE_DEVICE_FENCE_DIR', path.join(dataDir, 'ios-device-fences')),
    morphoDataPackAssetsDir: absoluteDirectory(
      env,
      'MORPHO_DATA_PACK_ASSETS_DIR',
      path.join(dataDir, 'morpho-data-pack-assets'),
    ),
  }
}

export const config = loadConfig()
export const databasePath = config.databasePath
export const artifactsDir = config.artifactsDir
export const tasksDir = config.tasksDir
