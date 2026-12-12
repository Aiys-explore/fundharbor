"""HTTP regression for desktop Word packets, with no desktop applications."""
import hashlib
import secrets
import sys
import tempfile
import unittest
from contextlib import closing
from email import policy
from email.parser import BytesParser
from pathlib import Path
from threading import Thread
from unittest.mock import patch

import test_http


ADDRESS = 'word-roles@example.invalid'
SOURCES = ('word', 'template', 'workbook')


def sample_pdf(total='2,042,500.00'):
    """Independent one-page response for make_pending_pack's second interest."""
    import pymupdf

    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((72, 72), f'成长二期\n样例乙\nLP1\nCC-08\n{total}\n2026-10-15',
                         fontname='china-s')
        return doc.tobytes()


class TestWordRoles(unittest.TestCase):
    def setUp(self):
        # Keep the real handler in this process so the HTTP requests see the
        # same patched office module. Never start TestLocal's child process.
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix='fh-word-'))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        app = test_http.ROOT / 'app'
        self.enterContext(patch.object(sys, 'path', [str(app), str(app / 'engines'), *sys.path]))
        import core
        import office
        import server

        for name in ('execute', 'outlook'):
            guard = self.enterContext(patch.object(office, name, side_effect=AssertionError('Office disabled')))
            self.addCleanup(guard.assert_not_called)
        self.convert = self.enterContext(patch.object(office, 'convert', autospec=True))

        http = self.enterContext(server.ThreadingHTTPServer(('127.0.0.1', 0), server.Local))
        http.daemon_threads = False  # Close request DB handles before removing the temporary folder.
        http.db = Path(tmp) / '测试 空间.sqlite'
        with closing(core.connect(http.db)) as db:
            core.init(db)
        http.host = f'127.0.0.1:{http.server_port}'
        http.sid = f'cx{http.server_port}'
        http.key = secrets.token_urlsafe(32)
        http.demo = False
        thread = Thread(target=http.serve_forever, kwargs={'poll_interval': 0.02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)

        fixture = test_http.TestLocal()
        fixture.url = 'http://' + http.host
        fixture.key = http.key
        fixture.admin = test_http.Client(fixture.url)
        self.inputs = fixture.make_pending_pack()(ADDRESS)
        self.prep, self.rev = fixture.prep, fixture.rev
        self.ir = fixture.make('分发', 'ir')
        self.fixture = fixture
        job = self.prep.post('assemble', **self.inputs)
        self.assertEqual(job['status'], 'prepared')
        self.cmd = dict(fund=fixture.f, id=job['id'])
        self.sources = {fmt: self.prep.post('artifact', **self.cmd, format=fmt) for fmt in SOURCES}
        self.assertTrue(all(data.startswith(b'PK') for data in self.sources.values()))

    def packet(self, client, status):
        rows = client.post('state', fund=self.fixture.f)['packets']
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual((row['id'], row['rev'], row['status']), (self.cmd['id'], 1, status))
        self.assertEqual(row['meta']['wordHash'], hashlib.sha256(self.sources['word']).hexdigest())
        return row

    def assert_ir_blocked(self):
        state = self.ir.post('state', fund=self.fixture.f)
        self.assertEqual(state['packets'], [])
        self.assertNotIn(ADDRESS, str(state))
        for fmt in (*SOURCES, 'pdf', 'eml'):
            with self.subTest(role='ir', denied=fmt):
                self.ir.post('artifact', 403, **self.cmd, format=fmt)

    def assert_original_retained(self):
        for client in (self.prep, self.rev):
            row = self.packet(client, 'prepared')
            self.assertIsNone(row['pdfhash'])
            self.assertIsNone(row['checker'])
            self.assertEqual(client.post('artifact', **self.cmd, format='word'), self.sources['word'])
            client.post('artifact', 409, **self.cmd, format='pdf')
            client.post('artifact', 403, **self.cmd, format='eml')
        self.rev.post('sign', 409, **self.cmd, accept=True, hash='')
        self.assert_ir_blocked()

    def submit_pdf(self):
        pdf = sample_pdf()
        self.convert.return_value = pdf
        result = self.prep.post('convert', **self.cmd, engine='word')
        self.convert.assert_called_once_with(self.sources['word'])
        sha = hashlib.sha256(pdf).hexdigest()
        self.assertEqual((result['status'], result['hash']), ('pending', sha))
        return pdf, sha

    def test_word_failure_keeps_original_and_allows_same_revision_retry(self):
        import core

        self.convert.side_effect = core.Error(409, '模拟 Word 转档超时')
        error = self.prep.post('convert', 409, **self.cmd, engine='word')
        self.convert.assert_called_once_with(self.sources['word'])
        self.assertEqual(error['error'], '模拟 Word 转档超时')
        self.assert_original_retained()

        self.convert.reset_mock()
        self.convert.side_effect = None
        pdf, sha = self.submit_pdf()
        self.assertEqual(self.packet(self.rev, 'pending')['pdfhash'], sha)
        self.assertEqual(self.rev.post('artifact', **self.cmd, format='pdf'), pdf)

    def test_word_wrong_total_fails_real_pdf_readback(self):
        self.convert.return_value = sample_pdf(total='2,042,500.01')
        error = self.prep.post('convert', 409, **self.cmd, engine='word')
        self.convert.assert_called_once_with(self.sources['word'])
        self.assertIn('TOTAL', error['error'])
        self.assert_original_retained()

    def test_only_original_preparer_can_convert(self):
        for client in (self.rev, self.ir):
            client.post('assemble', 403, **self.inputs, previous=self.cmd['id'])
        other = self.fixture.make('另一制单人', 'prepare')
        for client in (self.rev, self.ir, other):
            client.post('convert', 403, **self.cmd, engine='word')
        self.convert.assert_not_called()
        self.assert_original_retained()

    def test_approval_controls_files_and_exact_eml_attachment(self):
        pdf, sha = self.submit_pdf()
        self.assert_ir_blocked()
        for client in (self.prep, self.ir):
            client.post('sign', 403, **self.cmd, accept=True, hash=sha)
        self.rev.post('sign', 409, **self.cmd, accept=True, hash='0' * 64)

        for status in ('pending', 'approved'):
            if status == 'approved':
                result = self.rev.post('sign', **self.cmd, accept=True, hash=sha)
                self.assertEqual(result['status'], status)
            for role, client in (('prepare', self.prep), ('review', self.rev)):
                with self.subTest(status=status, role=role):
                    row = self.packet(client, status)
                    self.assertEqual(row['pdfhash'], sha)
                    self.assertEqual(row['meta']['renderer'], 'word')
                    self.assertEqual(row['meta']['pages'], 1)
                    for fmt, original in self.sources.items():
                        self.assertEqual(client.post('artifact', **self.cmd, format=fmt), original)
                    self.assertEqual(client.post('artifact', **self.cmd, format='pdf'), pdf)
                    client.post('artifact', 403, **self.cmd, format='eml')

        approved = self.packet(self.ir, 'approved')
        self.assertEqual(approved['pdfhash'], sha)
        for fmt in SOURCES:
            self.ir.post('artifact', 403, **self.cmd, format=fmt)
        self.assertEqual(self.ir.post('artifact', **self.cmd, format='pdf'), pdf)
        raw = self.ir.post('artifact', **self.cmd, format='eml')
        mail = BytesParser(policy=policy.default).parsebytes(raw)
        self.assertEqual(mail['X-Unsent'], '1')
        self.assertEqual(mail['To'], ADDRESS)
        self.assertEqual(mail['Subject'], approved['meta']['subject'])
        attachments = list(mail.iter_attachments())
        self.assertEqual(len(attachments), 1)
        self.assertEqual(attachments[0].get_content_type(), 'application/pdf')
        self.assertEqual(attachments[0].get_payload(decode=True), pdf)
