"""No-phone tests for independent raw Demo input/baseline verification."""
import asyncio
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch
from test_ios_demo_output import OutputTests, output, UPLOAD_ID

spec = importlib.util.spec_from_file_location('demo_baseline', Path(__file__).resolve().parents[1] / 'ios-demo-baseline.py')
baseline = importlib.util.module_from_spec(spec)
spec.loader.exec_module(baseline)
REMOTE = 'Documents/compat-upload-' + UPLOAD_ID + '.mp4'
DATA = b'input' * 20000


class BaselineTests(unittest.TestCase):
    def fake(self):
        service = OutputTests().fake()
        service.nodes.pop('Documents/output')
        service.nodes.pop('Documents/output/output_compat-upload-' + UPLOAD_ID + '.mp4')
        service.file(REMOTE, DATA)
        return service

    def invoke(self, service, size=None, digest=None, args=None):
        connect = AsyncMock(return_value=service)
        util = baseline.helper()
        with patch.object(baseline, 'helper', return_value=util), \
                patch.object(util, 'load_afc', return_value=type('Afc', (), {'open_afc': connect})), \
                contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(baseline.main(args or ['fixture-udid', 'com.example.app', UPLOAD_ID,
                size or str(len(DATA)), digest or hashlib.sha256(DATA).hexdigest()]))
        return code, stdout.getvalue(), stderr.getvalue(), connect

    def test_full_independent_readback_no_writes_and_cleanup(self):
        service = self.fake()
        code, text, _, connect = self.invoke(service)
        self.assertEqual(code, 0)
        result = json.loads(text)
        self.assertEqual(result['status'], 'baseline_verified')
        self.assertEqual(result['sha256'], hashlib.sha256(DATA).hexdigest())
        self.assertFalse(result['sdkSuccessProven'])
        self.assertTrue(result['expectedOutputAbsent'])
        connect.assert_awaited_once_with('fixture-udid', 'com.example.app', documents_only=True)
        self.assertFalse(any(e[0] in ('write', 'mkdir', 'rm', 'rename') for e in service.events))
        service.close.assert_awaited_once()
        self.assertEqual(len([e for e in service.events if e[0] == 'read']), 3)

    def test_reject_extra_case_insensitive_mp4(self):
        service = self.fake(); service.file('Documents/extra.MP4')
        self.assertEqual(self.invoke(service)[0], 4)

    def test_reject_missing_input(self):
        service = self.fake(); service.nodes.pop(REMOTE)
        self.assertEqual(self.invoke(service)[0], 4)

    def test_reject_existing_output(self):
        service = self.fake(); service.nodes['Documents/output'] = {'st_ifmt': 'S_IFDIR'}
        service.file('Documents/output/output_compat-upload-' + UPLOAD_ID + '.mp4')
        self.assertEqual(self.invoke(service)[0], 4)

    def test_reject_digest_and_size_mismatch(self):
        self.assertEqual(self.invoke(self.fake(), digest='a' * 64)[0], 4)
        self.assertEqual(self.invoke(self.fake(), size='1')[0], 4)

    def test_reject_unsafe_input_or_output_parent(self):
        for target in ('input', 'parent'):
            service = self.fake()
            if target == 'input': service.nodes[REMOTE]['st_nlink'] = 2
            else: service.nodes['Documents/output'] = {'st_ifmt': 'S_IFLNK', 'LinkTarget': '/other'}
            self.assertEqual(self.invoke(service)[0], 4)

    def test_listing_error_not_absence(self):
        service = self.fake(); service.listdir = AsyncMock(side_effect=PermissionError('denied'))
        code, text, _, _ = self.invoke(service)
        self.assertEqual(code, 4); self.assertEqual(text, '')

    def test_reject_incomplete_read(self):
        service = self.fake(); service.fread = AsyncMock(return_value=b'')
        self.assertEqual(self.invoke(service)[0], 4)
        self.assertIn(('close-file', REMOTE), service.events)

    def test_reject_changed_metadata(self):
        service = self.fake(); old = service.stat; reads = 0
        async def changed(name):
            nonlocal reads
            info = await old(name)
            if name == REMOTE:
                reads += 1
                if reads > 1: info['st_mtime'] = 9
            return info
        service.stat = changed
        self.assertEqual(self.invoke(service)[0], 4)

    def test_reject_added_output_during_readback(self):
        service = self.fake(); old = service.fclose
        async def added(handle):
            await old(handle)
            service.nodes['Documents/output'] = {'st_ifmt': 'S_IFDIR'}
            service.file('Documents/output/output_compat-upload-' + UPLOAD_ID + '.mp4')
        service.fclose = added
        self.assertEqual(self.invoke(service)[0], 4)

    def test_close_failure_suppresses_receipt(self):
        service = self.fake(); service.close.side_effect = RuntimeError('close failed')
        code, text, _, _ = self.invoke(service)
        self.assertEqual(code, 4); self.assertEqual(text, '')

    def test_invalid_arguments_before_connect(self):
        for args in (['x'], ['u', 'com.app', '../bad', '1', 'a'*64],
                     ['u', 'com.app', UPLOAD_ID, '268435457', 'a'*64]):
            code, _, _, connect = self.invoke(self.fake(), args=args)
            self.assertEqual(code, 4); connect.assert_not_awaited()
