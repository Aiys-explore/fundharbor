"""Exercise the real draft endpoint in a temporary workspace, without desktop Office."""
import hashlib
import sqlite3
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Event
from unittest.mock import patch
from urllib.request import ProxyHandler, build_opener

import test_http
import test_word_roles


class TestOutlookControls(unittest.TestCase):
    def enterContext(self, cm):
        # Keep the fixture's actual server for the demo flag and the isolated corruption test.
        if isinstance(cm, ThreadingHTTPServer):
            self.http = cm
        return super().enterContext(cm)

    def setUp(self):
        child = self.enterContext(patch.object(subprocess, 'Popen', side_effect=AssertionError('No workers')))
        self.addCleanup(child.assert_not_called)
        local = build_opener(ProxyHandler({}))
        self.enterContext(patch.object(test_http, 'urlopen', local.open))

        # Borrow the setup and cleanup stack without collecting the desktop Word tests.
        # It already guards office.execute and replaces both Office entry points.
        test_word_roles.TestWordRoles.setUp(self)
        import office

        self.convert.side_effect = AssertionError('Word disabled')
        self.addCleanup(self.convert.assert_not_called)
        self.outlook = self.enterContext(patch.object(office, 'outlook', side_effect=AssertionError('Unexpected draft')))
        self.request = dict(self.cmd, recipient=test_word_roles.ADDRESS, confirmed=True)

    def submit(self):
        result = self.prep.post('convert', **self.cmd, engine='local')
        self.assertEqual(result['status'], 'pending')
        self.pdf = self.rev.post('artifact', **self.cmd, format='pdf')
        self.sha = hashlib.sha256(self.pdf).hexdigest()
        self.assertEqual(result['hash'], self.sha)
        self.request['hash'] = self.sha

    def approve(self):
        self.submit()
        signed = self.rev.post('sign', **self.cmd, hash=self.sha, accept=True)
        self.assertEqual(signed['status'], 'approved')
        self.meta = self.ir.post('state', fund=self.fixture.f)['packets'][0]['meta']
        self.assertEqual(self.meta['address'], test_word_roles.ADDRESS)

    def assert_attempts(self, *results):
        """Check the persisted status and audit pairs, including an in-flight intent."""
        self.assertEqual(self.outlook.call_count, len(results))
        state = self.rev.post('state', fund=self.fixture.f)
        row, = [p for p in state['packets'] if p['id'] == self.cmd['id']]
        self.assertEqual(row['draft'], results[-1] if results else '')
        events = [(e['action'], e['note']) for e in reversed(state['history'])
                  if e['action'] in ('请求创建草稿', '草稿保存回读')]
        expected = []
        for result in results:
            expected.append(('请求创建草稿', self.sha))
            if result != 'creating':
                expected.append(('草稿保存回读', result))
        self.assertEqual(events, expected)
        for call in self.outlook.call_args_list:
            meta, pdf, slug = call.args
            self.assertEqual(meta, self.meta)
            self.assertTrue(pdf == self.pdf, 'Draft must use the exact approved PDF')
            self.assertEqual(slug, 'FH-' + self.cmd['id'][:10] + '-R1')

    def test_prepared_pending_and_returned_cannot_create(self):
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()
        self.submit()
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()
        self.rev.post('sign', **self.cmd, hash=self.sha, accept=False, note='重新核对')
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()

    def test_superseded_approval_cannot_create(self):
        self.approve()
        self.prep.post('assemble', **self.inputs, previous=self.cmd['id'])
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()

    def test_only_current_fund_ir_can_create(self):
        self.approve()
        reader = self.fixture.make('只读', 'read')
        for role, client in [('prepare', self.prep), ('review', self.rev),
                             ('read', reader), ('admin', self.fixture.admin)]:
            with self.subTest(role=role):
                client.post('outlook', 403, **self.request)
                self.assert_attempts()
        self.ir.post('outlook', 403, **dict(self.request, fund=self.fixture.other))
        self.fixture.admin.post('grant', uid=self.ir.uid, fund=self.fixture.f, role='none')
        self.ir.post('outlook', 401, **self.request)
        self.assert_attempts()

    def test_exact_recipient_and_explicit_boolean_confirmation_required(self):
        self.approve()
        for field, value in [('recipient', 'other@example.invalid'), ('recipient', None),
                             ('confirmed', None), ('confirmed', False), ('confirmed', 1),
                             ('confirmed', 'true')]:
            with self.subTest(field=field, value=value):
                params = self.request.copy()
                if value is None:
                    del params[field]
                else:
                    params[field] = value
                self.ir.post('outlook', 422, **params)
                self.assert_attempts()

    def test_wrong_or_missing_attachment_digest_blocks_creation(self):
        self.approve()
        wrong = hashlib.sha256(self.pdf + b'changed').hexdigest()
        self.ir.post('outlook', 409, **dict(self.request, hash=wrong))
        self.request.pop('hash')
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()

    def test_changed_attachment_with_original_digest_blocks_creation(self):
        self.approve()
        # Change bytes only in this fixture's temporary SQLite file, keeping both hashes valid-looking.
        self.assertEqual(self.http.db.parent.resolve(), Path(tempfile.gettempdir()).resolve())
        with closing(sqlite3.connect(self.http.db)) as db, db:
            changed = db.execute('update packets set pdf=? where id=? and pdfhash=?',
                                 (self.pdf + b'changed', self.cmd['id'], self.sha))
            self.assertEqual(changed.rowcount, 1)
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts()

    def test_demo_workspace_rejects_even_client_override(self):
        self.http.demo = True
        self.approve()
        self.ir.post('outlook', 403, **self.request)
        self.ir.post('outlook', 403, **self.request, _demo=False)
        self.assert_attempts()

    def test_saved_blocks_replay_by_same_and_other_ir(self):
        self.approve()
        self.outlook.side_effect = ['saved']
        self.assertEqual(self.ir.post('outlook', **self.request), {'draft': 'saved'})
        self.assert_attempts('saved')
        self.ir.post('outlook', 409, **self.request)
        self.fixture.make('另一分发岗', 'ir').post('outlook', 409, **self.request)
        self.assert_attempts('saved')

    def test_unknown_blocks_retry_and_replacement(self):
        self.approve()
        self.outlook.side_effect = ['unknown']
        self.assertEqual(self.ir.post('outlook', **self.request), {'draft': 'unknown'})
        self.ir.post('outlook', 409, **self.request)
        self.prep.post('assemble', 409, **self.inputs, previous=self.cmd['id'])
        self.assert_attempts('unknown')

    def test_failed_allows_revalidated_retry_then_blocks_replay(self):
        self.approve()
        self.outlook.side_effect = ['failed', 'saved']
        self.assertEqual(self.ir.post('outlook', **self.request), {'draft': 'failed'})
        self.assert_attempts('failed')
        self.ir.post('outlook', 422, **dict(self.request, confirmed=False))
        self.assert_attempts('failed')
        self.assertEqual(self.ir.post('outlook', **self.request), {'draft': 'saved'})
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts('failed', 'saved')

    def test_unclassified_io_error_is_audited_and_not_retried(self):
        self.approve()
        self.outlook.side_effect=OSError('unexpected storage error')
        self.assertEqual(self.ir.post('outlook', **self.request), {'draft':'unknown'})
        self.ir.post('outlook', 409, **self.request)
        self.assert_attempts('unknown')

    def test_concurrent_request_sees_committed_intent_and_cannot_duplicate(self):
        self.approve()
        second = self.fixture.make('另一分发岗', 'ir')
        entered, release = Event(), Event()

        def hold_save(meta, pdf, slug):
            entered.set()
            if not release.wait(10):
                raise AssertionError('Draft was not released')
            return 'saved'

        self.outlook.side_effect = hold_save
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(self.ir.post, 'outlook', **self.request)
            try:
                self.assertTrue(entered.wait(5), 'First request did not reach the mock')
                self.assert_attempts('creating')
                second.post('outlook', 409, **self.request)
                self.assert_attempts('creating')
            finally:
                release.set()
            self.assertEqual(first.result(timeout=5), {'draft': 'saved'})
        self.assert_attempts('saved')
