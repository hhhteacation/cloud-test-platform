"""Original-Demo read-only candidate collection; no phone calls permitted."""
import asyncio
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch
from test_ios_afc import DemoService, UPLOAD_ID

spec = importlib.util.spec_from_file_location('demo_output', Path(__file__).resolve().parents[1] / 'ios-demo-output.py')
output = importlib.util.module_from_spec(spec)
spec.loader.exec_module(output)
REMOTE = 'Documents/output/output_compat-upload-' + UPLOAD_ID + '.mp4'


class OutputTests(unittest.TestCase):
    def fake(self, data=b'candidate'):
        service = DemoService()
        service.nodes['Documents/output'] = {'st_ifmt': 'S_IFDIR', 'st_size': 0}
        service.file(REMOTE, data)
        offsets = {}
        async def fopen(remote, mode):
            service.events.append(('open', remote))
            offsets[remote] = 0
            return remote
        async def fread(handle, count):
            service.events.append(('read', count))
            start = offsets[handle]
            chunk = service.contents[handle][start:start + count]
            offsets[handle] += len(chunk)
            return chunk
        service.fopen = fopen
        service.fread = fread
        return service

    def invoke(self, service, local, limit='4096', import_id=UPLOAD_ID):
        connect = AsyncMock(return_value=service)
        with patch.object(output, 'load_afc', return_value=types.SimpleNamespace(open_afc=connect)), \
                contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(output.main(['fixture-udid', 'com.example.app', import_id, str(local), limit]))
        return code, stdout.getvalue(), stderr.getvalue(), connect

    def test_candidate_is_bounded_hashed_private_and_not_sdk_success(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            target = Path(root) / 'candidate.mp4'; fake = self.fake()
            code, stdout, _, connect = self.invoke(fake, target)
            self.assertEqual(code, 0)
            receipt = json.loads(stdout)
            self.assertEqual(receipt['status'], 'output_candidate')
            self.assertFalse(receipt['sdkSuccessProven'])
            self.assertEqual(receipt['sha256'], hashlib.sha256(b'candidate').hexdigest())
            self.assertEqual(receipt['remotePath'], REMOTE)
            self.assertEqual(target.read_bytes(), b'candidate')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            connect.assert_awaited_once_with('fixture-udid', 'com.example.app', documents_only=True)
            fake.close.assert_awaited_once()
            self.assertFalse(any(kind in ('write', 'rename', 'rm') for kind, _ in fake.events))

    def test_confirmed_missing_never_creates_local_file(self):
        for missing in ('directory', 'file'):
            with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
                target = Path(root) / 'candidate.mp4'; fake = self.fake()
                del fake.nodes[REMOTE]
                if missing == 'directory': del fake.nodes['Documents/output']
                code, stdout, _, _ = self.invoke(fake, target)
                self.assertEqual(code, 0)
                self.assertEqual(json.loads(stdout)['status'], 'output_not_observed')
                self.assertFalse(target.exists())

    def test_observation_failure_is_not_missing(self):
        for defect in ('permission', 'duplicate', 'unsafe-name', 'output-link', 'file-link', 'hardlink'):
            with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
                fake = self.fake()
                if defect == 'permission': fake.listdir = AsyncMock(side_effect=RuntimeError('denied'))
                elif defect == 'duplicate': fake.listdir = AsyncMock(return_value=['output', 'output'])
                elif defect == 'unsafe-name': fake.listdir = AsyncMock(return_value=['../output'])
                elif defect == 'output-link': fake.nodes['Documents/output']['st_ifmt'] = 'S_IFLNK'
                elif defect == 'file-link': fake.nodes[REMOTE]['st_ifmt'] = 'S_IFLNK'
                else: fake.nodes[REMOTE]['st_nlink'] = 2
                code, stdout, _, _ = self.invoke(fake, Path(root) / 'snapshot.mp4')
                self.assertEqual((code, stdout), (4, ''))

    def test_empty_or_oversized_output_is_not_a_candidate(self):
        for data, limit in ((b'', '4096'), (b'candidate', '8')):
            with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
                code, stdout, _, _ = self.invoke(self.fake(data), Path(root) / 'snapshot.mp4', limit)
                self.assertEqual((code, stdout), (4, ''))

    def test_metadata_change_keeps_partial_evidence_without_success(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); read = fake.fread
            async def changing(handle, size):
                chunk = await read(handle, size)
                fake.nodes[REMOTE]['st_mtime'] = 'changed'
                return chunk
            fake.fread = changing
            target = Path(root) / 'snapshot.mp4'
            code, stdout, stderr, _ = self.invoke(fake, target)
            self.assertEqual((code, stdout), (4, ''))
            self.assertIn('metadata changed', stderr)
            self.assertTrue(target.exists())
            self.assertIn(('close-file', REMOTE), fake.events)

    def test_short_or_excessive_read_has_no_success_receipt(self):
        for result in (b'', b'too-long-for-request'):
            with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
                fake = self.fake(); fake.fread = AsyncMock(return_value=result)
                self.assertEqual(self.invoke(fake, Path(root) / 'snapshot.mp4')[:2], (4, ''))

    def test_growth_after_expected_size_is_rejected(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); fake.fread = AsyncMock(side_effect=[b'candidate', b'x'])
            self.assertEqual(self.invoke(fake, Path(root) / 'snapshot.mp4')[:2], (4, ''))

    def test_no_overwrite_or_connect_on_invalid_local_or_identity(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            target = Path(root) / 'snapshot.mp4'; target.write_bytes(b'old')
            for identity, limit, local in ((UPLOAD_ID, '4096', target), ('../escape', '4096', Path(root) / 'new'),
                                          (UPLOAD_ID, '268435457', Path(root) / 'new'), (UPLOAD_ID, '0', Path(root) / 'new'),
                                          (UPLOAD_ID, '4096', Path('relative.mp4'))):
                code, stdout, _, connect = self.invoke(self.fake(), local, limit, identity)
                self.assertEqual((code, stdout), (4, ''))
                connect.assert_not_awaited()
            self.assertEqual(target.read_bytes(), b'old')

    def test_shared_or_symlinked_local_parent_is_rejected(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            shared = Path(root) / 'shared'; shared.mkdir(mode=0o755)
            link = Path(root) / 'link'; link.symlink_to(root)
            for parent in (shared, link):
                code, stdout, _, connect = self.invoke(self.fake(), parent / 'snapshot.mp4')
                self.assertEqual((code, stdout), (4, ''))
                connect.assert_not_awaited()

    def test_cleanup_failure_suppresses_candidate_and_absence_receipts(self):
        for exists in (True, False):
            with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
                fake = self.fake()
                if not exists: del fake.nodes[REMOTE]
                fake.close.side_effect = RuntimeError('close failed')
                code, stdout, stderr, _ = self.invoke(fake, Path(root) / 'snapshot.mp4')
                self.assertEqual((code, stdout), (4, ''))
                self.assertIn('cleanup failed', stderr)

    def test_remote_file_close_failure_suppresses_receipt(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); fake.fclose = AsyncMock(side_effect=RuntimeError('file close failed'))
            code, stdout, stderr, _ = self.invoke(fake, Path(root) / 'snapshot.mp4')
            self.assertEqual((code, stdout), (4, ''))
            self.assertIn('file close failed', stderr)
            fake.close.assert_awaited_once()

    def test_listed_file_stat_failure_is_not_confirmed_missing(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); original = fake.stat
            async def broken(path):
                if path == REMOTE: raise RuntimeError('read error')
                return await original(path)
            fake.stat = broken
            code, stdout, _, _ = self.invoke(fake, Path(root) / 'snapshot.mp4')
            self.assertEqual((code, stdout), (4, ''))

    def test_parent_mutation_after_read_is_rejected(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); read = fake.fread
            async def changing(handle, count):
                chunk = await read(handle, count)
                if not chunk: fake.nodes['Documents/output']['st_ifmt'] = 'S_IFLNK'
                return chunk
            fake.fread = changing
            self.assertEqual(self.invoke(fake, Path(root) / 'snapshot.mp4')[:2], (4, ''))

    def test_cancelled_read_closes_file_and_connections_without_receipt(self):
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            fake = self.fake(); fake.fread = AsyncMock(side_effect=asyncio.CancelledError())
            with self.assertRaises(asyncio.CancelledError):
                self.invoke(fake, Path(root) / 'snapshot.mp4')
            self.assertIn(('close-file', REMOTE), fake.events)
            fake.close.assert_awaited_once()

    def test_large_file_uses_multiple_chunks(self):
        data = b'x' * (64 * 1024 + 17)
        with tempfile.TemporaryDirectory(dir=os.path.realpath(tempfile.gettempdir())) as root:
            target = Path(root) / 'snapshot.mp4'
            code, stdout, _, _ = self.invoke(self.fake(data), target, str(len(data)))
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(stdout)['byteLength'], len(data))
            self.assertEqual(target.read_bytes(), data)


if __name__ == '__main__':
    unittest.main()
