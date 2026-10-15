import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const entry = pathToFileURL(path.join(root, 'apps/api/src/index.ts')).href
const fastify = pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('fastify')).href
const maintenance = pathToFileURL(path.join(root, 'apps/api/src/maintenance/platform-maintenance-lock.ts')).href
const children: ChildProcess[] = []
const directories: string[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      // Only isolated test children; never a platform service or device process.
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
      child.kill('SIGKILL')
      await exited
    }
  }
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function boot(options: { holdClose?: boolean; failClose?: boolean; failListen?: boolean; holdBuild?: boolean; failBuild?: boolean; retainLock?: boolean } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'api-signal-test-'))
  directories.push(dir)
  const databasePath = path.join(dir, 'isolated.sqlite')
  const lockPath = `${databasePath}.platform-maintenance.lock`
  const configModule = `export const config = {host:'127.0.0.1', port:0}`
  const serverModule = `
    import Fastify from ${JSON.stringify(fastify)};
    import { acquirePlatformMaintenanceLock } from ${JSON.stringify(maintenance)};
    export async function buildServer() {
      const lease = await acquirePlatformMaintenanceLock(${JSON.stringify(databasePath)}, 'server');
      const heartbeat = setInterval(() => {}, 1000);
      const wait = command => new Promise(resolve => {
        const receive = message => { if (message.command === command) { process.off('message', receive); resolve(); } };
        process.on('message', receive);
      });
      const app = Fastify({ logger: false });
      app.addHook('onListen', async () => { process.send({event:'ready'}); });
      app.addHook('onClose', async () => {
        process.send({event:'closing'});
        if (${!!options.holdClose}) {
          for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.send({event:'drain-' + signal}));
          await wait('release-close');
        }
        clearInterval(heartbeat);
        if (${!!options.failClose}) { process.disconnect(); throw new Error('TEST_DRAIN_FAILED'); }
        if (!${!!options.retainLock}) await lease.release();
        process.send({event:'closed'});
        process.disconnect();
      });
      if (${!!options.failBuild}) {
        clearInterval(heartbeat);
        process.send({event:'build-rejected'});
        process.disconnect();
        throw new Error('TEST_BUILD_FAILED_AFTER_LOCK');
      }
      if (${!!options.failListen}) app.listen = async () => { process.send({event:'listen-rejected'}); throw new Error('TEST_LISTEN_FAILED'); };
      if (${!!options.holdBuild}) {
        // Acknowledge OS delivery before unblocking build; IPC and signals have
        // independent ordering. The entrypoint's handler was registered first.
        process.on('SIGTERM', () => process.send({event:'build-signal-observed'}));
        process.send({event:'building'});
        await wait('release-build');
      }
      return app;
    }
  `
  const script = `
    import { registerHooks } from 'node:module';
    const modules = { './config.js': ${JSON.stringify(configModule)}, './server.js': ${JSON.stringify(serverModule)} };
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL === ${JSON.stringify(entry)} && modules[specifier]) {
        return {url:'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit:true};
      }
      return next(specifier, context);
    }});
    await import(${JSON.stringify(entry)});
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  children.push(child)
  const events: string[] = []
  let stderr = ''
  child.stderr!.on('data', chunk => { stderr += chunk.toString() })
  child.stdout!.resume()
  child.on('message', message => events.push((message as { event: string }).event))
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  async function event(name: string) {
    await expect.poll(() => ({ seen: events.includes(name), stderr }), { timeout: 3000 }).toMatchObject({ seen: true })
  }
  return { child, events, event, exit, lockPath, stderr: () => stderr }
}

describe('API entrypoint graceful shutdown (real subprocess signals, isolated maintenance lock)', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('%s closes the server and releases only its own maintenance lock', async signal => {
    const run = await boot()
    await run.event('ready')
    const originalOwner = await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')
    expect(JSON.parse(originalOwner).role).toBe('server')
    run.child.kill(signal)
    await run.event('closed')
    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.events.filter(event => event === 'closing')).toHaveLength(1)
    await expect(stat(run.lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('repeated signals wait for the same close without forcibly clearing the lock', async () => {
    const run = await boot({ holdClose: true })
    await run.event('ready')
    const owner = await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')
    run.child.kill('SIGINT')
    await run.event('closing')
    run.child.kill('SIGTERM')
    run.child.kill('SIGINT')
    await run.event('drain-SIGTERM')
    await run.event('drain-SIGINT')
    expect(await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')).toBe(owner)
    expect(run.events).not.toContain('closed')
    run.child.send({ command: 'release-close' })
    await run.event('closed')
    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.events.filter(event => event === 'closing')).toHaveLength(1)
  })

  it('reports close failure and preserves the original maintenance owner', async () => {
    const run = await boot({ failClose: true })
    await run.event('ready')
    const owner = await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')
    run.child.kill('SIGTERM')
    expect(await run.exit).toEqual({ code: 1, signal: null })
    expect(run.stderr()).toContain('TEST_DRAIN_FAILED')
    expect(run.events).not.toContain('closed')
    expect(await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')).toBe(owner)
  })

  it('does not recover a maintenance lock retained by a resolved onClose hook', async () => {
    const run = await boot({ retainLock: true })
    await run.event('ready')
    const owner = await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')
    run.child.kill('SIGTERM')
    await run.event('closed')
    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')).toBe(owner)
  })

  it('does not recover the lock of a partially failed build', async () => {
    const run = await boot({ failBuild: true })
    await run.event('build-rejected')
    expect(await run.exit).toEqual({ code: 1, signal: null })
    expect(run.stderr()).toContain('TEST_BUILD_FAILED_AFTER_LOCK')
    expect(run.events).not.toContain('closing')
    expect(JSON.parse(await readFile(path.join(run.lockPath, 'owner.json'), 'utf8')).role).toBe('server')
  })

  it('closes an already-built server when listen fails', async () => {
    const run = await boot({ failListen: true })
    await run.event('listen-rejected')
    await run.event('closed')
    expect(await run.exit).toEqual({ code: 1, signal: null })
    expect(run.stderr()).toContain('TEST_LISTEN_FAILED')
    await expect(stat(run.lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('handles a signal during build without opening a listening socket afterwards', async () => {
    const run = await boot({ holdBuild: true })
    await run.event('building')
    run.child.kill('SIGTERM')
    await run.event('build-signal-observed')
    run.child.send({ command: 'release-build' })
    await run.event('closed')
    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.events).not.toContain('ready')
    await expect(stat(run.lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
