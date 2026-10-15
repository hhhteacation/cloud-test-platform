import type { ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'

/** Optional, bounded diagnostics. Output verification never depends on syslog. */
export class IosSyslogCollector {
  private marks = 0
  private buffer = ''
  private droppingLine = false
  private lastAppLogAt = Date.now()
  private bytes = 0
  private stopped = false
  private closed = false
  private readonly decoder = new StringDecoder('utf8')
  private readonly stream: WriteStream
  private readonly maxBytes: number
  private readonly maxLineBytes: number
  private readonly warnings = new Set<string>()
  private resumeCapture?: () => void

  constructor(
    private readonly child: ChildProcess,
    logPath: string,
    private readonly completionPattern: string,
    private readonly onWarning: (message: string) => void,
    private readonly options: {
      maxBytes?: number; maxLineBytes?: number; killGraceMs?: number
      streamFactory?: (logPath: string) => WriteStream
    } = {},
  ) {
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    this.maxLineBytes = options.maxLineBytes ?? 64 * 1024
    this.stream = (options.streamFactory ?? createWriteStream)(logPath)
    this.stream.on('error', () => this.warn('syslog 证据写入失败（不改写业务结论）'))
    child.stdout?.on('data', (chunk: Buffer) => this.consume(this.decoder.write(chunk)))
    child.stderr?.resume()
    child.on('error', () => this.warn('syslog 进程启动或采集失败（不改写业务结论）'))
    child.once('close', (code) => {
      this.closed = true
      if (!this.stopped) this.warn(`syslog 提前退出（code=${code ?? 'signal'}，不改写业务结论）`)
    })
  }

  private warn(message: string) {
    if (this.warnings.has(message)) return
    this.warnings.add(message)
    try { this.onWarning(message) } catch { /* Diagnostic sinks may fail independently. */ }
  }

  private consume(text: string) {
    if (this.stopped) return
    const lines = (this.buffer + text).split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (this.droppingLine) { this.droppingLine = false; continue }
      if (Buffer.byteLength(line) > this.maxLineBytes) { this.warn('syslog 超长行已丢弃'); continue }
      this.marks += line.split(this.completionPattern).length - 1
      if (line.includes('VideoStabilizerDemo[')) this.lastAppLogAt = Date.now()
      if (!line.includes('tag_ll') || this.stream.destroyed || this.stream.writableEnded) continue
      const data = Buffer.from(`${line}\n`)
      if (this.bytes + data.length > this.maxBytes) { this.warn('syslog 证据达到大小上限，后续行不再落盘'); continue }
      this.bytes += data.length
      if (!this.stream.write(data) && !this.resumeCapture) {
        this.child.stdout?.pause()
        const resume = () => {
          this.stream.removeListener('drain', resume)
          this.stream.removeListener('close', resume)
          this.resumeCapture = undefined
          this.child.stdout?.resume()
        }
        this.resumeCapture = resume
        this.stream.once('drain', resume)
        this.stream.once('close', resume)
      }
    }
    if (Buffer.byteLength(this.buffer) > this.maxLineBytes) {
      this.buffer = ''
      this.droppingLine = true
      this.warn('syslog 超长行已丢弃')
    }
  }

  count() { return this.marks }
  msSinceAppLog() { return Date.now() - this.lastAppLogAt }

  async stop() {
    if (this.stopped) return
    this.consume(`${this.decoder.end()}\n`)
    this.stopped = true
    this.resumeCapture?.()
    // Register close observation before signaling: test fakes and fast
    // processes may close synchronously. Escalation is bounded.
    if (!this.closed) {
      await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); this.child.removeListener('close', finish); resolve() }
        const timer = setTimeout(() => {
          this.child.kill('SIGKILL')
          this.warn('syslog 未及时退出，已请求强制终止')
          finish()
        }, this.options.killGraceMs ?? 1_000)
        this.child.once('close', finish)
        this.child.kill('SIGTERM')
      })
    }
    if (!this.stream.writableEnded && !this.stream.destroyed) this.stream.end()
    try { await finished(this.stream) }
    catch { this.warn('syslog 证据写入失败（不改写业务结论）') }
  }
}
