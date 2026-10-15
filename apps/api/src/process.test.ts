import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ProcessError, runProcess } from './process.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => (
    rm(directory, { recursive: true, force: true })
  )))
})

describe('runProcess', () => {
  it('限制 stdout 和 stderr 的内存占用', async () => {
    const result = await runProcess(process.execPath, ['-e', "process.stdout.write('a'.repeat(100)); process.stderr.write('b'.repeat(100))"], {
      maxOutputBytes: 16,
    })
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(16)
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(16)
    expect(result.stdoutTruncated).toBe(true)
    expect(result.stderrTruncated).toBe(true)
    expect(result.stdoutBytes).toBe(100)
    expect(result.stderrBytes).toBe(100)
  })

  it('可选 stdout 硬限制终止进程，并限制落盘大小而不是仅截断内存', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cloud-test-process-limit-'))
    temporaryDirectories.push(directory)
    const stdoutPath = path.join(directory, 'stdout.bin')
    await expect(runProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(131072)); setInterval(() => {}, 1000)"], {
      maxStdoutBytes: 16,
      maxOutputBytes: 16,
      timeoutMs: 2000,
      killGraceMs: 10,
      captureStdoutPath: stdoutPath,
    })).rejects.toMatchObject({
      name: 'ProcessError',
      message: expect.stringContaining('stdout 超过允许大小'),
      result: expect.objectContaining({ stdoutBytes: expect.any(Number) }),
    })
    expect((await readFile(stdoutPath)).length).toBeLessThanOrEqual(16)
  })

  it('stdout 正好达到硬限制时保留二进制数据并正常退出', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cloud-test-process-binary-'))
    temporaryDirectories.push(directory)
    const stdoutPath = path.join(directory, 'stdout.bin')
    await expect(runProcess(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0, 255, 128, 10]))'], {
      maxStdoutBytes: 4, captureStdoutPath: stdoutPath,
    })).resolves.toMatchObject({ code: 0, stdoutBytes: 4 })
    expect(await readFile(stdoutPath)).toEqual(Buffer.from([0, 255, 128, 10]))
  })

  it('在内存截断时仍把完整 stdout/stderr 写入 Evidence 文件', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cloud-test-process-evidence-'))
    temporaryDirectories.push(directory)
    const stdoutPath = path.join(directory, 'stdout.txt')
    const stderrPath = path.join(directory, 'stderr.txt')

    const result = await runProcess(
      process.execPath,
      ['-e', "process.stdout.write('a'.repeat(100)); process.stderr.write('b'.repeat(100))"],
      { maxOutputBytes: 16, captureStdoutPath: stdoutPath, captureStderrPath: stderrPath },
    )

    expect(result.stdoutTruncated).toBe(true)
    expect(result.stderrTruncated).toBe(true)
    expect(await readFile(stdoutPath, 'utf8')).toBe('a'.repeat(100))
    expect(await readFile(stderrPath, 'utf8')).toBe('b'.repeat(100))
  })

  it('超时后返回包含已收集输出的错误，并完成 Evidence 文件写入', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cloud-test-process-timeout-'))
    temporaryDirectories.push(directory)
    const stdoutPath = path.join(directory, 'stdout.txt')
    let caught: unknown
    try {
      await runProcess(process.execPath, ['-e', "process.stdout.write('started\\n'); setInterval(() => {}, 1000)"], {
        timeoutMs: 1_000,
        killGraceMs: 10,
        captureStdoutPath: stdoutPath,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject<Partial<ProcessError>>({
      command: process.execPath,
      result: expect.objectContaining({ stdout: 'started\n' }),
    })
    await expect(readFile(stdoutPath, 'utf8')).resolves.toBe('started\n')
  })

  it('把 Evidence 路径错误作为明确的 ProcessError 返回', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cloud-test-process-capture-error-'))
    temporaryDirectories.push(directory)
    await expect(runProcess(process.execPath, ['-e', "setTimeout(() => {}, 1000)"], {
      captureStdoutPath: path.join(directory, 'missing', 'stdout.txt'),
      killGraceMs: 10,
    })).rejects.toMatchObject<Partial<ProcessError>>({
      message: expect.stringContaining('Evidence 写入失败'),
      command: process.execPath,
    })
  })
})
