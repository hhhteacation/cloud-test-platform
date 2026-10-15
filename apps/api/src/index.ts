import { config } from './config.js'
import { buildServer } from './server.js'

let server: Awaited<ReturnType<typeof buildServer>> | undefined
let shutdownRequested = false
let shutdownPromise: Promise<void> | undefined
let finishStartup!: () => void
const startupSettled = new Promise<void>(resolve => { finishStartup = resolve })

function removeSignalHandlers() {
  process.off('SIGINT', requestShutdown)
  process.off('SIGTERM', requestShutdown)
}

function closeOnce(): Promise<void> {
  if (!server) return Promise.resolve()
  const current = server
  shutdownPromise ??= (async () => {
    try {
      // The server's onClose hook owns draining and maintenance-lock release.
      // Never exit forcibly or remove/recover a lock from this entrypoint.
      await current.close()
      removeSignalHandlers()
    } catch (error) {
      console.error(`服务关闭失败，需人工核查维护占用：${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
      // Keep handlers: subsequent signals must not bypass a failed drain.
    }
  })()
  return shutdownPromise
}

function requestShutdown() {
  shutdownRequested = true
  // Do not race close() with build/listen. Repeated signals join the same close.
  void startupSettled.then(closeOnce)
}

// Install before build: a signal during initialization must not be lost.
process.on('SIGINT', requestShutdown)
process.on('SIGTERM', requestShutdown)
let startupFailed = false
try {
  server = await buildServer({ config })
  if (!shutdownRequested) {
    await server.listen({ host: config.host, port: config.port })
    if (!shutdownRequested) server.log.info({ host: config.host, port: config.port }, 'Phase 0 本机单用户模式已启动')
  }
} catch (error) {
  startupFailed = true
  console.error(`服务启动失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  finishStartup()
  if (startupFailed || shutdownRequested) await closeOnce()
  // buildServer retains its own blocker on a partially initialized failure.
  if (!server) removeSignalHandlers()
}
