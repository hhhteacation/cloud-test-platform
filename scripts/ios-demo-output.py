#!/usr/bin/env python3
"""Read-only original-Demo output observation, NOT an SDK pass receipt.

Usage: ios-demo-output.py <udid> <bundle_id> <import_uuid_v4> <absolute_local_snapshot> <max_bytes>
Only VendDocuments and one derived output path are accessed. No launch, remote
writes, deletes, retries, protocol marker synthesis or database mutation. A
snapshot is a candidate: completion, SDK return code and attribution to a fresh
launch must be independently established. Failed/partial local files are kept.
"""
import asyncio
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys

MAX_BYTES = 256 * 1024 * 1024
UUID = r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'


def validate(args):
    if len(args) != 5:
        raise ValueError('expected five explicit arguments')
    udid, bundle, import_id, local, limit = args
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,127}', udid):
        raise ValueError('invalid device identity')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,254}', bundle):
        raise ValueError('invalid application identity')
    if not re.fullmatch(UUID, import_id):
        raise ValueError('invalid completed import ID')
    if not re.fullmatch(r'[1-9][0-9]{0,8}', limit) or int(limit) > MAX_BYTES:
        raise ValueError('invalid output byte limit')
    if not os.path.isabs(local) or '\x00' in local or os.path.normpath(local) != local:
        raise ValueError('snapshot must be a canonical absolute path')
    parent = os.path.dirname(local)
    info = os.lstat(parent)
    if (not stat.S_ISDIR(info.st_mode) or os.path.realpath(parent) != parent
            or info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ValueError('snapshot parent must be a private owned directory')
    if os.path.lexists(local):
        raise ValueError('snapshot already exists; never overwrite or retry')
    return udid, bundle, import_id, local, int(limit)


def regular(info):
    if info.get('st_ifmt') != 'S_IFREG' or 'LinkTarget' in info or int(info.get('st_nlink', 0)) != 1:
        raise ValueError('unsafe output file type or link count')
    return dict(info)


def directory(info):
    if info.get('st_ifmt') != 'S_IFDIR' or 'LinkTarget' in info:
        raise ValueError('unsafe output parent directory')


async def listing(service, directory_path):
    directory(await service.stat(directory_path))
    names = await service.listdir(directory_path)
    if (not isinstance(names, list) or len(names) > 4096
            or any(not isinstance(n, str) or not n or n in ('.', '..') or '/' in n or '\\' in n
                   or any(ord(c) < 32 or ord(c) == 127 for c in n) for n in names)
            or len(names) != len(set(names))):
        raise ValueError('invalid or excessive complete directory listing')
    return names


async def observe(service, args):
    udid, bundle, import_id, local, limit = args
    remote = 'Documents/output/output_compat-upload-' + import_id + '.mp4'
    base = {'target': {'udid': udid, 'bundleId': bundle}, 'importId': import_id,
            'remotePath': remote, 'sdkSuccessProven': False}
    if 'output' not in await listing(service, 'Documents'):
        return {**base, 'status': 'output_not_observed', 'reason': 'output_directory_absent'}
    if remote.rsplit('/', 1)[1] not in await listing(service, 'Documents/output'):
        return {**base, 'status': 'output_not_observed', 'reason': 'expected_output_absent'}
    before = regular(await service.stat(remote))
    size = int(before['st_size'])
    if size < 1 or size > limit:
        raise ValueError('output empty or exceeds bounded snapshot limit')
    digest = hashlib.sha256()
    remote_handle = await service.fopen(remote, 'r')
    try:
        # Exclusive local creation: no partial file is ever removed/reused.
        fd = os.open(local, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as target:
            remaining = size
            while remaining:
                requested = min(remaining, 64 * 1024)
                chunk = await service.fread(remote_handle, requested)
                if not isinstance(chunk, bytes) or not chunk or len(chunk) > requested:
                    raise ValueError('incomplete or excessive output readback')
                target.write(chunk)
                digest.update(chunk)
                remaining -= len(chunk)
            if await service.fread(remote_handle, 1):
                raise ValueError('output grew during readback')
            target.flush()
            os.fsync(target.fileno())
    finally:
        await service.fclose(remote_handle)
    directory(await service.stat('Documents'))
    directory(await service.stat('Documents/output'))
    after = regular(await service.stat(remote))
    if before != after:
        raise ValueError('output metadata changed during readback; completion is unknown')
    return {**base, 'status': 'output_candidate', 'localPath': local,
            'byteLength': size, 'sha256': digest.hexdigest(), 'readbackMetadataStable': True}


def load_afc():
    spec = importlib.util.spec_from_file_location('trusted_ios_afc_output', Path(__file__).with_name('ios-afc.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def main(argv=None):
    service = None
    try:
        args = validate(sys.argv[1:] if argv is None else argv)
        service = await load_afc().open_afc(args[0], args[1], documents_only=True)
        result = await observe(service, args)
    except Exception as error:
        print(f'Demo output observation failed: {error}', file=sys.stderr)
        return 4
    finally:
        if service is not None:
            try:
                await service.close()
            except Exception as error:
                print(f'Demo output connection cleanup failed: {error}', file=sys.stderr)
                # No JSON success receipt if either AFC or lockdown close fails.
                return 4
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
