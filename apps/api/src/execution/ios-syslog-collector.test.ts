import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import type { WriteStream } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IosSyslogCollector } from './ios-syslog-collector.js'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
async function fixture(options: ConstructorParameters<typeof IosSyslogCollector>[4] = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ios-syslog-boundary-'))
  dirs.push(dir)
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true }),
  })
  const warnings = vi.fn()
  const file = path.join(dir, 'syslog.txt')
  const collector = new IosSyslogCollector(child as unknown as ChildProcess, file, 'process ret = 0', warnings, options)
  return { collector, child, warnings, file }
}

describe('IosSyslogCollector', () => {
  it('分块日志标记正确拼接，只归档匹配行并刷新落盘', async () => {
    const f = await fixture()
    f.child.stdout.write('noise\nVideoStabilizerDemo[1] tag_ll process re')
    f.child.stdout.write('t = 0\n')
    await f.collector.stop()
    expect(f.collector.count()).toBe(1)
    expect(await readFile(f.file, 'utf8')).toBe('VideoStabilizerDemo[1] tag_ll process ret = 0\n')
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM')
  })
  it('启动进程失败被记录为诊断警告而非未捕获异常', async () => {
    const f = await fixture()
    f.child.emit('error', new Error('ENOENT'))
    f.child.emit('close', -2)
    await expect(f.collector.stop()).resolves.toBeUndefined()
    expect(f.warnings).toHaveBeenCalledWith(expect.stringContaining('启动或采集失败'))
  })
  it('文件写入失败不向业务链路抛出', async () => {
    const stream = new PassThrough()
    stream.resume()
    const f = await fixture({ streamFactory: () => stream as unknown as WriteStream })
    stream.destroy(new Error('disk full'))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await expect(f.collector.stop()).resolves.toBeUndefined()
    expect(f.warnings).toHaveBeenCalledWith(expect.stringContaining('证据写入失败'))
  })
  it('文件上限和无换行超长输入都有界', async () => {
    const f = await fixture({ maxBytes: 32, maxLineBytes: 64 })
    f.child.stdout.write('x'.repeat(100_000))
    f.child.stdout.write('\ntag_ll short\ntag_ll ' + 'z'.repeat(45) + '\n')
    await f.collector.stop()
    expect((await readFile(f.file)).length).toBeLessThanOrEqual(32)
    expect(f.warnings).toHaveBeenCalledWith('syslog 超长行已丢弃')
    expect(f.warnings).toHaveBeenCalledWith(expect.stringContaining('大小上限'))
  })
  it('不能正常退出时有界强制终止', async () => {
    const f = await fixture({ killGraceMs: 5 })
    f.child.kill.mockImplementation(() => true)
    await f.collector.stop()
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(f.warnings).toHaveBeenCalledWith(expect.stringContaining('强制终止'))
  })
  it('诊断警告写入端失败同样不覆盖结果', async () => {
    const f = await fixture()
    f.warnings.mockImplementation(() => { throw new Error('log unavailable') })
    expect(() => f.child.emit('error', new Error('spawn failed'))).not.toThrow()
    await f.collector.stop()
  })
})
