import { execFile as execFileCallback } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BoundedProcessRunner, ProcessError, type ProcessRunner } from '../process.js'
import { IosSigningMaterialsService, type SigningMaterialsPolicy, type SigningTemplateBinding } from './signing-materials.js'

// Synthetic public certificate only, never a real developer identity; no private key is stored here.
import { publicCertificate } from './test-support/synthetic-signing-certificate.js'
const publicCert = new X509Certificate(publicCertificate)
const now = Date.parse(publicCert.validFrom) + 60_000
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const binding: SigningTemplateBinding = { id: 'reviewed-demo', version: 'v1', bundleId: 'com.example.demo', registrationSha256: 'a'.repeat(64) }
const dirs: string[] = []
const execFile = promisify(execFileCallback)

async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ios-signing-materials-'))); dirs.push(base)
  const materialsRoot = path.join(base, 'materials'), scratchRoot = path.join(base, 'scratch')
  await mkdir(materialsRoot, { mode: 0o700 })
  await writeFile(path.join(materialsRoot, 'developer.cer'), publicCertificate, { mode: 0o600 })
  await writeFile(path.join(materialsRoot, 'development.mobileprovision'), 'pinned-profile-bytes', { mode: 0o600 })
  const policy: SigningMaterialsPolicy = {
    schemaVersion: 1, mode: 'development', template: { ...binding }, teamId: 'TESTTEAM01', applicationIdentifierPrefix: 'OLDPREFIX1',
    certificate: { path: 'developer.cer', sha256: sha(publicCertificate) },
    profile: { path: 'development.mobileprovision', sha256: sha('pinned-profile-bytes'), uuid: '11111111-2222-3333-4444-555555555555' },
    devices: [{ deviceId: 'iphone-test', udid: '00008030-001544522E60802E' }],
  }
  const metadata: Record<string, unknown> = {
    uuid: policy.profile.uuid, createdAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(),
    teams: [policy.teamId], prefixes: [policy.applicationIdentifierPrefix], platforms: ['iOS'],
    devices: [policy.devices[0].udid], allDevices: false, certificates: [publicCertificate.toString('base64')], hasDerProfile: true,
    entitlements: { 'application-identifier': `${policy.applicationIdentifierPrefix}.${binding.bundleId}`, 'com.apple.developer.team-identifier': policy.teamId, 'get-task-allow': true },
  }
  const runner = vi.fn<ProcessRunner['run']>(async (_command, args, options) => {
    if (args.includes('/usr/bin/openssl')) {
      await writeFile(path.join(options!.cwd!, 'signer.pem'), publicCert.toString())
      await writeFile(path.join(options!.cwd!, 'payload.plist'), 'mock-payload')
      return { code: 0, stdout: '', stderr: 'CMS Verification successful' }
    }
    return { code: 0, stdout: JSON.stringify(metadata), stderr: '' }
  })
  const service = async (overrides: Partial<ConstructorParameters<typeof IosSigningMaterialsService>[0]> = {}, clock: () => number = () => now) => {
    const bytes = JSON.stringify(policy)
    await writeFile(path.join(materialsRoot, 'policy.json'), bytes, { mode: 0o600 })
    return new IosSigningMaterialsService({ materialsRoot, scratchRoot, policyRelativePath: 'policy.json', reviewedPolicySha256: sha(bytes), ...overrides }, binding, { run: runner }, clock)
  }
  return { base, materialsRoot, scratchRoot, policy, metadata, runner, service }
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

describe('explicit signing public-material metadata preflight', () => {
  it('reports missing configuration without discovering identities or running tools', async () => {
    const runner = { run: vi.fn() }
    const result = await new IosSigningMaterialsService({ scratchRoot: '/unused' }, binding, runner).check()
    expect(result).toMatchObject({ status: 'not_configured', signingAuthorized: false, installAuthorized: false, keychainAccessed: false })
    expect(result.failures[0].code).toBe('SIGNING_MATERIALS_NOT_CONFIGURED')
    expect(runner.run).not.toHaveBeenCalled()
  })
  it('matches separate Team/App ID Prefix and all approved devices without issuing authorization', async () => {
    const f = await fixture(), result = await (await f.service()).check()
    expect(result).toMatchObject({ status: 'metadata_matches', metadataMatches: true, signingAuthorized: false, installAuthorized: false, keychainAccessed: false, profileCmsSignature: 'verified_without_trust_chain', effectiveProfileAuthorization: 'not_checked', failures: [] })
    expect(result.remainingGates).toContain('APPLE_PROFILE_TRUST_AND_EFFECTIVE_AUTHORIZATION')
    expect(result.remainingGates).toContain('SIGNING_IDENTITY_PRIVATE_KEY')
    const serialized = JSON.stringify(result)
    for (const secret of [f.materialsRoot, f.policy.teamId, f.policy.devices[0].udid, publicCertificate.toString('base64'), 'mock-payload']) expect(serialized).not.toContain(secret)
    expect(await readdir(f.scratchRoot)).toEqual([])
  })
  it('uses only fixed bounded tools in a clean environment, never security/keychain/codesign/xcode/device commands', async () => {
    const f = await fixture(); await (await f.service()).check()
    expect(f.runner).toHaveBeenCalledTimes(2)
    for (const [command, args, options] of f.runner.mock.calls) {
      expect(command).toBe('/usr/bin/env'); expect(args[0]).toBe('-i')
      expect(args).toContain('OPENSSL_CONF=/dev/null')
      expect(args.join(' ')).not.toMatch(/\/usr\/bin\/security|codesign|xcodebuild|devicectl|idevice|find-identity|p12/)
      expect(options).toMatchObject({ timeoutMs: 30_000, maxOutputBytes: 2 * 1024 * 1024, killGraceMs: 3000 })
    }
    expect(f.runner.mock.calls[0][1]).toContain('-noverify')
    expect(f.runner.mock.calls[1][1]).toContain('-I')
    expect(f.runner.mock.calls[1][1]).toContain('-S')
  })
  it('requires the administrator digest of the policy file, not just its contents', async () => {
    const f = await fixture()
    const result = await (await f.service({ reviewedPolicySha256: 'f'.repeat(64) })).check()
    expect(result.status).toBe('blocked'); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['schema', 'mode', 'extra', 'version', 'certificate-path', 'duplicate-device'])('rejects unsupported policy: %s', async kind => {
    const f = await fixture()
    if (kind === 'schema') (f.policy as { schemaVersion: number }).schemaVersion = 2
    if (kind === 'mode') (f.policy as { mode: string }).mode = 'enterprise'
    if (kind === 'extra') Object.assign(f.policy, { password: 'must-not-be-read' })
    if (kind === 'version') f.policy.template.version = 'different'
    if (kind === 'certificate-path') f.policy.certificate.path = '../outside.cer'
    if (kind === 'duplicate-device') f.policy.devices.push({ ...f.policy.devices[0], deviceId: 'another' })
    expect((await (await f.service()).check()).status).toBe('blocked'); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['wrong-team', 'pem-not-der', 'trailing-bytes', 'not-a-certificate'])('rejects a certificate that is not the approved Team DER leaf: %s', async kind => {
    const f = await fixture()
    let bytes = publicCertificate
    if (kind === 'wrong-team') f.policy.teamId = 'WRONGTEAM1'
    if (kind === 'pem-not-der') bytes = Buffer.from(publicCert.toString())
    if (kind === 'trailing-bytes') bytes = Buffer.concat([publicCertificate, Buffer.from('unexpected')])
    if (kind === 'not-a-certificate') bytes = Buffer.from('not certificate data')
    f.policy.certificate.sha256 = sha(bytes)
    await writeFile(path.join(f.materialsRoot, 'developer.cer'), bytes)
    const result = await (await f.service()).check()
    expect(result.status).toBe('blocked'); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['certificate-changed', 'profile-changed', 'file-symlink', 'file-hardlink', 'parent-symlink', 'writable-file', 'open-root', 'overlapping-scratch'])('rejects unsafe or unpinned inputs: %s', async kind => {
    const f = await fixture()
    if (kind === 'certificate-changed') await writeFile(path.join(f.materialsRoot, 'developer.cer'), 'substituted')
    if (kind === 'profile-changed') await writeFile(path.join(f.materialsRoot, 'development.mobileprovision'), 'substituted')
    if (kind === 'file-symlink') { await rm(path.join(f.materialsRoot, 'developer.cer')); await symlink('/not/read', path.join(f.materialsRoot, 'developer.cer')) }
    if (kind === 'file-hardlink') await link(path.join(f.materialsRoot, 'developer.cer'), path.join(f.base, 'alias'))
    if (kind === 'parent-symlink') { await symlink(f.materialsRoot, path.join(f.materialsRoot, 'linked')); f.policy.certificate.path = 'linked/developer.cer' }
    if (kind === 'writable-file') await chmod(path.join(f.materialsRoot, 'developer.cer'), 0o666)
    if (kind === 'open-root') await chmod(f.materialsRoot, 0o755)
    const service = await f.service(kind === 'overlapping-scratch' ? { scratchRoot: `${f.materialsRoot}/../materials/child` } : {})
    expect((await service.check()).status).toBe('blocked'); expect(f.runner).not.toHaveBeenCalled()
  })
  it.each(['uuid', 'team', 'prefix', 'platform', 'future', 'expired', 'near-expiry', 'enterprise', 'store', 'missing-device', 'wrong-cert', 'wildcard-app', 'wrong-entitlement-team', 'distribution'])('rejects inconsistent metadata: %s', async kind => {
    const f = await fixture(), m = f.metadata, entitlements = m.entitlements as Record<string, unknown>
    if (kind === 'uuid') m.uuid = 'AAAAAAAA-2222-3333-4444-555555555555'
    if (kind === 'team') m.teams = ['WRONGTEAM1']
    if (kind === 'prefix') m.prefixes = [f.policy.teamId]
    if (kind === 'platform') m.platforms = ['OSX']
    if (kind === 'future') m.createdAt = new Date(now + 1).toISOString()
    if (kind === 'expired') m.expiresAt = new Date(now - 1).toISOString()
    if (kind === 'near-expiry') m.expiresAt = new Date(now + 3599_999).toISOString()
    if (kind === 'enterprise') m.allDevices = true
    if (kind === 'store') m.devices = undefined
    if (kind === 'missing-device') m.devices = ['00008030-0000000000000000']
    if (kind === 'wrong-cert') m.certificates = [Buffer.from('wrong-cert').toString('base64')]
    if (kind === 'wildcard-app') entitlements['application-identifier'] = `${f.policy.applicationIdentifierPrefix}.*`
    if (kind === 'wrong-entitlement-team') entitlements['com.apple.developer.team-identifier'] = 'WRONGTEAM1'
    if (kind === 'distribution') entitlements['get-task-allow'] = false
    const result = await (await f.service()).check()
    expect(result).toMatchObject({ status: 'blocked', metadataMatches: false, signingAuthorized: false })
    expect(result.failures).toHaveLength(1); expect(await readdir(f.scratchRoot)).toEqual([])
  })
  it('rechecks validity after process observation instead of using an old preflight clock', async () => {
    const f = await fixture(); let reads = 0
    const result = await (await f.service({}, () => ++reads === 1 ? now : now + 10 * 365 * 86400_000)).check()
    expect(result.failures[0].code).toBe('SIGNING_MATERIALS_EXPIRED')
  })
  it.each(['throw', 'truncated', 'nonzero', 'invalid-json', 'no-signer'])('fails closed on observation errors and cleans transient material: %s', async kind => {
    const f = await fixture(), original = f.runner.getMockImplementation()!
    f.runner.mockImplementation(async (command, args, options) => {
      if (kind === 'throw') throw new ProcessError('secret local path and profile contents', command, args, { code: 1, stdout: 'private profile', stderr: 'private details' })
      const value = await original(command, args, options)
      if (kind === 'truncated') return { ...value, stdoutTruncated: true }
      if (kind === 'nonzero') return { ...value, code: 65 }
      if (kind === 'invalid-json' && args.includes('/usr/bin/python3')) return { ...value, stdout: 'not json' }
      if (kind === 'no-signer' && args.includes('/usr/bin/openssl')) await writeFile(path.join(options!.cwd!, 'signer.pem'), '')
      return value
    })
    const result = await (await f.service()).check()
    expect(result.status).toBe('blocked'); expect(await readdir(f.scratchRoot)).toEqual([])
    expect(JSON.stringify(result)).not.toMatch(/secret local path|private profile|private details/)
  })
  it('does not read or run tools when already cancelled', async () => {
    const f = await fixture(), abort = new AbortController(); abort.abort()
    const result = await (await f.service()).check(abort.signal)
    expect(result.failures[0].code).toBe('SIGNING_CHECK_CANCELLED'); expect(f.runner).not.toHaveBeenCalled()
  })
  it('does not accept cancellation during decoding even if the tool returns code zero', async () => {
    const f = await fixture(), original = f.runner.getMockImplementation()!, abort = new AbortController()
    f.runner.mockImplementation(async (command, args, options) => { const value = await original(command, args, options); abort.abort(); return value })
    expect((await (await f.service()).check(abort.signal)).failures[0].code).toBe('SIGNING_CHECK_CANCELLED')
    expect(await readdir(f.scratchRoot)).toEqual([])
  })
  it.skipIf(process.platform !== 'darwin')('inspects a synthetic CMS with real tools, rejects altered content, and still never grants signing', async () => {
    const f = await fixture()
    const config = '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Synthetic Test Only\nOU=TESTTEAM01\n[ext]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n'
    await writeFile(path.join(f.base, 'openssl.cnf'), config)
    await execFile('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', path.join(f.base, 'openssl.cnf'), '-keyout', path.join(f.base, 'test.key'), '-out', path.join(f.base, 'test.pem')], { timeout: 30_000 })
    await execFile('/usr/bin/openssl', ['x509', '-in', path.join(f.base, 'test.pem'), '-outform', 'DER', '-out', path.join(f.materialsRoot, 'developer.cer')])
    const cert = await readFile(path.join(f.materialsRoot, 'developer.cer'))
    f.policy.certificate.sha256 = sha(cert)
    const createPlist = `import datetime, plistlib, sys\nc=bytes.fromhex(sys.argv[2])\nnow=datetime.datetime.utcnow()\np={'UUID':'${f.policy.profile.uuid}','CreationDate':now-datetime.timedelta(minutes=1),'ExpirationDate':now+datetime.timedelta(days=1),'TeamIdentifier':['TESTTEAM01'],'ApplicationIdentifierPrefix':['OLDPREFIX1'],'Platform':['iOS'],'ProvisionedDevices':['00008030-001544522E60802E'],'DeveloperCertificates':[c],'Entitlements':{'application-identifier':'OLDPREFIX1.com.example.demo','com.apple.developer.team-identifier':'TESTTEAM01','get-task-allow':True},'DER-Encoded-Profile':b'synthetic-not-an-effective-authorization'}\nopen(sys.argv[1],'wb').write(plistlib.dumps(p))`
    const plist = path.join(f.base, 'profile.plist'), profile = path.join(f.materialsRoot, 'development.mobileprovision')
    await execFile('/usr/bin/python3', ['-I', '-S', '-c', createPlist, plist, cert.toString('hex')])
    await execFile('/usr/bin/openssl', ['cms', '-sign', '-binary', '-nodetach', '-in', plist, '-signer', path.join(f.base, 'test.pem'), '-inkey', path.join(f.base, 'test.key'), '-outform', 'DER', '-out', profile])
    f.policy.profile.sha256 = sha(await readFile(profile))
    const policyBytes = JSON.stringify(f.policy)
    await writeFile(path.join(f.materialsRoot, 'policy.json'), policyBytes)
    const makeReal = () => new IosSigningMaterialsService({ materialsRoot: f.materialsRoot, policyRelativePath: 'policy.json', reviewedPolicySha256: sha(JSON.stringify(f.policy)), scratchRoot: f.scratchRoot }, binding, new BoundedProcessRunner())
    const result = await makeReal().check()
    expect(result).toMatchObject({ status: 'metadata_matches', signingAuthorized: false, installAuthorized: false, profileCmsSignature: 'verified_without_trust_chain', effectiveProfileAuthorization: 'not_checked' })
    // Pinning a corrupted CMS does not bypass its cryptographic signature check.
    const corrupt = await readFile(profile), position = corrupt.indexOf(Buffer.from('OLDPREFIX1.com.example.demo'))
    expect(position).toBeGreaterThan(0); corrupt[position] = 'X'.charCodeAt(0)
    await writeFile(profile, corrupt); f.policy.profile.sha256 = sha(corrupt)
    await writeFile(path.join(f.materialsRoot, 'policy.json'), JSON.stringify(f.policy))
    const rejected = await makeReal().check()
    expect(rejected).toMatchObject({ status: 'blocked', profileCmsSignature: 'not_checked', signingAuthorized: false })
    expect(await readdir(f.scratchRoot)).toEqual([])
  }, 30_000)
})
