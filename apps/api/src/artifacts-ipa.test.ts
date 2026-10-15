import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { deflateRawSync } from 'node:zlib'

import type { MultipartFile } from '@fastify/multipart'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ArtifactService } from './artifacts.js'
import { loadConfig } from './config.js'
import { ProcessError, runProcess, type ProcessResult, type ProcessRunner } from './process.js'
import type { ArtifactRecord } from './types.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const result = (stdout = '', extra: Partial<ProcessResult> = {}): ProcessResult => ({ code: 0, stdout, stderr: '', ...extra })
const standardEntry = 'Payload/VideoStabilizerDemo.app/Info.plist'

async function fixture(options: {
  listing?: ProcessResult
  extraction?: ProcessResult | Error
  bundle?: ProcessResult | Error
  dataDirName?: string
  insertError?: Error
  realProcesses?: boolean
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ipa-security-'))
  directories.push(root)
  const config = loadConfig({
    HOME: '/tmp', CLOUD_TEST_DATA_DIR: path.join(root, options.dataDirName ?? 'data'),
    MAX_APK_BYTES: options.realProcesses ? '4194304' : '1024', MIN_FREE_DISK_BYTES: '1', MAX_CONCURRENT_UPLOADS: '1',
  })
  const records: ArtifactRecord[] = []
  const run = vi.fn<ProcessRunner['run']>(async (command, args, processOptions) => {
    if (options.realProcesses) return runProcess(command, args, { ...processOptions, cwd: root })
    if (command === 'unzip' && args[0] === '-Z') return options.listing ?? result(`${standardEntry}\n`)
    if (command === 'unzip' && args[0] === '-p') {
      if (options.extraction instanceof Error) throw options.extraction
      if (!processOptions?.captureStdoutPath) throw new Error('plist must be captured as binary, not a UTF-8 string')
      await writeFile(processOptions.captureStdoutPath, Buffer.from('bplist00 mock'))
      return options.extraction ?? result('bplist00 mock')
    }
    if (command === 'plutil') {
      if (options.bundle instanceof Error) throw options.bundle
      expect(await readFile(args.at(-1)!)).toEqual(Buffer.from('bplist00 mock'))
      return options.bundle ?? result('com.example.video.demo\n')
    }
    throw new Error(`Unexpected process: ${command}`)
  })
  const service = new ArtifactService({
    insertArtifact(input) {
      if (options.insertError) throw options.insertError
      const record = { ...input, id: 'ipa-1', createdAt: new Date().toISOString() }
      records.push(record)
      return record
    },
    listArtifactStoragePaths: () => records.map((record) => record.storagePath),
  }, { config, processRunner: { run }, diskCheck: async () => 1024 })
  const upload = (filename = 'demo.ipa', contents = Buffer.from('fake-ipa')) => {
    const file = Readable.from([contents])
    Object.assign(file, { truncated: false })
    return service.saveUpload({ file, filename, mimetype: 'application/octet-stream' } as MultipartFile, 'ipa')
  }
  const expectClean = async () => {
    expect(records).toEqual([])
    expect(await readdir(config.artifactsDir)).toEqual([])
    expect(await readdir(config.quarantineDir)).toEqual([])
  }
  return { root, config, records, run, upload, expectClean }
}

describe('IPA metadata security', () => {
  it('uses argv only and a temporary binary plist, and preserves the existing artifact contract', async () => {
    const { run, upload, config } = await fixture()
    const record = await upload()
    expect(record).toMatchObject({ kind: 'ipa', packageName: 'com.example.video.demo', originalName: 'demo.ipa', sizeBytes: 8 })
    expect(record.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(await readFile(record.storagePath, 'utf8')).toBe('fake-ipa')
    expect(run.mock.calls.map(([command]) => command)).toEqual(['unzip', 'unzip', 'plutil'])
    const [, listArgs, listOptions] = run.mock.calls[0]
    const [, extractArgs, extractOptions] = run.mock.calls[1]
    expect(listArgs.slice(0, 2)).toEqual(['-Z', '-1'])
    expect(extractArgs).toEqual(['-p', listArgs[2], standardEntry])
    expect(listOptions).toMatchObject({ timeoutMs: 30_000, maxStdoutBytes: 1024 * 1024 })
    expect(extractOptions).toMatchObject({ timeoutMs: 30_000, maxStdoutBytes: 1024 * 1024 })
    expect(run.mock.calls[2][1]).toEqual(['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '--', extractOptions!.captureStdoutPath])
    expect(await readdir(config.quarantineDir)).toEqual([])
  })

  it.each([
    'Payload/Demo$(touch entry-pwned).app/Info.plist',
    'Payload/Demo`touch entry-pwned`.app/Info.plist',
    'Payload/Demo"; touch entry-pwned; #.app/Info.plist',
    "Payload/Demo' & test ;.app/Info.plist",
    'Payload/视频 Demo.app/Info.plist',
  ])('treats a ZIP member as a literal argument: %s', async (entry) => {
    const { upload, run } = await fixture({ listing: result(`${entry}\n`) })
    await expect(upload('demo$(touch filename-pwned).ipa')).resolves.toMatchObject({ packageName: 'com.example.video.demo' })
    expect(run.mock.calls[1][1][2]).toBe(entry)
    expect(run.mock.calls.some(([command]) => ['bash', 'sh', 'zsh'].includes(command))).toBe(false)
  })

  it('treats shell syntax in a storage path as a literal argument', async () => {
    const { upload, run } = await fixture({ dataDirName: 'data $(touch path-pwned) `touch tick-pwned` " ; &' })
    await upload()
    expect(run.mock.calls[0][1][2]).toContain('$(touch path-pwned)')
    expect(run.mock.calls[1][1][1]).toBe(run.mock.calls[0][1][2])
  })

  it.each([
    '',
    'prefix/Payload/Demo.app/Info.plist\n',
    'Payload/Demo.app/PlugIns/Extension.appex/Info.plist\n',
    `${standardEntry}\nPayload/Other.app/Info.plist\n`,
    `${standardEntry}\n${standardEntry}\n`,
    'Payload/Demo*.app/Info.plist\n',
    'Payload/Demo?.app/Info.plist\n',
    'Payload/Demo[1].app/Info.plist\n',
    'Payload/Demo\\name.app/Info.plist\n',
    'Payload/Demo\r.app/Info.plist\n',
    'Payload/Demo\0.app/Info.plist\n',
  ])('rejects missing, ambiguous or unsafe root plist listings: %j', async (listing) => {
    const { upload, run, expectClean } = await fixture({ listing: result(listing) })
    await expect(upload()).rejects.toMatchObject({ code: 'INVALID_IPA' })
    expect(run).toHaveBeenCalledTimes(1)
    await expectClean()
  })

  it('does not mistake nested extension or framework plists for the root application', async () => {
    const { upload, run } = await fixture({ listing: result(`Payload/Demo.app/Frameworks/F.framework/Info.plist\n${standardEntry}\n`) })
    await upload()
    expect(run.mock.calls[1][1][2]).toBe(standardEntry)
  })

  it.each([
    { listing: result(`${standardEntry}\n`, { stdoutTruncated: true }) },
    { listing: result(`${standardEntry}\n`, { code: 1 }) },
    { extraction: result('partial plist', { stdoutTruncated: true }) },
    { extraction: result('', { code: 2 }) },
    { bundle: result('com.example', { code: 1 }) },
    { extraction: new ProcessError('stdout limit exceeded', 'unzip', ['-p']) },
    { extraction: new ProcessError('timeout', 'unzip', ['-p']) },
    { extraction: new ProcessError('corrupt ZIP', 'unzip', ['-p'], result('', { code: 2, stderr: 'CRC error' })) },
    { bundle: new ProcessError('invalid plist', 'plutil', []) },
    { bundle: result('com.example', { stdoutTruncated: true }) },
    { bundle: result('') },
    { bundle: result('not valid bundle id') },
  ])('fails closed and cleans temporary files on an observation/parse failure: %j', async (options) => {
    const { upload, expectClean } = await fixture(options)
    await expect(upload()).rejects.toMatchObject({ code: 'INVALID_IPA' })
    await expectClean()
  })

  it('cleans both the metadata directory and final artifact if persistence fails', async () => {
    const { upload, expectClean } = await fixture({ insertError: new Error('db failed') })
    await expect(upload()).rejects.toThrow('db failed')
    await expectClean()
  })
})

// Tiny ZIP fixture writer: no archive tools, SDKs, IPA files or signing identities required.
function zipFixture(entries: Array<{ name: string; contents: Buffer }>) {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const { name, contents } of entries) {
    const filename = Buffer.from(name)
    const compressed = deflateRawSync(contents)
    let crc = 0xffffffff
    for (const byte of contents) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    crc = (crc ^ 0xffffffff) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(contents.length, 22)
    local.writeUInt16LE(filename.length, 26)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50, 0)
    directory.writeUInt16LE(20, 4)
    directory.writeUInt16LE(20, 6)
    directory.writeUInt16LE(0x800, 8)
    directory.writeUInt16LE(8, 10)
    directory.writeUInt32LE(crc, 16)
    directory.writeUInt32LE(compressed.length, 20)
    directory.writeUInt32LE(contents.length, 24)
    directory.writeUInt16LE(filename.length, 28)
    directory.writeUInt32LE(offset, 42)
    chunks.push(local, filename, compressed)
    central.push(directory, filename)
    offset += local.length + filename.length + compressed.length
  }
  const centralDirectory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralDirectory, end])
}

const xmlPlist = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.video.demo</string></dict></plist>`)

describe('IPA metadata local tool integration (macOS only, no devices/signing)', () => {
  it.runIf(process.platform === 'darwin').each(['xml', 'binary'])('reads %s plist and never executes shell syntax in archive or storage paths', async (format) => {
    const { root, upload, config, run } = await fixture({
      realProcesses: true, dataDirName: 'data $(touch path-pwned) `touch tick-pwned` " ; &',
    })
    let plist = xmlPlist
    if (format === 'binary') {
      const source = path.join(root, 'source.plist')
      await writeFile(source, plist)
      await runProcess('plutil', ['-convert', 'binary1', source], { timeoutMs: 5000 })
      plist = await readFile(source)
      expect(plist.subarray(0, 8).toString()).toBe('bplist00')
    }
    const name = 'Payload/Demo$(touch entry-pwned)`touch entry-tick-pwned`.app/Info.plist'
    const archive = zipFixture([{ name, contents: plist }])
    await expect(upload('demo$(touch filename-pwned).ipa', archive)).resolves.toMatchObject({ packageName: 'com.example.video.demo' })
    expect(run.mock.calls.map(([command]) => command)).toEqual(['unzip', 'unzip', 'plutil'])
    expect(await readdir(config.quarantineDir)).toEqual([])
    for (const sentinel of ['path-pwned', 'tick-pwned', 'entry-pwned', 'entry-tick-pwned', 'filename-pwned']) {
      await expect(readFile(path.join(root, sentinel))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.runIf(process.platform === 'darwin')('rejects duplicate ZIP members without extracting either plist', async () => {
    const { upload, run, expectClean } = await fixture({ realProcesses: true })
    const archive = zipFixture([{ name: standardEntry, contents: xmlPlist }, { name: standardEntry, contents: xmlPlist }])
    await expect(upload('duplicate.ipa', archive)).rejects.toMatchObject({ code: 'INVALID_IPA' })
    expect(run).toHaveBeenCalledTimes(1)
    await expectClean()
  })

  it.runIf(process.platform === 'darwin')('rejects a small ZIP with decompressed metadata over 1 MiB and cleans captures', async () => {
    const { upload, run, expectClean } = await fixture({ realProcesses: true })
    const archive = zipFixture([{ name: standardEntry, contents: Buffer.alloc(2 * 1024 * 1024, 'x') }])
    expect(archive.length).toBeLessThan(10_000)
    await expect(upload('oversized.ipa', archive)).rejects.toMatchObject({ code: 'INVALID_IPA', message: expect.stringContaining('stdout 超过允许大小') })
    expect(run.mock.calls.map(([command]) => command)).toEqual(['unzip', 'unzip'])
    await expectClean()
  })

  it.runIf(process.platform === 'darwin')('rejects a real corrupt plist and cleans all temporary artifacts', async () => {
    const { upload, expectClean } = await fixture({ realProcesses: true })
    await expect(upload('corrupt.ipa', zipFixture([{ name: standardEntry, contents: Buffer.from('not a plist') }]))).rejects.toMatchObject({ code: 'INVALID_IPA' })
    await expectClean()
  })
})
