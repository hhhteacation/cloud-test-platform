/** Explicit read-only observation. No .env.local, DB, pairing, signing, install, launch or AFC writes. */
import path from 'node:path'
import { lstat, realpath, mkdtemp, writeFile } from 'node:fs/promises'
import { checkIosDeviceReadiness } from '../apps/api/src/ios/device-readiness.ts'
import { BoundedProcessRunner } from '../apps/api/src/process.ts'

const udid = process.env.IOS_READINESS_UDID
const output = process.env.IOS_READINESS_OUTPUT_DIR
if (process.argv.length !== 2 || !udid || !output || !path.isAbsolute(output)) {
  console.error('Explicit IOS_READINESS_UDID and absolute existing private IOS_READINESS_OUTPUT_DIR required; no CLI arguments accepted.')
  process.exitCode = 2
} else {
  const controller = new AbortController(), cancel = () => controller.abort()
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel)
  try {
    const info = await lstat(output)
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()
      || (info.mode & 0o077) !== 0 || await realpath(output) !== path.resolve(output)) throw new Error('UNSAFE_OBSERVATION_OUTPUT_DIR')
    const observation = await checkIosDeviceReadiness({ udid, bundleId: 'com.morphoinc.VideoStabilizerDemoAPO' }, new BoundedProcessRunner(), controller.signal)
    const dir = await mkdtemp(path.join(output, 'observation-'))
    await writeFile(path.join(dir, 'observation.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ ...observation, evidenceDirectory: dir }, null, 2))
    // Zero means prerequisite observations ONLY, not installation/test authorization.
    process.exitCode = observation.status === 'prerequisites_observed' ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'DEVICE_OBSERVATION_FAILED'); process.exitCode = 2
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}
