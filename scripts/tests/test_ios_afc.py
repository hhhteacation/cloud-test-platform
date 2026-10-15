"""No-device tests: dependency stubs prohibit connecting to a phone."""
import asyncio
import contextlib
import importlib.util
import io
import hashlib
import json
from pathlib import Path
import sys
import types
import unittest
import tempfile
from unittest.mock import AsyncMock, patch


class AfcException(Exception):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


# The tests never import or initialize the installed device library.
modules = {}
for name in ('pymobiledevice3', 'pymobiledevice3.exceptions', 'pymobiledevice3.lockdown',
             'pymobiledevice3.services', 'pymobiledevice3.services.afc', 'pymobiledevice3.services.house_arrest'):
    modules[name] = types.ModuleType(name)
modules['pymobiledevice3.exceptions'].AfcException = AfcException
modules['pymobiledevice3.lockdown'].create_using_usbmux = AsyncMock(side_effect=AssertionError('no device calls allowed'))
modules['pymobiledevice3.services.afc'].AfcError = types.SimpleNamespace(OBJECT_NOT_FOUND=8)
modules['pymobiledevice3.services.house_arrest'].HouseArrestService = types.SimpleNamespace(create=AsyncMock(side_effect=AssertionError('no device calls allowed')))
with patch.dict(sys.modules, modules):
    spec = importlib.util.spec_from_file_location('ios_afc_test_target', Path(__file__).resolve().parents[1] / 'ios-afc.py')
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)


def service():
    return types.SimpleNamespace(listdir=AsyncMock(return_value=[]), stat=AsyncMock(return_value={'st_size': '32'}),
                                 rm_single=AsyncMock(return_value=True), close=AsyncMock())


class HelperTests(unittest.TestCase):
    def call(self, action, fake, paths=('Documents',)):
        with patch.object(helper, 'open_afc', AsyncMock(return_value=fake)), \
             patch.object(sys, 'argv', ['ios-afc.py', action, 'fixture-udid', 'com.example.app', *paths]), \
             contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(helper.main())
        return code, stdout.getvalue(), stderr.getvalue()

    def test_empty_directory_is_success(self):
        fake = service()
        self.assertEqual(self.call('ls', fake)[:2], (0, ''))
        fake.close.assert_awaited_once()

    def test_missing_directory_has_dedicated_exit(self):
        fake = service(); fake.listdir.side_effect = AfcException('missing', 8)
        self.assertEqual(self.call('ls', fake)[0], 3)

    def test_stat_failure_never_publishes_partial_listing(self):
        fake = service(); fake.listdir.return_value = ['a.mp4', 'b.mp4']
        fake.stat.side_effect = [{'st_size': '32'}, AfcException('disappeared', 8)]
        self.assertEqual(self.call('ls', fake)[:2], (4, ''))

    def test_permission_and_transport_are_not_missing(self):
        for action in ('ls', 'exists', 'rm'):
            fake = service()
            fake.listdir.side_effect = AfcException('denied', 10)
            fake.stat.side_effect = RuntimeError('connection lost')
            fake.rm_single.side_effect = AfcException('denied', 10)
            self.assertEqual(self.call(action, fake)[0], 4)

    def test_missing_exists_and_rm_are_confirmed_absence(self):
        for action in ('exists', 'rm'):
            fake = service(); fake.stat.side_effect = AfcException('missing', 8); fake.rm_single.side_effect = AfcException('missing', 8)
            self.assertEqual(self.call(action, fake)[0], 3)

    def test_false_removal_is_failure(self):
        fake = service(); fake.rm_single.return_value = False
        self.assertEqual(self.call('rm', fake)[0], 4)

    def test_cleanup_failure_overrides_success_or_missing(self):
        for missing in (False, True):
            fake = service(); fake.close.side_effect = RuntimeError('close failed')
            if missing: fake.listdir.side_effect = AfcException('missing', 8)
            code, _, stderr = self.call('ls', fake)
            self.assertEqual(code, 4)
            self.assertIn('service cleanup failed', stderr)

    def test_usage_is_validated_before_connect(self):
        fake = service()
        self.assertEqual(self.call('unknown', fake)[0], 2)
        self.assertEqual(self.call('push', fake)[0], 2)
        fake.close.assert_not_awaited()

    def test_invalid_metadata_cannot_enter_listing(self):
        for name, size in [('bad\tname', '32'), ('../escape', '32'), ('a.mp4', '?'), ('a.mp4', '-1')]:
            fake = service(); fake.listdir.return_value = [name]; fake.stat.return_value = {'st_size': size}
            self.assertEqual(self.call('ls', fake)[:2], (4, ''))

    def test_open_failure_is_not_missing(self):
        with patch.object(helper, 'open_afc', AsyncMock(side_effect=RuntimeError('pairing unavailable'))), \
             patch.object(sys, 'argv', ['ios-afc.py', 'ls', 'fixture-udid', 'com.example.app', 'Documents']), \
             contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(asyncio.run(helper.main()), 4)



ROOT = 'Documents/compat-platform/attempts/attempt-1'


class ControlledService:
    """Bounded in-memory AFC only; never imports the installed device library."""
    def __init__(self, prepared=True):
        self.nodes = {'Documents': {'st_ifmt': 'S_IFDIR', 'st_size': 0}}
        self.contents = {}
        self.events = []
        self.close = AsyncMock()
        if prepared:
            for path in ('Documents/compat-platform', 'Documents/compat-platform/attempts', ROOT,
                         ROOT + '/inputs', ROOT + '/outputs', ROOT + '/results'):
                self.nodes[path] = {'st_ifmt': 'S_IFDIR', 'st_size': 0}

    async def listdir(self, path):
        self.events.append(('ls', path))
        if path not in self.nodes:
            raise AfcException('missing parent', 8)
        return sorted(name[len(path) + 1:] for name in self.nodes if name.startswith(path + '/') and '/' not in name[len(path) + 1:])

    async def stat(self, path):
        self.events.append(('stat', path))
        if path not in self.nodes:
            raise AfcException('missing', 8)
        return dict(self.nodes[path])

    async def makedirs(self, path):
        self.events.append(('mkdir', path))
        if path in self.nodes:
            raise RuntimeError('already exists')
        self.nodes[path] = {'st_ifmt': 'S_IFDIR', 'st_size': 0}

    async def set_file_contents(self, path, data):
        self.events.append(('write', path))
        self.contents[path] = data
        self.nodes[path] = {'st_ifmt': 'S_IFREG', 'st_size': len(data), 'st_nlink': 1}

    async def fopen(self, path, mode):
        self.events.append(('open', path))
        return path

    async def fread(self, handle, size):
        self.events.append(('read', size))
        return self.contents[handle][:size]

    async def fclose(self, handle):
        self.events.append(('close-file', handle))

    async def rm_single(self, path, force=False):
        self.events.append(('rm', path))
        if any(name.startswith(path + '/') for name in self.nodes):
            raise RuntimeError('non-empty directory')
        del self.nodes[path]
        self.contents.pop(path, None)
        return True

    def file(self, path, data=b'bytes'):
        self.contents[path] = data
        self.nodes[path] = {'st_ifmt': 'S_IFREG', 'st_size': len(data), 'st_nlink': 1}


class ControlledHelperTests(unittest.TestCase):
    call = HelperTests.call

    def test_preparation_creates_only_new_attempt_tree(self):
        fake = ControlledService(prepared=False)
        self.assertEqual(self.call('prepare-attempt', fake, (ROOT,))[0], 0)
        self.assertEqual([path for kind, path in fake.events if kind == 'mkdir'],
                         ['Documents/compat-platform', 'Documents/compat-platform/attempts', ROOT,
                          ROOT + '/inputs', ROOT + '/outputs', ROOT + '/results'])

    def test_preparation_never_reuses_existing_attempt(self):
        fake = ControlledService()
        self.assertEqual(self.call('prepare-attempt', fake, (ROOT,))[0], 4)
        self.assertFalse(any(kind == 'mkdir' for kind, _ in fake.events))

    def test_symlink_parent_cannot_be_prepared(self):
        fake = ControlledService()
        fake.nodes['Documents/compat-platform'] = {'st_ifmt': 'S_IFLNK', 'LinkTarget': 'elsewhere'}
        self.assertEqual(self.call('prepare-attempt', fake, (ROOT,))[0], 4)
        self.assertFalse(any(kind == 'mkdir' for kind, _ in fake.events))

    def test_out_of_scope_paths_are_rejected(self):
        for path in ('Documents', ROOT + '/../attempt-2', ROOT + '/inputs/../../file', ROOT + '/inputs/a.mp4\x00'):
            fake = ControlledService()
            self.assertEqual(self.call('cleanup-attempt', fake, (path,))[0], 4)
            self.assertEqual(fake.events, [])

    def test_missing_bounded_target_is_confirmed_by_parent_listing(self):
        fake = ControlledService()
        self.assertEqual(self.call('pull-bounded', fake, (ROOT + '/results/video-1.json', '/unused/local', '4096'))[0], 3)
        self.assertNotIn(('open', ROOT + '/results/video-1.json'), fake.events)

    def test_stat_read_error_is_not_confirmed_missing(self):
        fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
        original = fake.stat
        async def stat(name):
            if name == path:
                raise AfcException('read error', 5)
            return await original(name)
        fake.stat = stat
        self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '4096'))[0], 4)

    def test_bounded_pull_reads_only_sampled_size_and_writes_exact_bytes(self):
        fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
        with tempfile.TemporaryDirectory() as tmp:
            local = str(Path(tmp) / 'out')
            self.assertEqual(self.call('pull-bounded', fake, (path, local, '4096'))[:2], (0, '5\n'))
            self.assertEqual(Path(local).read_bytes(), b'bytes')
        self.assertIn(('read', 5), fake.events)
        self.assertIn(('close-file', path), fake.events)

    def test_inputs_and_manifest_allow_bounded_readback(self):
        for suffix in ('inputs/video-1.mp4', 'test-manifest.json'):
            fake = ControlledService(); path = ROOT + '/' + suffix; fake.file(path, b'input')
            with tempfile.TemporaryDirectory() as tmp:
                local = str(Path(tmp) / 'readback')
                self.assertEqual(self.call('pull-bounded', fake, (path, local, '5'))[:2], (0, '5\n'))
                self.assertEqual(Path(local).read_bytes(), b'input')
            self.assertIn(('read', 5), fake.events)

    def test_readback_does_not_expand_to_arbitrary_documents_or_names(self):
        for path in ('Documents/old.mp4', ROOT + '/inputs/../../outside.mp4',
                     ROOT + '/inputs/video-1.mov', ROOT + '/test-manifest.json.complete',
                     ROOT + '/inputs/video-1.mp4\x00'):
            fake = ControlledService()
            self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '4096'))[0], 4)
            self.assertEqual(fake.events, [])

    def test_readback_input_or_manifest_still_rejects_oversize_and_links(self):
        for suffix in ('inputs/video-1.mp4', 'test-manifest.json'):
            for change in ({'st_size': 6}, {'st_ifmt': 'S_IFLNK'}, {'st_nlink': 2}):
                fake = ControlledService(); path = ROOT + '/' + suffix; fake.file(path, b'input')
                fake.nodes[path].update(change)
                self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '5'))[0], 4)
                self.assertFalse(any(kind == 'open' for kind, _ in fake.events))

    def test_oversize_is_rejected_before_open_or_memory_read(self):
        fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
        fake.nodes[path]['st_size'] = 4097
        self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '4096'))[0], 4)
        self.assertFalse(any(kind in ('open', 'read') for kind, _ in fake.events))

    def test_symlinks_and_hardlinks_are_rejected_before_open(self):
        for change in ({'st_ifmt': 'S_IFLNK'}, {'LinkTarget': 'outside'}, {'st_nlink': 2}):
            fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
            fake.nodes[path].update(change)
            self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '4096'))[0], 4)
            self.assertFalse(any(kind == 'open' for kind, _ in fake.events))

    def test_parent_link_is_rejected_before_target_read(self):
        fake = ControlledService(); fake.nodes[ROOT + '/results']['st_ifmt'] = 'S_IFLNK'
        self.assertEqual(self.call('pull-bounded', fake, (ROOT + '/results/video-1.json', '/unused/local', '4096'))[0], 4)
        self.assertFalse(any(kind == 'open' for kind, _ in fake.events))

    def test_changed_metadata_and_short_reads_are_rejected(self):
        for changed in (False, True):
            fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
            async def read(handle, size):
                if changed:
                    fake.nodes[path]['st_size'] = 6
                    return b'bytes'
                return b'short'[:2]
            fake.fread = read
            with tempfile.TemporaryDirectory() as tmp:
                local = str(Path(tmp) / 'out')
                self.assertEqual(self.call('pull-bounded', fake, (path, local, '4096'))[0], 4)
                self.assertFalse(Path(local).exists())
            self.assertIn(('close-file', path), fake.events)

    def test_failed_read_still_closes_handle_and_never_publishes_file(self):
        fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
        fake.fread = AsyncMock(side_effect=RuntimeError('connection lost'))
        self.assertEqual(self.call('pull-bounded', fake, (path, '/unused/local', '4096'))[0], 4)
        self.assertIn(('close-file', path), fake.events)

    def test_local_output_is_never_overwritten(self):
        fake = ControlledService(); path = ROOT + '/results/video-1.json'; fake.file(path)
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / 'out'; local.write_bytes(b'existing')
            self.assertEqual(self.call('pull-bounded', fake, (path, str(local), '4096'))[0], 4)
            self.assertEqual(local.read_bytes(), b'existing')

    def test_exclusive_push_rejects_existing_target(self):
        fake = ControlledService(); path = ROOT + '/inputs/video-1.mp4'; fake.file(path)
        self.assertEqual(self.call('push-exclusive', fake, ('/unused/local', path, '4096'))[0], 4)
        self.assertFalse(any(kind == 'write' for kind, _ in fake.events))

    def test_exclusive_push_checks_host_size_before_remote_mutation(self):
        fake = ControlledService(); path = ROOT + '/inputs/video-1.mp4'
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / 'input'; local.write_bytes(b'123456')
            self.assertEqual(self.call('push-exclusive', fake, (str(local), path, '5'))[0], 4)
            self.assertNotIn(path, fake.nodes)
            self.assertEqual(self.call('push-exclusive', fake, (str(local), path, '6'))[0], 0)
            self.assertEqual(fake.contents[path], b'123456')

    def test_cleanup_deletes_only_current_attempt_and_leaves_sibling(self):
        fake = ControlledService(); fake.file(ROOT + '/inputs/video-1.mp4')
        fake.file(ROOT + '/outputs/video-1.mp4'); fake.file(ROOT + '/results/video-1.json')
        fake.file(ROOT + '/results/video-1.json.complete'); fake.file(ROOT + '/test-manifest.json')
        sibling = 'Documents/compat-platform/attempts/attempt-2'
        fake.nodes[sibling] = {'st_ifmt': 'S_IFDIR', 'st_size': 0}; fake.file(sibling + '/test-manifest.json')
        self.assertEqual(self.call('cleanup-attempt', fake, (ROOT,))[0], 0)
        self.assertNotIn(ROOT, fake.nodes)
        self.assertIn(sibling + '/test-manifest.json', fake.nodes)
        self.assertTrue(all(path == ROOT or path.startswith(ROOT + '/') for kind, path in fake.events if kind == 'rm'))

    def test_cleanup_preflights_unexpected_members_and_links_before_deleting(self):
        for member, info in [('unknown.json', {'st_ifmt': 'S_IFREG', 'st_size': 0, 'st_nlink': 1}),
                             ('outputs', {'st_ifmt': 'S_IFLNK'}),
                             ('results/video-1.json', {'st_ifmt': 'S_IFREG', 'st_size': 1, 'st_nlink': 2})]:
            fake = ControlledService(); fake.file(ROOT + '/inputs/video-1.mp4')
            fake.nodes[ROOT + '/' + member] = info
            self.assertEqual(self.call('cleanup-attempt', fake, (ROOT,))[0], 4)
            self.assertFalse(any(kind == 'rm' for kind, _ in fake.events))

    def test_cleanup_missing_attempt_uses_dedicated_absence(self):
        fake = ControlledService()
        del fake.nodes[ROOT]
        self.assertEqual(self.call('cleanup-attempt', fake, (ROOT,))[0], 3)

    def test_controlled_paths_and_limits_are_validated_before_connect(self):
        for action, paths in [('cleanup-attempt', ('Documents',)),
                              ('pull-bounded', (ROOT + '/results/video-1.json', '/unused/local', '0')),
                              ('push-exclusive', ('/unused/local', ROOT + '/outputs/video-1.mp4', '4096')),
                              ('pull-bounded', (ROOT + '/inputs/video-1.mov', '/unused/local', '4096'))]:
            fake = ControlledService()
            with patch.object(helper, 'open_afc', AsyncMock(return_value=fake)) as connect, \
                 patch.object(sys, 'argv', ['ios-afc.py', action, 'fixture-udid', 'com.example.app', *paths]), \
                 contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(asyncio.run(helper.main()), 4)
                connect.assert_not_awaited()

    def test_push_refuses_symlink_or_non_regular_host_input(self):
        fake = ControlledService(); remote = ROOT + '/inputs/video-1.mp4'
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / 'source'; source.write_bytes(b'bytes')
            link = Path(tmp) / 'link'; link.symlink_to(source)
            self.assertEqual(self.call('push-exclusive', fake, (str(link), remote, '4096'))[0], 4)
            self.assertEqual(self.call('push-exclusive', fake, (tmp, remote, '4096'))[0], 4)
            self.assertFalse(any(kind == 'write' for kind, _ in fake.events))

    def test_bounded_action_service_close_failure_overrides_missing(self):
        fake = ControlledService(); fake.close.side_effect = RuntimeError('close failed')
        self.assertEqual(self.call('pull-bounded', fake, (ROOT + '/results/video-1.json', '/unused/local', '4096'))[0], 4)


UPLOAD_ID = 'fa134d01-861d-4a12-89bb-839da41b3e31'
PENDING = 'Documents/compat-upload-' + UPLOAD_ID + '.pending'
VIDEO = 'Documents/compat-upload-' + UPLOAD_ID + '.mp4'
DIGEST = hashlib.sha256(b'bytes').hexdigest()


class DemoService(ControlledService):
    async def rename(self, source, target):
        self.events.append(('rename', target))
        if target in self.nodes:
            raise RuntimeError('refusing existing target')
        self.nodes[target] = self.nodes.pop(source)
        self.contents[target] = self.contents.pop(source)


class DemoDocumentsHelperTests(unittest.TestCase):
    call = HelperTests.call

    def upload(self, fake, data=b'bytes', digest=DIGEST, size='5'):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / 'source.mp4'; source.write_bytes(data)
            return self.call('upload-demo-video', fake, (str(source), UPLOAD_ID, digest, size))

    def test_probe_requests_documents_only_and_grants_no_write_permission(self):
        fake = DemoService()
        with patch.object(helper, 'open_afc', AsyncMock(return_value=fake)) as connect, \
             patch.object(sys, 'argv', ['ios-afc.py', 'probe-demo-documents', 'fixture-udid', 'com.example.app']), \
             contextlib.redirect_stdout(io.StringIO()) as stdout:
            self.assertEqual(asyncio.run(helper.main()), 0)
        connect.assert_awaited_once_with('fixture-udid', 'com.example.app', documents_only=True)
        self.assertEqual(json.loads(stdout.getvalue()), {
            'target': {'udid': 'fixture-udid', 'bundleId': 'com.example.app'},
            'directory': 'Documents', 'entryCount': 1,
            'readAccessConfirmed': True, 'writeAccessConfirmed': False})
        self.assertFalse(any(kind in ('write', 'rename', 'rm') for kind, _ in fake.events))

    def test_upload_publishes_only_after_readback_and_returns_exact_receipt(self):
        fake = DemoService(); fake.file('Documents/existing.mp4', b'old')
        code, stdout, _ = self.upload(fake)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {'target': {'udid': 'fixture-udid', 'bundleId': 'com.example.app'},
                                            'remotePath': VIDEO, 'byteLength': 5, 'sha256': DIGEST})
        self.assertEqual(fake.contents[VIDEO], b'bytes')
        self.assertEqual(fake.contents['Documents/existing.mp4'], b'old')
        self.assertNotIn(PENDING, fake.nodes)
        self.assertLess(fake.events.index(('open', PENDING)), fake.events.index(('rename', VIDEO)))
        self.assertGreater(fake.events.index(('open', VIDEO)), fake.events.index(('rename', VIDEO)))
        self.assertFalse(any(kind == 'rm' for kind, _ in fake.events))
        fake.close.assert_awaited_once()

    def test_read_only_probe_rejects_missing_link_or_incomplete_listing(self):
        for defect in ('missing', 'link', 'listing', 'duplicate'):
            fake = DemoService()
            if defect == 'missing': del fake.nodes['Documents']
            elif defect == 'link': fake.nodes['Documents']['st_ifmt'] = 'S_IFLNK'
            elif defect == 'listing': fake.listdir = AsyncMock(side_effect=RuntimeError('lost connection'))
            else: fake.listdir = AsyncMock(return_value=['same', 'same'])
            self.assertEqual(self.call('probe-demo-documents', fake, ())[:2], (4, ''))

    def test_invalid_upload_arguments_do_not_connect(self):
        for args in [('/private/source', '../escape', DIGEST, '5'),
                     ('/private/source', UPLOAD_ID, 'bad', '5'),
                     ('relative/source', UPLOAD_ID, DIGEST, '5'),
                     ('/private/source', UPLOAD_ID, DIGEST, '0'),
                     ('/private/source', UPLOAD_ID, DIGEST, '268435457')]:
            with patch.object(helper, 'open_afc', AsyncMock(side_effect=AssertionError('must not connect'))) as connect:
                code, _, _ = self.call_without_override(args)
                self.assertEqual(code, 4)
                connect.assert_not_awaited()

    def call_without_override(self, args):
        with patch.object(sys, 'argv', ['ios-afc.py', 'upload-demo-video', 'fixture-udid', 'com.example.app', *args]), \
             contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(helper.main())
        return code, stdout.getvalue(), stderr.getvalue()

    def test_wrong_digest_empty_or_wrong_size_inputs_never_write(self):
        for data, digest, size in [(b'bytes', '0' * 64, '5'), (b'', DIGEST, '5'),
                                   (b'bytes', DIGEST, '4'), (b'bytes', DIGEST, '6')]:
            fake = DemoService()
            self.assertEqual(self.upload(fake, data, digest, size)[:2], (4, ''))
            self.assertFalse(any(kind in ('write', 'rename') for kind, _ in fake.events))

    def test_host_links_and_non_regular_sources_never_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / 'source'; source.write_bytes(b'bytes')
            link = Path(tmp) / 'link'; link.symlink_to(source)
            hard = Path(tmp) / 'hard'
            helper.os.link(source, hard)
            for local in (str(link), str(source), str(hard), tmp):
                fake = DemoService()
                self.assertEqual(self.call('upload-demo-video', fake, (local, UPLOAD_ID, DIGEST, '5'))[:2], (4, ''))
                self.assertFalse(any(kind == 'write' for kind, _ in fake.events))

    def test_existing_pending_or_video_is_never_overwritten_or_removed(self):
        for path in (PENDING, VIDEO):
            fake = DemoService(); fake.file(path, b'old')
            self.assertEqual(self.upload(fake)[:2], (4, ''))
            self.assertEqual(fake.contents[path], b'old')
            self.assertFalse(any(kind in ('write', 'rename', 'rm') for kind, _ in fake.events))

    def test_document_link_is_not_a_safe_upload_directory(self):
        fake = DemoService(); fake.nodes['Documents']['LinkTarget'] = 'elsewhere'
        self.assertEqual(self.upload(fake)[:2], (4, ''))
        self.assertFalse(any(kind == 'write' for kind, _ in fake.events))

    def test_corrupt_or_short_readback_retains_pending_and_does_not_publish(self):
        for data in (b'wrong', b''):
            fake = DemoService(); fake.fread = AsyncMock(return_value=data)
            self.assertEqual(self.upload(fake)[:2], (4, ''))
            self.assertIn(PENDING, fake.nodes)
            self.assertNotIn(VIDEO, fake.nodes)
            self.assertFalse(any(kind in ('rename', 'rm') for kind, _ in fake.events))

    def test_changed_metadata_after_readback_does_not_publish(self):
        fake = DemoService(); original = fake.fread
        async def read(handle, size):
            data = await original(handle, size)
            fake.nodes[handle]['st_mtime'] = 'changed'
            return data
        fake.fread = read
        self.assertEqual(self.upload(fake)[:2], (4, ''))
        self.assertNotIn(VIDEO, fake.nodes)
        self.assertIn(PENDING, fake.nodes)

    def test_new_target_before_publish_blocks_rename_and_retains_evidence(self):
        fake = DemoService(); original = fake.fread
        async def read(handle, size):
            data = await original(handle, size)
            fake.file(VIDEO, b'other-writer')
            return data
        fake.fread = read
        self.assertEqual(self.upload(fake)[:2], (4, ''))
        self.assertEqual(fake.contents[VIDEO], b'other-writer')
        self.assertIn(PENDING, fake.nodes)
        self.assertFalse(any(kind in ('rename', 'rm') for kind, _ in fake.events))

    def test_rename_failure_keeps_pending_for_recovery(self):
        fake = DemoService(); fake.rename = AsyncMock(side_effect=RuntimeError('rename failed'))
        self.assertEqual(self.upload(fake)[:2], (4, ''))
        self.assertIn(PENDING, fake.nodes)
        self.assertNotIn(VIDEO, fake.nodes)
        self.assertFalse(any(kind == 'rm' for kind, _ in fake.events))

    def test_final_readback_failure_cannot_claim_a_completed_transfer(self):
        fake = DemoService(); original = fake.fread
        async def read(handle, size):
            return b'wrong' if handle == VIDEO else await original(handle, size)
        fake.fread = read
        self.assertEqual(self.upload(fake)[:2], (4, ''))
        self.assertIn(VIDEO, fake.nodes)  # Ambiguous outcome must not auto-retry/delete.
        self.assertFalse(any(kind == 'rm' for kind, _ in fake.events))

    def test_service_close_failure_overrides_verified_receipt(self):
        fake = DemoService(); fake.close.side_effect = RuntimeError('close failed')
        self.assertEqual(self.upload(fake)[0], 4)
        self.assertIn(VIDEO, fake.nodes)

    def test_documents_access_failure_never_falls_back_to_container(self):
        with patch.object(helper, 'open_afc', AsyncMock(side_effect=RuntimeError('permission denied'))) as connect:
            code, _, stderr = self.call_without_probe_override()
        self.assertEqual(code, 4)
        self.assertIn('permission denied', stderr)
        connect.assert_awaited_once_with('fixture-udid', 'com.example.app', documents_only=True)

    def call_without_probe_override(self):
        with patch.object(sys, 'argv', ['ios-afc.py', 'probe-demo-documents', 'fixture-udid', 'com.example.app']), \
             contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(helper.main())
        return code, stdout.getvalue(), stderr.getvalue()


class AfcConnectionLifecycleTests(unittest.TestCase):
    def invoke(self, fake, lockdown, creation_error=None):
        create = AsyncMock(return_value=fake, side_effect=creation_error)
        with patch.object(helper, 'create_using_usbmux', AsyncMock(return_value=lockdown)), \
             patch.object(helper.HouseArrestService, 'create', create), \
             patch.object(sys, 'argv', ['ios-afc.py', 'ls', 'fixture-udid', 'com.example.app', 'Documents']), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = asyncio.run(helper.main())
        return code, stderr.getvalue()

    def test_success_closes_afc_then_owned_lockdown_before_loop_exit(self):
        events = []
        fake = service(); lockdown = types.SimpleNamespace(close=AsyncMock())
        async def close_afc(): events.append('afc')
        async def close_lockdown(): events.append('lockdown')
        fake.close.side_effect = close_afc; lockdown.close.side_effect = close_lockdown
        self.assertEqual(self.invoke(fake, lockdown)[0], 0)
        self.assertEqual(events, ['afc', 'lockdown'])

    def test_afc_close_error_still_closes_lockdown_and_fails(self):
        fake = service(); fake.close.side_effect = RuntimeError('afc close failed')
        lockdown = types.SimpleNamespace(close=AsyncMock())
        self.assertEqual(self.invoke(fake, lockdown)[0], 4)
        lockdown.close.assert_awaited_once()

    def test_lockdown_close_error_overrides_success(self):
        fake = service(); lockdown = types.SimpleNamespace(close=AsyncMock(side_effect=RuntimeError('lockdown close failed')))
        code, stderr = self.invoke(fake, lockdown)
        self.assertEqual(code, 4)
        self.assertIn('cleanup failed', stderr)
        fake.close.assert_awaited_once(); lockdown.close.assert_awaited_once()

    def test_service_creation_error_closes_owned_lockdown(self):
        fake = service(); lockdown = types.SimpleNamespace(close=AsyncMock())
        self.assertEqual(self.invoke(fake, lockdown, RuntimeError('vend denied'))[0], 4)
        lockdown.close.assert_awaited_once()
        fake.close.assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
