import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { RegisteredXcodeTemplate } from './xcode-catalog.js'

function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('outside root')
  return relative
}
export async function checkedRoot(root: string) {
  if ((await realpath(root)) !== path.resolve(root) || !(await lstat(root)).isDirectory()) throw new Error('unsafe root')
}
export async function checkedFile(root: string, filename: string, sizeBytes: number, expectedHash: string, capture = false) {
  const absolute = path.resolve(filename)
  const relative = within(root, absolute)
  let current = root
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, segment)
    const parent = await lstat(current)
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('unsafe parent')
  }
  const before = await lstat(absolute)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== sizeBytes) throw new Error('unsafe file')
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const initial = await handle.stat()
    if (initial.dev !== before.dev || initial.ino !== before.ino || initial.nlink !== 1 || !initial.isFile() || initial.size !== sizeBytes) throw new Error('changed file')
    const chunks: Buffer[] = []
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let total = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, sizeBytes - total + 1), null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > sizeBytes) throw new Error('size limit')
      hash.update(buffer.subarray(0, bytesRead))
      if (capture) chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    }
    const after = await handle.stat()
    const final = await lstat(absolute)
    if (total !== sizeBytes || hash.digest('hex') !== expectedHash || after.mtimeMs !== initial.mtimeMs || after.ctimeMs !== initial.ctimeMs || after.nlink !== 1 || final.dev !== initial.dev || final.ino !== initial.ino || final.isSymbolicLink()) throw new Error('integrity mismatch')
    return capture ? Buffer.concat(chunks) : undefined
  } finally { await handle.close() }
}

function safeRelative(value: string) {
  return !!value && !value.includes('\\') && value.split('/').every(part => !!part && part !== '.' && part !== '..') && !path.isAbsolute(value)
}

/** Captured bytes, when requested, are hash-checked before staging. Not a host sandbox or same-user isolation. */
export async function verifyRegisteredTemplate(templatesRoot: string, template: RegisteredXcodeTemplate, capture = false, allowedGeneratedDirectories: readonly string[] = []) {
  await checkedRoot(templatesRoot)
  if (!safeRelative(template.rootRelativePath)) throw new Error('invalid root')
  const root = path.resolve(templatesRoot, template.rootRelativePath)
  within(templatesRoot, root)
  await checkedRoot(root)
  if (!template.files.length || template.files.length > 128 || template.files.reduce((total, file) => total + file.sizeBytes, 0) > 256 * 1024 * 1024) throw new Error('template limit')
  for (const file of template.files) {
    if (!safeRelative(file.path) || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('invalid registration')
  }
  const captured = new Map<string, Buffer>()
  const known = new Map(template.files.map(file => [file.path, file]))
  if (known.size !== template.files.length) throw new Error('duplicate path')
  const seen = new Set<string>()
  const scan = async (directory: string, depth: number): Promise<void> => {
    if (depth > 12) throw new Error('depth limit')
    const entries = await readdir(directory, { withFileTypes: true })
    if (entries.length > 128) throw new Error('entry limit')
    for (const entry of entries) {
      const filename = path.join(directory, entry.name)
      const relative = path.relative(root, filename).split(path.sep).join('/')
      if (entry.isSymbolicLink()) throw new Error('linked input')
      if (entry.isDirectory()) {
        if (![...known.keys()].some(name => name.startsWith(`${relative}/`)) && !allowedGeneratedDirectories.includes(relative)) throw new Error('unregistered directory')
        await checkedRoot(filename)
        await scan(filename, depth + 1)
      } else {
        const file = known.get(relative)
        if (!file || !entry.isFile()) throw new Error('unregistered input')
        const bytes = await checkedFile(root, filename, file.sizeBytes, file.sha256, capture)
        if (bytes) captured.set(relative, bytes)
        seen.add(relative)
      }
    }
  }
  await scan(root, 0)
  if (seen.size !== known.size) throw new Error('missing input')
  return captured
}
