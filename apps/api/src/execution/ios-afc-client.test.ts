import { describe, expect, it, vi } from 'vitest'
import { IosAfcClient } from './ios-afc-client.js'
import { ProcessError, type ProcessResult, type ProcessRunner } from '../process.js'

const result = (code = 0, stdout = '', stderr = ''): ProcessResult => ({ code, stdout, stderr })
const client = (run: ProcessRunner['run']) => new IosAfcClient({ run }, { afcPythonPath: 'python', afcToolPath: '/trusted/helper.py' }, 'fixture-udid', 'com.example.app')

describe('IosAfcClient', () => {
  it('传递参数数组，不插入 shell；正确解析大小', async () => {
    const run = vi.fn(async () => result(0, '0\tempty.mp4\n32\tclip with spaces.mp4\n'))
    const afc = client(run)
    expect(await afc.listWithSize('Documents/output')).toEqual(new Map([['empty.mp4', 0], ['clip with spaces.mp4', 32]]))
    expect(run).toHaveBeenCalledWith('python', ['/trusted/helper.py', 'ls', 'fixture-udid', 'com.example.app', 'Documents/output'], { timeoutMs: 180_000 })
  })
  it('成功的空目录才返回空列表', async () => {
    await expect(client(async () => result()).list('Documents')).resolves.toEqual([])
  })
  it.each(['?', '-1', '1.2', 'Infinity', '9007199254740992'])('拒绝非法大小 %s', async (size) => {
    await expect(client(async () => result(0, `${size}\tclip.mp4`)).list('Documents')).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it.each(['.', '..', '../escape', 'sub/file', 'sub\\file', 'bad\tname', 'bad\x00name'])('拒绝不安全成员 %s', async (name) => {
    await expect(client(async () => result(0, `32\t${name}`)).list('Documents')).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it('拒绝重复成员，不能覆盖旧观察值', async () => {
    await expect(client(async () => result(0, '1\tclip.mp4\n2\tclip.mp4')).list('Documents')).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it.each([2, 4, -1])('非零退出 %s 不退化为空目录', async (code) => {
    await expect(client(async () => result(code, '', 'permission denied')).list('Documents', { allowMissing: true })).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it.each(['stdoutTruncated', 'stderrTruncated'] as const)('拒绝截断 %s', async (flag) => {
    await expect(client(async () => ({ ...result(0, '1\tclip.mp4'), [flag]: true })).list('Documents')).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it.each([true, false])('只有显式 allowMissing 才接受不存在（runner throws=%s）', async (throws) => {
    const afc = client(async (command, args) => {
      const missing = result(3)
      if (throws) throw new ProcessError(`${command} 执行失败`, command, args, missing)
      return missing
    })
    await expect(afc.list('Documents/output')).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
    await expect(afc.list('Documents/output', { allowMissing: true })).resolves.toEqual([])
  })
  it('超时的部分 code=3 不能冒充确认不存在', async () => {
    const afc = client(async (command, args) => { throw new ProcessError('命令执行超时：python', command, args, result(3)) })
    await expect(afc.list('Documents/output', { allowMissing: true })).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
  it('清理不存在可幂等，但权限失败停止后续清理', async () => {
    const run = vi.fn(async (_command: string, args: string[]) => result(args[4].endsWith('missing') ? 3 : 4, '', 'permission denied'))
    const afc = client(run)
    await expect(afc.removeAll(['Documents/missing', 'Documents/denied', 'Documents/later'])).rejects.toMatchObject({ code: 'IOS_AFC_CLEANUP_FAILED' })
    expect(run).toHaveBeenCalledTimes(2)
  })
  it.each(['push', 'pull'] as const)('%s 传输失败独立分类', async (operation) => {
    const afc = client(async (command, args) => { throw new ProcessError('transfer failed', command, args, result(4, '', 'connection lost')) })
    await expect(afc[operation]('source', 'target')).rejects.toMatchObject({ code: `IOS_AFC_${operation.toUpperCase()}_FAILED`, result: { stderr: 'connection lost' } })
  })
  it('本地工具不存在不伪装成目录不存在', async () => {
    await expect(client(async () => { throw new Error('spawn ENOENT') }).list('Documents/output', { allowMissing: true })).rejects.toMatchObject({ code: 'IOS_AFC_OBSERVATION_FAILED' })
  })
})

describe('controlled Demo AFC actions', () => {
  const root = 'Documents/compat-platform/attempts/attempt-1'
  it('uses dedicated scoped actions and forwards cancellation to the process runner', async () => {
    const run = vi.fn(async () => result()); const afc = client(run)
    const signal = new AbortController().signal
    await afc.prepareAttempt(root, signal)
    await afc.pushExclusive('/private/input', root + '/inputs/video-1.mp4', 32, signal)
    await afc.pullBounded(root + '/results/video-1.json', '/private/result', 4096, signal)
    await afc.cleanupAttempt(root, signal)
    expect(run.mock.calls.map(call => call[1])).toEqual([
      ['/trusted/helper.py', 'prepare-attempt', 'fixture-udid', 'com.example.app', root],
      ['/trusted/helper.py', 'push-exclusive', 'fixture-udid', 'com.example.app', '/private/input', root + '/inputs/video-1.mp4', '32'],
      ['/trusted/helper.py', 'pull-bounded', 'fixture-udid', 'com.example.app', root + '/results/video-1.json', '/private/result', '4096'],
      ['/trusted/helper.py', 'cleanup-attempt', 'fixture-udid', 'com.example.app', root],
    ])
    for (const call of run.mock.calls) expect(call[2]).toMatchObject({ signal })
  })
  it('distinguishes confirmed missing reads from permission failures', async () => {
    await expect(client(async () => result(3)).pullBounded(root + '/results/video-1.json', '/private/result', 4096)).resolves.toBe(false)
    await expect(client(async () => result(4)).pullBounded(root + '/results/video-1.json', '/private/result', 4096)).rejects.toMatchObject({ code: 'IOS_AFC_PULL_FAILED' })
  })
  it.each([0, -1, 1.5, 268435457])('rejects invalid bounded transfer limit %s before process I/O', async limit => {
    const run = vi.fn(async () => result()); const afc = client(run)
    await expect(afc.pullBounded(root + '/results/video-1.json', '/private/result', limit)).rejects.toThrow('INVALID_AFC_BYTE_LIMIT')
    expect(run).not.toHaveBeenCalled()
  })
})
