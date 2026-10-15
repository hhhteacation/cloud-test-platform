#!/usr/bin/env python3
"""Trusted AFC helper. Container-relative paths; no shell interpolation.

Usage: ios-afc.py <action> <udid> <bundle_id> <path> [path] [byte_limit]
Actions: ls, rm, push, pull, exists; controlled: prepare-attempt,
push-exclusive, pull-bounded, cleanup-attempt; Demo Documents-only actions:
probe-demo-documents, upload-demo-video (trusted exclusive device gate required).
Exit codes: 0 success; 2 usage; 3 confirmed AFC OBJECT_NOT_FOUND;
4 connection, permission, observation, transfer, or service cleanup failure.
"""
import asyncio
import sys
import re
import os
import stat
import hashlib
import json

from pymobiledevice3.exceptions import AfcException
from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.afc import AfcError
from pymobiledevice3.services.house_arrest import HouseArrestService


class OwnedAfcConnection:
    """Keep both connections owned until they are closed before asyncio exits."""
    def __init__(self, service, lockdown):
        self.service = service
        self.lockdown = lockdown

    def __getattr__(self, name):
        return getattr(self.service, name)

    async def close(self):
        # HouseArrestService.close() closes AFC, not its supplied lockdown
        # provider. Both need explicit cleanup; failure must override success.
        try:
            await self.service.close()
        finally:
            await self.lockdown.close()


async def open_afc(udid, bundle_id, documents_only=False):
    lockdown = await create_using_usbmux(udid)
    try:
        service = await HouseArrestService.create(lockdown=lockdown, bundle_id=bundle_id, documents_only=documents_only)
    except BaseException:
        await lockdown.close()
        raise
    return OwnedAfcConnection(service, lockdown)


def missing(error):
    return isinstance(error, AfcException) and error.status == AfcError.OBJECT_NOT_FOUND


# These actions are used only under a trusted host device gate. AFC has no
# open(O_NOFOLLOW|O_EXCL) primitive: metadata checks do not defeat a concurrent
# namespace writer. The gate must exclude other host writers; the controlled
# app must not mutate inputs and must be independently stopped before cleanup.
MAX_BYTES = 256 * 1024 * 1024
ID = r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}'
ROOT = r'Documents/compat-platform/attempts/' + ID


def controlled_path(path, root_only=False):
    pattern = ROOT if root_only else ROOT + r'/(?:test-manifest\.json|inputs/' + ID + r'\.mp4|outputs/' + ID + r'\.mp4|results/' + ID + r'\.json(?:\.complete)?)'
    if re.fullmatch(pattern, path) is None:
        raise ValueError('invalid controlled attempt path')
    return path.split('/')


def validate_controlled(action, args):
    if action in ('prepare-attempt', 'cleanup-attempt'):
        controlled_path(args[0], True)
        return
    remote = args[1] if action == 'push-exclusive' else args[0]
    controlled_path(remote)
    relative = '/'.join(remote.split('/')[4:])
    pattern = r'(?:test-manifest\.json|inputs/' + ID + r'\.mp4)' if action == 'push-exclusive' else r'(?:test-manifest\.json|inputs/' + ID + r'\.mp4|outputs/' + ID + r'\.mp4|results/' + ID + r'\.json(?:\.complete)?)'
    if re.fullmatch(pattern, relative) is None:
        raise ValueError('invalid controlled access direction')
    limit = int(args[2])
    if limit < 1 or limit > MAX_BYTES:
        raise ValueError('invalid bounded transfer limit')


def valid_info(info, kind):
    if info.get('st_ifmt') != kind or 'LinkTarget' in info:
        raise ValueError('AFC path type or link is unsafe')
    if kind == 'S_IFREG' and int(info.get('st_nlink', 0)) != 1:
        raise ValueError('AFC file link count is unsafe')
    return info


async def parents(service, path):
    parts = path.split('/')
    for count in range(1, len(parts)):
        valid_info(await service.stat('/'.join(parts[:count])), 'S_IFDIR')


async def target_info(service, path):
    # A generic AFC READ_ERROR is not absence evidence. Confirm absence from
    # a complete parent listing, then treat any stat failure as observation failure.
    parent, name = path.rsplit('/', 1)
    if name not in await service.listdir(parent):
        return None
    return await service.stat(path)


async def controlled_operate(service, action, args):
    validate_controlled(action, args)
    if action == 'prepare-attempt':
        parts = controlled_path(args[0], True)
        # Create only shared parents when confirmed absent, never reuse an attempt.
        valid_info(await service.stat('Documents'), 'S_IFDIR')
        for count in range(2, len(parts) + 1):
            path = '/'.join(parts[:count])
            info = await target_info(service, path)
            if info is not None:
                valid_info(info, 'S_IFDIR')
                if count == len(parts):
                    raise ValueError('attempt already exists')
            else:
                await service.makedirs(path)
                valid_info(await service.stat(path), 'S_IFDIR')
        for child in ('inputs', 'outputs', 'results'):
            await service.makedirs(args[0] + '/' + child)
            valid_info(await service.stat(args[0] + '/' + child), 'S_IFDIR')
        return 0
    if action == 'cleanup-attempt':
        controlled_path(args[0], True)
        await parents(service, args[0])
        info = await target_info(service, args[0])
        if info is None:
            return 3
        valid_info(info, 'S_IFDIR')
        paths = []
        # Preflight the entire bounded tree before deleting anything.
        for name in await service.listdir(args[0]):
            if name not in ('inputs', 'outputs', 'results', 'test-manifest.json'):
                raise ValueError('unexpected attempt member')
            path = args[0] + '/' + name
            if name == 'test-manifest.json':
                valid_info(await service.stat(path), 'S_IFREG')
                paths.append((path, 'S_IFREG'))
            else:
                valid_info(await service.stat(path), 'S_IFDIR')
                for filename in await service.listdir(path):
                    member = path + '/' + filename
                    controlled_path(member)
                    valid_info(await service.stat(member), 'S_IFREG')
                    paths.append((member, 'S_IFREG'))
                    if len(paths) > 10_000:
                        raise ValueError('attempt cleanup too large')
                paths.append((path, 'S_IFDIR'))
        paths.append((args[0], 'S_IFDIR'))
        for path, kind in paths:
            await parents(service, path)
            valid_info(await service.stat(path), kind)
            if not await service.rm_single(path, force=False):
                raise RuntimeError('AFC removal did not confirm success')
        return 0
    remote = args[1] if action == 'push-exclusive' else args[0]
    controlled_path(remote)
    limit = int(args[2])
    if limit < 1 or limit > MAX_BYTES:
        raise ValueError('invalid bounded transfer limit')
    await parents(service, remote)
    info = await target_info(service, remote)
    if action == 'push-exclusive':
        if info is not None:
            raise ValueError('refusing existing remote target')
        with os.fdopen(os.open(args[0], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
            local = os.fstat(handle.fileno())
            if not stat.S_ISREG(local.st_mode) or local.st_nlink != 1 or local.st_size > limit:
                raise ValueError('unsafe local input snapshot')
            data = handle.read(limit + 1)
        if len(data) > limit:
            raise ValueError('input exceeds byte limit')
        await service.set_file_contents(remote, data)
        info = valid_info(await service.stat(remote), 'S_IFREG')
        if int(info['st_size']) != len(data):
            raise ValueError('incomplete remote write')
        return 0
    if info is None:
        return 3
    valid_info(info, 'S_IFREG')
    size = int(info['st_size'])
    if size < 0 or size > limit:
        raise ValueError('remote file exceeds byte limit')
    handle = await service.fopen(remote, 'r')
    try:
        data = await service.fread(handle, size) if size else b''
    finally:
        await service.fclose(handle)
    after = valid_info(await service.stat(remote), 'S_IFREG')
    if after != info or len(data) != size:
        raise ValueError('remote snapshot changed')
    with open(args[1], 'xb') as handle:
        handle.write(data)
    print(len(data))
    return 0


# Separate from manifest attempts: the original Demo scans only Documents/*.mp4.
# VendDocuments is requested explicitly, with no fallback to VendContainer.
# The caller MUST hold the platform-wide device fence and prove the Demo stopped
# for upload. AFC checks/rename do not provide no-clobber against another writer.
DEMO_UPLOAD_ID = r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'


def validate_demo(action, args):
    if action == 'probe-demo-documents':
        return
    if re.fullmatch(DEMO_UPLOAD_ID, args[1]) is None:
        raise ValueError('invalid Demo upload ID')
    if re.fullmatch(r'[a-f0-9]{64}', args[2]) is None:
        raise ValueError('invalid expected video digest')
    if re.fullmatch(r'[1-9][0-9]{0,8}', args[3]) is None or int(args[3]) > MAX_BYTES:
        raise ValueError('invalid Demo upload byte limit')
    if not os.path.isabs(args[0]) or '\x00' in args[0]:
        raise ValueError('Demo source must be an absolute trusted snapshot path')


async def verify_demo_file(service, remote, size, expected_digest):
    before = dict(valid_info(await service.stat(remote), 'S_IFREG'))
    if int(before['st_size']) != size:
        raise ValueError('incomplete Demo video write')
    handle = await service.fopen(remote, 'r')
    digest = hashlib.sha256()
    remaining = size
    try:
        while remaining:
            requested = min(remaining, 64 * 1024)
            data = await service.fread(handle, requested)
            if not data or len(data) > requested:
                raise ValueError('incomplete Demo video readback')
            digest.update(data)
            remaining -= len(data)
    finally:
        await service.fclose(handle)
    after = valid_info(await service.stat(remote), 'S_IFREG')
    if after != before or digest.hexdigest() != expected_digest:
        raise ValueError('Demo video readback digest or metadata mismatch')


async def demo_operate(service, action, args, udid, bundle_id):
    validate_demo(action, args)
    valid_info(await service.stat('Documents'), 'S_IFDIR')
    if action == 'probe-demo-documents':
        # A successful Documents read is NOT write permission, idle or SDK proof.
        names = await service.listdir('Documents')
        if any(not isinstance(name, str) or not name or name in ('.', '..') or '/' in name or '\\' in name
               or any(ord(char) < 32 or ord(char) == 127 for char in name) for name in names):
            raise ValueError('invalid Demo Documents listing')
        if len(set(names)) != len(names):
            raise ValueError('duplicate Demo Documents listing')
        print(json.dumps({'target': {'udid': udid, 'bundleId': bundle_id},
                          'directory': 'Documents', 'entryCount': len(names),
                          'readAccessConfirmed': True, 'writeAccessConfirmed': False}))
        return 0
    source, upload_id, expected_digest, limit_text = args
    limit = int(limit_text)
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size != limit:
            raise ValueError('unsafe or oversized Demo source snapshot')
        data = handle.read(limit + 1)
        after = os.fstat(handle.fileno())
    if (len(data) != before.st_size or len(data) > limit
            or (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            != (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or hashlib.sha256(data).hexdigest() != expected_digest):
        raise ValueError('Demo source snapshot changed or digest mismatch')
    pending = 'Documents/compat-upload-' + upload_id + '.pending'
    remote = 'Documents/compat-upload-' + upload_id + '.mp4'
    # Never reuse an ID, overwrite another video or delete on failure. Partial
    # files remain scoped evidence for explicit recovery after proven idle.
    if await target_info(service, pending) is not None or await target_info(service, remote) is not None:
        raise ValueError('refusing existing Demo upload target')
    await service.set_file_contents(pending, data)
    await verify_demo_file(service, pending, len(data), expected_digest)
    valid_info(await service.stat('Documents'), 'S_IFDIR')
    if await target_info(service, remote) is not None:
        raise ValueError('Demo upload target appeared before publish')
    await service.rename(pending, remote)
    await verify_demo_file(service, remote, len(data), expected_digest)
    print(json.dumps({'target': {'udid': udid, 'bundleId': bundle_id}, 'remotePath': remote,
                      'byteLength': len(data), 'sha256': expected_digest}))
    return 0


async def operate(service, action, args):
    if action in ('prepare-attempt', 'push-exclusive', 'pull-bounded', 'cleanup-attempt'):
        return await controlled_operate(service, action, args)
    if action == 'ls':
        # Only the directory itself being absent qualifies as exit 3. A file
        # disappearing mid-observation is an incomplete sample, not an empty dir.
        try:
            names = await service.listdir(args[0])
        except AfcException as error:
            if missing(error):
                return 3
            raise
        lines = []
        for name in sorted(names):
            info = await service.stat(f'{args[0].rstrip("/")}/{name}')
            size = int(info['st_size'])
            if size < 0 or any(ord(char) < 32 or ord(char) == 127 for char in name) or '/' in name or '\\' in name:
                raise ValueError('invalid AFC listing metadata')
            lines.append(f'{size}\t{name}')
        # Do not publish a partial snapshot if one member could not be stat-ed.
        if lines:
            print('\n'.join(lines))
        return 0
    if action in ('exists', 'rm'):
        try:
            if action == 'exists':
                await service.stat(args[0])
            elif not await service.rm_single(args[0], force=False):
                raise RuntimeError('AFC removal did not confirm success')
        except AfcException as error:
            if missing(error):
                return 3
            raise
        return 0
    if action == 'push':
        with open(args[0], 'rb') as handle:
            await service.set_file_contents(args[1], handle.read())
        return 0
    if action == 'pull':
        data = await service.get_file_contents(args[0])
        with open(args[1], 'wb') as handle:
            handle.write(data)
        print(len(data))
        return 0
    return 2


async def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ''
    counts = {'ls': 5, 'rm': 5, 'exists': 5, 'push': 6, 'pull': 6, 'prepare-attempt': 5, 'cleanup-attempt': 5, 'push-exclusive': 7, 'pull-bounded': 7, 'probe-demo-documents': 4, 'upload-demo-video': 8}
    if action not in counts or len(sys.argv) != counts[action]:
        print(__doc__, file=sys.stderr)
        return 2
    service = None
    result = 4
    try:
        if action in ('prepare-attempt', 'cleanup-attempt', 'push-exclusive', 'pull-bounded'):
            validate_controlled(action, sys.argv[4:])
        if action in ('probe-demo-documents', 'upload-demo-video'):
            validate_demo(action, sys.argv[4:])
            service = await open_afc(sys.argv[2], sys.argv[3], documents_only=True)
            result = await demo_operate(service, action, sys.argv[4:], sys.argv[2], sys.argv[3])
        else:
            service = await open_afc(sys.argv[2], sys.argv[3])
            result = await operate(service, action, sys.argv[4:])
    except Exception as error:
        print(f'AFC {action} failed: {error}', file=sys.stderr)
    finally:
        if service is not None:
            try:
                await service.close()
            except Exception as error:
                print(f'AFC service cleanup failed: {error}', file=sys.stderr)
                result = 4
    return result


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
