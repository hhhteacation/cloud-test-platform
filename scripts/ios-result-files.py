#!/usr/bin/env python3
"""POSIX descriptor-relative files boundary; requires trusted runner-owned directories.
Python 3.9+. No shell, caller-controlled absolute result paths, or device operations.
"""
import base64
import json
import os
import re
import stat
import sys
import uuid
from contextlib import ExitStack

MAX_MEDIA = 256 * 1024 * 1024


def directory(stack, path, parent=None, create=False):
    if create:
        try:
            os.mkdir(path, 0o700, dir_fd=parent)
            os.fsync(parent)
        except FileExistsError:
            pass
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def parent_for(stack, root, path, create=False):
    if not re.fullmatch(r'attempts/[A-Za-z0-9][A-Za-z0-9_-]{0,127}/(results|outputs)/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.(json(?:\.complete)?|mp4)', path):
        raise ValueError('UNSAFE_PATH')
    parts = path.split('/')
    fd = root
    for part in parts[:-1]:
        fd = directory(stack, part, fd, create)
    return fd, parts[-1]


def read_file(stack, root, path, limit):
    parent, name = parent_for(stack, root, path)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    stack.callback(os.close, fd)
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise ValueError('UNSAFE_FILE')
    if before.st_size > limit:
        raise ValueError('FILE_TOO_LARGE')
    chunks = []
    size = 0
    while True:
        chunk = os.read(fd, min(1024 * 1024, limit + 1 - size))
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
        if size > limit:
            raise ValueError('FILE_TOO_LARGE')
    after = os.fstat(fd)
    fingerprint = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns, value.st_nlink)
    if fingerprint(before) != fingerprint(after) or size != after.st_size:
        raise ValueError('FILE_CHANGED')
    return b''.join(chunks)


def publish_file(stack, root, path, data, limit):
    if len(data) > limit:
        raise ValueError('FILE_TOO_LARGE')
    parent, name = parent_for(stack, root, path, True)
    temporary = '.publish-' + uuid.uuid4().hex
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, 'wb') as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        try:
            # Atomic no-replace publication; never overwrite an earlier result.
            os.link(temporary, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        except FileExistsError:
            if read_file(stack, root, path, limit) != data:
                raise ValueError('FILE_CONFLICT')
    finally:
        os.unlink(temporary, dir_fd=parent)
        os.fsync(parent)


def main(request):
    limit = request['maxOutputBytes']
    if type(limit) is not int or not 0 < limit <= MAX_MEDIA:
        raise ValueError('INVALID_LIMIT')
    with ExitStack() as stack:
        root = directory(stack, '/')
        for component in request['root'].split('/')[1:]:
            if not component or component in ('.', '..'):
                raise ValueError('UNSAFE_ROOT')
            root = directory(stack, component, root)
        identity = os.fstat(root)
        if str(identity.st_dev) != request['device'] or str(identity.st_ino) != request['inode']:
            raise ValueError('ROOT_CHANGED')
        if request['operation'] == 'publish':
            if request.get('outputBytes') is not None:
                publish_file(stack, root, request['outputPath'], base64.b64decode(request['outputBytes'], validate=True), limit)
            publish_file(stack, root, request['resultPath'], base64.b64decode(request['resultBytes'], validate=True), 64 * 1024)
            # Commit marker LAST: partial output/result publication is never completion.
            publish_file(stack, root, request['markerPath'], base64.b64decode(request['completionBytes'], validate=True), 4096)
            return {'status': 'published'}
        if request['operation'] != 'read':
            raise ValueError('INVALID_OPERATION')
        try:
            marker = read_file(stack, root, request['markerPath'], 4096)
        except FileNotFoundError:
            return {'status': 'pending'}
        result = read_file(stack, root, request['resultPath'], 64 * 1024)
        try:
            output = read_file(stack, root, request['outputPath'], limit)
        except FileNotFoundError:
            output = None
        encode = lambda value: base64.b64encode(value).decode('ascii') if value is not None else None
        return {'status': 'complete', 'completionBytes': encode(marker), 'resultBytes': encode(result), 'outputBytes': encode(output)}


try:
    raw = sys.stdin.buffer.read(360 * 1024 * 1024 + 1)
    if len(raw) > 360 * 1024 * 1024:
        raise ValueError('REQUEST_TOO_LARGE')
    response = main(json.loads(raw))
except (OSError, ValueError, KeyError, TypeError) as error:
    response = {'status': 'failed', 'code': str(error) if isinstance(error, ValueError) else 'FILESYSTEM_ERROR'}
sys.stdout.write(json.dumps(response))
