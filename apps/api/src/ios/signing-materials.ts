import { X509Certificate } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { type ProcessRunner } from '../process.js'
import { checkedFile, checkedRoot } from './xcode-inputs.js'

const hashPattern = /^[a-f0-9]{64}$/
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const udidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{8}-[a-f0-9]{16})$/i
const RESERVE_MS = 60 * 60 * 1000
const PROFILE_LIMIT = 2 * 1024 * 1024

export interface SigningTemplateBinding {
  id: string
  version: string
  registrationSha256: string
  bundleId: string
}

/** Explicit administrator policy, never populated from an HTTP request or discovered identities. */
export interface SigningMaterialsPolicy {
  schemaVersion: 1
  mode: 'development'
  template: SigningTemplateBinding
  teamId: string
  applicationIdentifierPrefix: string
  certificate: { path: string; sha256: string }
  profile: { path: string; sha256: string; uuid: string }
  devices: { deviceId: string; udid: string }[]
}

export interface SigningMaterialsResult {
  schemaVersion: 1
  purpose: 'signing_materials_metadata_preflight'
  status: 'not_configured' | 'blocked' | 'metadata_matches'
  checkedAt: string
  policySha256?: string
  metadataMatches: boolean
  signingAuthorized: false
  installAuthorized: false
  keychainAccessed: false
  profileCmsSignature: 'not_checked' | 'verified_without_trust_chain'
  effectiveProfileAuthorization: 'not_checked'
  failures: { code: string; message: string }[]
  remainingGates: string[]
}

class MaterialsError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
function fail(code: string, message: string): never { throw new MaterialsError(code, message) }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_POLICY', '签名资料策略结构无效。')
  return value as Record<string, unknown>
}
function keys(value: unknown, names: string[]) {
  const record = object(value)
  if (Object.keys(record).length !== names.length || names.some(name => !Object.hasOwn(record, name))) fail('INVALID_POLICY', '签名资料策略包含缺失或未知字段。')
  return record
}
function relative(value: unknown): value is string {
  return typeof value === 'string' && !!value && !path.isAbsolute(value) && !value.includes('\\') && value.split('/').every(part => !!part && part !== '.' && part !== '..')
}
function pinnedFile(value: unknown, extra: string[] = []) {
  const record = keys(value, ['path', 'sha256', ...extra])
  if (!relative(record.path) || typeof record.sha256 !== 'string' || !hashPattern.test(record.sha256)) fail('INVALID_POLICY', '资料必须使用受控根目录内的相对路径及 SHA-256。')
  return record
}
export function parseSigningMaterialsPolicy(bytes: Buffer, binding: SigningTemplateBinding): SigningMaterialsPolicy {
  const policy = keys(JSON.parse(bytes.toString('utf8')), ['schemaVersion', 'mode', 'template', 'teamId', 'applicationIdentifierPrefix', 'certificate', 'profile', 'devices'])
  const template = keys(policy.template, ['id', 'version', 'registrationSha256', 'bundleId'])
  if (policy.schemaVersion !== 1 || policy.mode !== 'development') fail('UNSUPPORTED_SIGNING_MODE', '首期仅检查 development 描述文件资料。')
  if (Object.entries(binding).some(([key, value]) => template[key] !== value)) fail('TEMPLATE_POLICY_MISMATCH', '签名资料策略与已审查工程版本或应用标识不一致。')
  for (const name of ['teamId', 'applicationIdentifierPrefix']) {
    if (typeof policy[name] !== 'string' || !/^[A-Z0-9]{10}$/.test(policy[name])) fail('INVALID_POLICY', 'Team 与 App ID Prefix 必须分别显式配置。')
  }
  pinnedFile(policy.certificate)
  const profile = pinnedFile(policy.profile, ['uuid'])
  if (typeof profile.uuid !== 'string' || !uuidPattern.test(profile.uuid)) fail('INVALID_POLICY', '描述文件 UUID 无效。')
  if (!Array.isArray(policy.devices) || !policy.devices.length || policy.devices.length > 32) fail('INVALID_POLICY', '必须显式审批 1–32 个目标设备。')
  const policyDevices = policy.devices as unknown[]
  const ids = new Set<string>(), udids = new Set<string>()
  for (const raw of policyDevices) {
    const device = keys(raw, ['deviceId', 'udid'])
    const deviceId = device.deviceId, udid = device.udid
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(deviceId) || typeof udid !== 'string' || !udidPattern.test(udid)) fail('INVALID_POLICY', '目标设备档案 ID 或 UDID 无效。')
    if (ids.has(deviceId) || udids.has(udid.toUpperCase())) fail('INVALID_POLICY', '目标设备存在重复档案或 UDID。')
    ids.add(deviceId); udids.add(udid.toUpperCase())
  }
  return policy as unknown as SigningMaterialsPolicy
}

// Whitelisted conversion only. Do not log the decoded plist, certificates, UDIDs or process output.
// plistlib supports dates/data; plutil JSON conversion of the entire plist does not.
const PROFILE_READER = String.raw`
import base64, datetime, json, os, plistlib, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd, 'rb') as f:
    st = os.fstat(f.fileno())
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 2097152:
        raise ValueError('unsafe payload')
    p = plistlib.loads(f.read(2097153))
def date(k):
    v = p[k]
    if not isinstance(v, datetime.datetime): raise ValueError('invalid date')
    return v.replace(tzinfo=datetime.timezone.utc).isoformat()
certs = p['DeveloperCertificates']
if not isinstance(certs, list) or not 1 <= len(certs) <= 16 or any(not isinstance(c, bytes) or len(c) > 65536 for c in certs):
    raise ValueError('invalid certificates')
print(json.dumps({
    'uuid': p['UUID'], 'createdAt': date('CreationDate'), 'expiresAt': date('ExpirationDate'),
    'teams': p['TeamIdentifier'], 'prefixes': p['ApplicationIdentifierPrefix'], 'platforms': p['Platform'],
    'devices': p.get('ProvisionedDevices'), 'allDevices': p.get('ProvisionsAllDevices', False),
    'certificates': [base64.b64encode(c).decode('ascii') for c in certs], 'entitlements': p['Entitlements'],
    'hasDerProfile': isinstance(p.get('DER-Encoded-Profile'), bytes)
}, separators=(',', ':')))
`

/**
 * Public DER certificate + pinned provisioning profile inspection. No keychain/private-key access,
 * signing/build/install/device commands, DB writes or execution authorization. The traditional plist
 * is only diagnostic metadata: CMS signer trust and effective DER authorization remain UNCHECKED.
 */
export class IosSigningMaterialsService {
  constructor(
    options: { materialsRoot?: string; policyRelativePath?: string; reviewedPolicySha256?: string; scratchRoot: string },
    template: SigningTemplateBinding,
    private readonly runner: ProcessRunner,
    private readonly clock: () => number = Date.now,
  ) { this.options = structuredClone(options); this.template = structuredClone(template) }
  private readonly options: { materialsRoot?: string; policyRelativePath?: string; reviewedPolicySha256?: string; scratchRoot: string }
  private readonly template: SigningTemplateBinding

  async check(signal?: AbortSignal): Promise<SigningMaterialsResult> {
    const result: SigningMaterialsResult = {
      schemaVersion: 1, purpose: 'signing_materials_metadata_preflight', status: 'blocked', checkedAt: new Date(this.clock()).toISOString(),
      metadataMatches: false, signingAuthorized: false, installAuthorized: false, keychainAccessed: false,
      profileCmsSignature: 'not_checked', effectiveProfileAuthorization: 'not_checked', failures: [],
      remainingGates: ['APPLE_PROFILE_TRUST_AND_EFFECTIVE_AUTHORIZATION', 'SIGNING_IDENTITY_PRIVATE_KEY', 'SIGNED_PRODUCT_ACCEPTANCE', 'TRUSTED_DEVICE_BINDING_AND_READINESS', 'FORMAL_DISPATCH_AND_REPORT'],
    }
    let work: string | undefined
    try {
      if (signal?.aborted) fail('SIGNING_CHECK_CANCELLED', '签名资料检查已取消。')
      const { materialsRoot, policyRelativePath, reviewedPolicySha256, scratchRoot } = this.options
      if (!materialsRoot && !policyRelativePath && !reviewedPolicySha256) {
        result.status = 'not_configured'
        fail('SIGNING_MATERIALS_NOT_CONFIGURED', '尚未配置管理员审批的签名资料；不会自动查找或使用本机证书。')
      }
      if (!materialsRoot || !path.isAbsolute(materialsRoot) || !relative(policyRelativePath) || !reviewedPolicySha256 || !hashPattern.test(reviewedPolicySha256) || !path.isAbsolute(scratchRoot)) fail('INVALID_ADMIN_CONFIGURATION', '签名资料根目录、策略路径、审批摘要或临时目录配置无效。')
      const materialDirectory = path.resolve(materialsRoot), scratchDirectory = path.resolve(scratchRoot)
      if (materialDirectory === scratchDirectory || materialDirectory.startsWith(`${scratchDirectory}${path.sep}`) || scratchDirectory.startsWith(`${materialDirectory}${path.sep}`)) fail('INVALID_ADMIN_CONFIGURATION', '签名资料与临时目录必须相互独立。')
      await this.privateRoot(materialDirectory)
      const policy = parseSigningMaterialsPolicy(await this.readPinned(materialDirectory, policyRelativePath, reviewedPolicySha256, 32 * 1024), this.template)
      result.policySha256 = reviewedPolicySha256
      const certificate = await this.readPinned(materialDirectory, policy.certificate.path, policy.certificate.sha256, 64 * 1024)
      const cert = new X509Certificate(certificate)
      if (!cert.raw.equals(certificate) || cert.ca || !cert.subject.split('\n').includes(`OU=${policy.teamId}`) || !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.3')) fail('CERTIFICATE_POLICY_MISMATCH', '证书必须为目标 Team 的 DER 代码签名叶证书。')
      const profile = await this.readPinned(materialDirectory, policy.profile.path, policy.profile.sha256, PROFILE_LIMIT)
      if (signal?.aborted) fail('SIGNING_CHECK_CANCELLED', '签名资料检查已取消。')
      await checkedRoot(path.dirname(scratchDirectory))
      await mkdir(scratchDirectory, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
      await this.privateRoot(scratchDirectory)
      work = await mkdtemp(path.join(scratchDirectory, 'materials-'))
      await writeFile(path.join(work, 'profile.cms'), profile, { flag: 'wx', mode: 0o600 })
      const run = async (tool: string, args: string[]) => {
        if (signal?.aborted) fail('SIGNING_CHECK_CANCELLED', '签名资料检查已取消。')
        const observed = await this.runner.run('/usr/bin/env', [
          '-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', `HOME=${work}`, `TMPDIR=${work}/`, 'OPENSSL_CONF=/dev/null', 'LANG=C', tool, ...args,
        ], { cwd: work, timeoutMs: 30_000, killGraceMs: 3000, maxOutputBytes: PROFILE_LIMIT, maxStdoutBytes: PROFILE_LIMIT, signal })
        if (signal?.aborted) fail('SIGNING_CHECK_CANCELLED', '签名资料检查已取消。')
        if (observed.code !== 0 || observed.stdoutTruncated || observed.stderrTruncated) fail('SIGNING_OBSERVATION_FAILED', '资料解析或观测不完整；不能认为检查通过。')
        return observed.stdout
      }
      // -noverify skips certificate-chain trust ONLY, not the CMS content signature check.
      // That distinction is explicit in the result; this never grants signing authorization.
      await run('/usr/bin/openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', 'profile.cms', '-noverify', '-out', 'payload.plist', '-signer', 'signer.pem'])
      const signer = await readFile(path.join(work, 'signer.pem'), 'utf8')
      if ((signer.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1) fail('INVALID_CMS_SIGNER', '必须观测到唯一 CMS 签名者；不授予其信任。')
      new X509Certificate(signer)
      result.profileCmsSignature = 'verified_without_trust_chain'
      const metadata = object(JSON.parse(await run('/usr/bin/python3', ['-I', '-S', '-c', PROFILE_READER, path.join(work, 'payload.plist')])))
      this.matchMetadata(metadata, policy, certificate, cert, this.clock())
      result.metadataMatches = true
      result.status = 'metadata_matches'
    } catch (error) {
      result.failures.push(error instanceof MaterialsError
        ? { code: error.code, message: error.message }
        : { code: 'SIGNING_MATERIALS_CHECK_FAILED', message: '签名资料读取、CMS 校验或元信息解析失败；未授予任何签名或安装权限。' })
    } finally {
      if (work) {
        try { await rm(work, { recursive: true, force: true }) }
        catch {
          result.status = 'blocked'; result.metadataMatches = false
          result.failures.push({ code: 'SIGNING_TEMP_CLEANUP_FAILED', message: '临时资料清理失败，请由管理员处理受控临时目录。' })
        }
      }
    }
    return result
  }

  private async privateRoot(root: string) {
    await checkedRoot(root)
    const stat = await lstat(root)
    if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail('UNSAFE_MATERIALS_DIRECTORY', '签名资料和临时根目录必须属于当前用户，且权限为私有目录。')
  }
  private async readPinned(root: string, filename: string, expectedSha: string, maximum: number) {
    const absolute = path.join(root, filename)
    const stat = await lstat(absolute)
    if (stat.size <= 0 || stat.size > maximum || (stat.mode & 0o022) !== 0) fail('UNSAFE_SIGNING_INPUT', '资料大小或权限不符合限制。')
    return (await checkedFile(root, absolute, stat.size, expectedSha, true))!
  }
  private matchMetadata(p: Record<string, unknown>, policy: SigningMaterialsPolicy, certificate: Buffer, cert: X509Certificate, now: number) {
    const exactArray = (value: unknown, expected: string) => Array.isArray(value) && value.length === 1 && value[0] === expected
    if (typeof p.uuid !== 'string' || p.uuid.toUpperCase() !== policy.profile.uuid.toUpperCase() || !exactArray(p.teams, policy.teamId) || !exactArray(p.prefixes, policy.applicationIdentifierPrefix) || !exactArray(p.platforms, 'iOS')) fail('PROFILE_IDENTITY_MISMATCH', '描述文件 UUID、Team、App ID Prefix 或平台与审批不一致。')
    const created = typeof p.createdAt === 'string' ? Date.parse(p.createdAt) : NaN
    const expires = typeof p.expiresAt === 'string' ? Date.parse(p.expiresAt) : NaN
    if (![now, created, expires, Date.parse(cert.validFrom), Date.parse(cert.validTo)].every(Number.isFinite) || created > now || Date.parse(cert.validFrom) > now || expires < now + RESERVE_MS || Date.parse(cert.validTo) < now + RESERVE_MS) fail('SIGNING_MATERIALS_EXPIRED', '描述文件或证书未生效、已过期或有效期不足 1 小时。')
    if (p.allDevices !== false || !Array.isArray(p.devices) || !p.devices.length || p.devices.length > 256 || p.devices.some(value => typeof value !== 'string' || !udidPattern.test(value))) fail('UNSUPPORTED_PROFILE_DISTRIBUTION', '首期要求显式设备列表；不接受企业全设备或商店描述文件。')
    const profileDevices = p.devices as string[]
    const provisioned = new Set(profileDevices.map(value => value.toUpperCase()))
    if (provisioned.size !== profileDevices.length || policy.devices.some(device => !provisioned.has(device.udid.toUpperCase()))) fail('PROFILE_DEVICE_NOT_ALLOWED', '描述文件设备列表重复或未覆盖全部审批设备。')
    if (!Array.isArray(p.certificates) || p.certificates.length > 16 || !p.certificates.some(value => typeof value === 'string' && Buffer.from(value, 'base64').equals(certificate))) fail('PROFILE_CERTIFICATE_MISMATCH', '审批证书不在描述文件授权证书列表中。')
    const entitlements = object(p.entitlements)
    const appId = `${policy.applicationIdentifierPrefix}.${policy.template.bundleId}`
    if (entitlements['application-identifier'] !== appId || entitlements['com.apple.developer.team-identifier'] !== policy.teamId || entitlements['get-task-allow'] !== true) fail('PROFILE_ENTITLEMENTS_MISMATCH', '首期仅支持精确 App ID、匹配 Team 且允许调试的 development 资料；不接受通配 App ID。')
    // Profile grants are not requested App entitlements. Never copy this dict into a signing command.
    // DER-Encoded-Profile remains unparsed: metadata_matches must NOT become an execution gate.
  }
}
