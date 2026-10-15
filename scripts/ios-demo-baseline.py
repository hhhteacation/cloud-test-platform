#!/usr/bin/env python3
"""Read-only raw Demo baseline. VendDocuments only; never uploads or launches.
Usage: ios-demo-baseline.py <udid> <bundle> <import_uuid_v4> <bytes> <sha256>
A complete root listing must contain exactly the imported MP4. Recheck listings
and metadata after independent streaming readback; close failure suppresses JSON.
This is an observation, not a device lease or proof of future SDK completion.
"""
import asyncio
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys


def helper():
    spec = importlib.util.spec_from_file_location('trusted_demo_output', Path(__file__).with_name('ios-demo-output.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def validate(args):
    if len(args) != 5:
        raise ValueError('expected five explicit arguments')
    udid, bundle, import_id, size, digest = args
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,127}', udid):
        raise ValueError('invalid device identity')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,254}', bundle):
        raise ValueError('invalid application identity')
    if not re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', import_id):
        raise ValueError('invalid completed import ID')
    if not re.fullmatch(r'[1-9][0-9]{0,8}', size) or int(size) > 268435456:
        raise ValueError('invalid input size')
    if not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError('invalid input digest')
    return udid, bundle, import_id, int(size), digest


async def baseline(service, args, util):
    udid, bundle, import_id, size, expected_digest = args
    filename = 'compat-upload-' + import_id + '.mp4'
    remote = 'Documents/' + filename
    output_name = 'output_' + filename

    async def directories():
        names = await util.listing(service, 'Documents')
        if sorted(n for n in names if n.lower().endswith('.mp4')) != [filename]:
            raise ValueError('expected exactly the imported root MP4; missing or extra MP4')
        outputs = None
        if 'output' in names:
            outputs = await util.listing(service, 'Documents/output')
            if output_name in outputs:
                raise ValueError('expected output already exists; do not overwrite or attribute to a new run')
        return sorted(names), None if outputs is None else sorted(outputs)

    before_listing = await directories()
    before = util.regular(await service.stat(remote))
    if int(before['st_size']) != size:
        raise ValueError('input size mismatch')
    digest = hashlib.sha256()
    handle = await service.fopen(remote, 'r')
    try:
        remaining = size
        while remaining:
            count = min(remaining, 65536)
            chunk = await service.fread(handle, count)
            if not isinstance(chunk, bytes) or not chunk or len(chunk) > count:
                raise ValueError('incomplete or excessive input readback')
            digest.update(chunk)
            remaining -= len(chunk)
        if await service.fread(handle, 1):
            raise ValueError('input grew during readback')
    finally:
        await service.fclose(handle)
    if util.regular(await service.stat(remote)) != before or await directories() != before_listing:
        raise ValueError('Documents or input changed during baseline')
    if digest.hexdigest() != expected_digest:
        raise ValueError('input digest mismatch')
    return {'status': 'baseline_verified', 'target': {'udid': udid, 'bundleId': bundle},
            'importId': import_id, 'remotePath': remote, 'byteLength': size,
            'sha256': expected_digest, 'expectedOutputAbsent': True,
            'rootMp4Count': 1, 'sdkSuccessProven': False}


async def main(argv=None):
    service = None
    try:
        args = validate(sys.argv[1:] if argv is None else argv)
        util = helper()
        service = await util.load_afc().open_afc(args[0], args[1], documents_only=True)
        result = await baseline(service, args, util)
    except Exception as error:
        print(f'Demo baseline failed: {error}', file=sys.stderr)
        return 4
    finally:
        if service is not None:
            try:
                await service.close()
            except Exception as error:
                print(f'Demo baseline cleanup failed: {error}', file=sys.stderr)
                return 4
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
