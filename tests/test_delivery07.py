"""D07 synthetic batch tests. Run with runtime/python.exe -B -m unittest discover -s tests -p test_delivery07.py -v."""
import hashlib
import json
import secrets
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from email import policy
from email.parser import BytesParser
from io import BytesIO
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener
from zipfile import ZipFile

import test_http

ROOT = test_http.ROOT
QA = ROOT / '.qa' / 'delivery7'
NAMES = ('样例甲', '样例乙')
AMOUNTS = ('3,300,000.00', '2,042,500.00')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(dir=QA, prefix='run-'))
    print('D07', evidence.relative_to(ROOT), file=sys.stderr)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise AssertionError('No redirects in local QA')


class DeliveryCase(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(dir=evidence, prefix='db-'))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        app = ROOT / 'app'
        self.enterContext(patch.object(sys, 'path', [str(app), str(app / 'engines'), *sys.path]))
        import core
        import office
        self.core = core
        for module, name in ((subprocess, 'Popen'), (office, 'execute'), (office, 'convert'),
                             (office, 'job_folder'), (office, 'outlook')):
            guard = self.enterContext(patch.object(module, name, side_effect=AssertionError(name + ' disabled')))
            self.addCleanup(guard.assert_not_called)

        fixture = self.fixture = test_http.TestLocal()
        fixture.key = secrets.token_urlsafe()
        self.transport(Path(tmp))
        fixture.admin = test_http.Client(fixture.url)
        self.capital = fixture.call()['id']
        self.prep, self.rev, self.fund = fixture.prep, fixture.rev, fixture.f
        self.ir = fixture.make('分发甲', 'ir')
        self.contacts = [
            dict(interest=lp, address=f'lp{i}@example.invalid', previous=None,
                 cc=[f'cc{i}@example.invalid'], bcc=[f'bcc{i}@example.invalid'], group=f'组合{i}')
            for i, lp in enumerate(fixture.lpids)
        ]
        self.params = dict(fund=self.fund, capital=self.capital, engine='local',
                           contacts=self.contacts[:2], style='plain',
                           subject='核对 {{NUMBER}} · {{CODE}} · {{NAME}}',
                           body='{{NAME}} 您好\n本期应缴 {{TOTAL}} 元，请核对附件。')

    def record(self, **values):
        with (evidence / (self._testMethodName + '.jsonl')).open('a', encoding='utf8') as log:
            print(json.dumps(values, ensure_ascii=False), file=log)

    def start(self, **changes):
        args = dict(self.params, **changes)
        plan = self.prep.post('batch_plan', **args)
        self.assertEqual(len(plan['rows']), len(args['contacts']))
        self.assertTrue(plan['signature'])
        job = self.prep.post('batch_start', **args, signature=plan['signature'])
        self.assertEqual(job['total'], len(args['contacts']))
        self.assertTrue(job['id'])
        return job['id']

    def step(self, job, index, **changes):
        result = self.prep.post('batch_step', fund=self.fund, job=job, index=index, **changes)
        self.record(step=index, **result)
        self.assertEqual(result['status'], 'pending', result)
        cmd = dict(fund=self.fund, id=result['packet'])
        pdf = self.rev.post('artifact', **cmd, format='pdf')
        self.assertTrue(pdf.startswith(b'%PDF-'))
        self.assertEqual(sha(pdf), result['hash'])
        return result['packet'], pdf

    def approve(self, packet, pdf):
        result = self.rev.post('sign', fund=self.fund, id=packet, hash=sha(pdf), accept=True)
        self.assertEqual(result['status'], 'approved')

    def approved_pair(self, **changes):
        job = self.start(**changes)
        self.pdf = dict(self.step(job, i) for i in range(2))
        self.assertEqual(len(self.pdf), 2)
        for packet, pdf in self.pdf.items():
            self.approve(packet, pdf)
        self.ids = list(self.pdf)
        plan = self.ir.post('mail_plan', fund=self.fund, ids=self.ids)
        self.assertTrue(plan['signature'])
        self.assertCountEqual([r['id'] for r in plan['rows']], self.ids)
        self.mail = dict(fund=self.fund, ids=self.ids, signature=plan['signature'], confirmed=True)
        self.record(plan=plan['rows'])
        return job

    def draft(self, i):
        packet = self.ids[i]
        return dict(self.mail, id=packet, recipient=self.contacts[i]['address'], hash=sha(self.pdf[packet]))

    def rows(self, job, client=None):
        jobs = (client or self.rev).post('batch_jobs', fund=self.fund)['jobs']
        row, = [j for j in jobs if j['id'] == job]
        self.assertEqual(row['total'], len(row['rows']))
        return row['rows']


class TestBatchHTTP(DeliveryCase):
    def transport(self, tmp):
        import server
        http = self.http = self.enterContext(server.ThreadingHTTPServer(('127.0.0.1', 0), server.Local))
        http.daemon_threads = False
        http.db = tmp / 'synthetic.sqlite'
        with closing(self.core.connect(http.db)) as db:
            self.core.init(db)
        http.host = '127.0.0.1:' + str(http.server_port)
        http.sid = 'cx' + str(http.server_port)
        http.key, http.demo = self.fixture.key, False
        self.fixture.url = 'http://' + http.host
        local = build_opener(ProxyHandler({}), NoRedirect())

        def loopback(req, **kw):
            self.assertEqual((req.type, req.host), ('http', http.host))
            self.assertNotEqual(req.selector, '/api/outlook')
            if req.selector == '/api/mail_draft':
                self.assertIs(http.demo, True)
            if req.selector in ('/api/batch_plan', '/api/batch_start', '/api/convert'):
                self.assertEqual(json.loads(req.data)['engine'], 'local')
            return local.open(req, **kw)

        self.enterContext(patch.object(test_http, 'urlopen', loopback))
        thread = Thread(target=http.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)

    def test_two_pending_packets(self):
        job = self.start()
        a, b = (self.step(job, i) for i in range(2))
        self.assertNotEqual(a[0], b[0])
        self.assertNotEqual(sha(a[1]), sha(b[1]))
        self.assertEqual(self.ir.post('state', fund=self.fund)['packets'], [])

    def check_eml(self, data, i, style):
        packet = self.ids[i]
        contact = self.contacts[i]
        msg = BytesParser(policy=policy.default).parsebytes(data)
        self.assertEqual(str(msg['X-Unsent']), '1')
        self.assertEqual(str(msg['Subject']), f'核对 CC-08 · LP{i} · {NAMES[i]}')
        self.assertEqual(len(msg.get_all('Subject')), 1)
        for header, expected in (('To', [contact['address']]), ('Cc', contact['cc']), ('Bcc', contact['bcc'])):
            self.assertEqual(len(msg.get_all(header, [])), 1)
            self.assertEqual([a.addr_spec for a in msg[header].addresses], expected)
        leaves = [p for p in msg.walk() if not p.is_multipart()]
        expected = ['text/plain', 'application/pdf']
        if style == 'letter':
            expected.append('text/html')
            self.assertEqual(sum(p.get_content_type() == 'multipart/alternative' for p in msg.walk()), 1)
        self.assertCountEqual([p.get_content_type() for p in leaves], expected)
        for part in msg.walk():
            self.assertFalse(part.defects)
        plain = msg.get_body(preferencelist=('plain',))
        self.assertEqual(plain.get_content_charset(), 'utf-8')
        body = f'{NAMES[i]} 您好\n本期应缴 {AMOUNTS[i]} 元，请核对附件。'
        self.assertEqual(plain.get_content().replace('\r\n', '\n').rstrip('\n'), body)
        if style == 'letter':
            html = msg.get_body(preferencelist=('html',))
            self.assertEqual(html.get_content_charset(), 'utf-8')
            for line in body.splitlines():
                self.assertIn(line, html.get_content())
            self.assertNotIn(NAMES[1-i], html.get_content())
        attachment, = msg.iter_attachments()
        self.assertEqual(attachment.get_content_type(), 'application/pdf')
        self.assertEqual(attachment.get_content_disposition(), 'attachment')
        self.assertEqual(attachment.get_filename(), 'FH-' + packet[:10] + '-R1.pdf')
        self.assertTrue(attachment.get_payload(decode=True) == self.pdf[packet], 'Wrong approved PDF')

    def check_downloads(self, style):
        import pymupdf
        self.contacts[0]['cc'].append('audit0@example.invalid')
        self.contacts[1]['bcc'].append('archive1@example.invalid')
        self.approved_pair(style=style)
        raw = self.ir.post('mail_zip', **self.mail)
        (evidence / (style + '.zip')).write_bytes(raw)
        with ZipFile(BytesIO(raw)) as archive:
            self.assertIsNone(archive.testzip())
            manifest = json.loads(archive.read('manifest.json').decode('utf-8'))
            rows = manifest['rows']
            self.assertCountEqual([row['id'] for row in rows], self.ids)
            files = [row['filename'] for row in rows]
            self.assertEqual(len(set(files)), 2)
            self.assertCountEqual(archive.namelist(), files + ['manifest.json'])
            for row in rows:
                packet = row['id']
                i = self.ids.index(packet)
                filename = row['filename']
                self.assertRegex(filename, r'^[^/\\:]+\.eml$')
                eml = archive.read(filename)
                pdf = self.pdf[packet]
                self.record(style=style, zipSha=sha(raw), index=i, file=filename,
                            emlSha=sha(eml), pdfSha=sha(pdf), size=len(pdf))
                self.assertEqual(row['hash'], sha(pdf))
                self.assertEqual(row['emlHash'], sha(eml))
                self.assertEqual(row['address'], self.contacts[i]['address'])
                cmd = dict(fund=self.fund, id=packet)
                single = self.ir.post('artifact', **cmd, format='eml')
                approved = self.ir.post('artifact', **cmd, format='pdf')
                self.assertTrue(approved == pdf, 'Review and delivery PDFs differ')
                with pymupdf.open(stream=approved, filetype='pdf') as doc:
                    text = ''.join(''.join(page.get_text() for page in doc).split())
                for term in (NAMES[i], 'LP' + str(i), AMOUNTS[i], 'CC-08', '成长二期'):
                    self.assertIn(term, text)
                for foreign in (NAMES[1-i], 'LP' + str(1-i), AMOUNTS[1-i]):
                    self.assertNotIn(foreign, text)
                for origin, data in [('zip', eml), ('single', single)]:
                    with self.subTest(index=i, origin=origin):
                        self.check_eml(data, i, style)
        self.assertFalse(any(p['draft'] for p in self.ir.post('state', fund=self.fund)['packets']))

    def test_plain_zip_and_single_files(self):
        self.check_downloads('plain')

    def test_letter_zip_and_single_files_in_demo(self):
        self.http.demo = True
        self.check_downloads('letter')
        for i in range(2):
            self.ir.post('mail_draft', 403, **self.draft(i))
            self.ir.post('mail_draft', 403, **self.draft(i), _demo=False)
        self.assertFalse(any(p['draft'] for p in self.ir.post('state', fund=self.fund)['packets']))

    def test_preview_contact_checks_duplicate_and_shared_address(self):
        a, b = self.contacts[:2]
        for bad in ([], [a] * 101, [a, dict(b, interest=a['interest'])],
                    [dict(a, address='a..b@example.invalid')],
                    [dict(a, cc='wrong@example.invalid')], [dict(a, bcc=['a@bad-.invalid'])],
                    [dict(a, cc=[a['address'].upper()])], [dict(a, bcc=a['cc'])]):
            with self.subTest(contacts=len(bad)):
                self.prep.post('batch_plan', 422, **dict(self.params, contacts=bad))
        for copy in (dict(address=a['address'].upper()), dict(cc=a['bcc']), dict(bcc=a['cc'])):
            args = dict(self.params, contacts=[a, dict(b, **copy)])
            self.prep.post('batch_plan', 422, **args)
            self.prep.post('batch_plan', 422, **args, sharedReason='  ')
            plan = self.prep.post('batch_plan', **args, sharedReason='合成授权函 QA-01')
            self.assertEqual(len(plan['rows']), 2)
            self.prep.post('batch_start', 409, **args, sharedReason='合成授权函 QA-02',
                           signature=plan['signature'])
        self.assertEqual(self.rev.post('batch_jobs', fund=self.fund)['jobs'], [])

    def test_signed_batch_changes_and_repeat_start_rejected(self):
        plan = self.prep.post('batch_plan', **self.params)
        signed = dict(self.params, signature=plan['signature'])
        a, b = self.contacts[:2]
        for change in (dict(subject='新标题'), dict(body='新正文'), dict(style='letter'),
                       dict(contacts=[b, a]), dict(contacts=[a, dict(b, address='wrong@example.invalid')]),
                       dict(contacts=[dict(a, bcc=[]), b]), dict(contacts=[a, dict(b, cc=[])])):
            with self.subTest(field=list(change)):
                self.prep.post('batch_start', 409, **dict(signed, **change))
        job = self.prep.post('batch_start', **signed)['id']
        self.prep.post('batch_start', 409, **signed)
        self.assertEqual([r['status'] for r in self.rows(job, self.prep)], ['ready', 'ready'])
        for index, status in ((-1, 422), (True, 422), (2, 404)):
            self.prep.post('batch_step', status, fund=self.fund, job=job, index=index)
        self.assertEqual(self.rev.post('state', fund=self.fund)['packets'], [])

    def test_local_failure_isolated_and_only_failed_row_retries(self):
        import print_local
        job = self.start(contacts=self.contacts)
        a = self.step(job, 0)
        cmd = dict(job=job, fund=self.fund, index=1)
        with patch.object(print_local, 'convert', side_effect=OSError('synthetic local failure')) as fail:
            result = self.prep.post('batch_step', **cmd)
            fail.assert_called_once()
        self.assertEqual(result['status'], 'failed')
        self.assertTrue(result['error'])
        rows = self.rows(job)
        self.record(failed=result, rows=rows)
        self.assertEqual([r['status'] for r in rows], ['pending', 'failed', 'ready'])
        self.assertEqual((rows[0]['packet'], rows[0]['hash']), (a[0], sha(a[1])))
        c = self.step(job, 2)
        self.approve(*a)
        self.approve(*c)
        plan = self.ir.post('mail_plan', fund=self.fund, ids=[a[0], c[0]])
        self.assertCountEqual([r['id'] for r in plan['rows']], [a[0], c[0]])
        self.prep.post('batch_step', 409, **cmd)
        self.prep.post('batch_step', 409, **cmd, retry=1)
        b = self.step(job, 1, retry=True)
        self.assertEqual(b[0], rows[1]['packet'])
        for i in range(3):
            self.prep.post('batch_step', 409, **dict(cmd, index=i), retry=True)
        final = self.rows(job)
        self.record(recovered=final)
        self.assertEqual([(r['packet'], r['hash']) for r in final],
                         [(packet, sha(pdf)) for packet, pdf in (a, b, c)])
        self.assertEqual([r['status'] for r in final], ['pending'] * 3)
        self.assertEqual(len(self.rev.post('state', fund=self.fund)['packets']), 3)

    def test_roles_owner_review_and_returned_packet(self):
        reader = self.fixture.make('观察', 'read')
        another = self.fixture.make('经办乙', 'prepare')
        admin = self.fixture.admin
        signature = self.prep.post('batch_plan', **self.params)['signature']
        job = self.start()
        step = dict(fund=self.fund, job=job, index=0)
        for actor in (reader, self.ir, admin):
            actor.post('batch_jobs', 403, fund=self.fund)
        for actor in (reader, self.ir, admin, self.rev):
            actor.post('batch_plan', 403, **self.params)
            actor.post('batch_start', 403, signature=signature, **self.params)
            actor.post('batch_step', 403, **step)
        another.post('batch_step', 403, **step)
        self.assertEqual(another.post('batch_jobs', fund=self.fund)['jobs'], [])
        a, b = (self.step(job, i) for i in range(2))
        sign = dict(fund=self.fund, id=a[0], hash=sha(a[1]), accept=True)
        for actor in (self.prep, self.ir, reader, admin, another):
            actor.post('sign', 403, **sign)
        self.rev.post('sign', 409, **dict(sign, hash=sha(b[1])))
        self.approve(*a)
        self.rev.post('sign', 409, **sign)
        both = dict(fund=self.fund, ids=[a[0], b[0]])
        self.ir.post('mail_plan', 409, **both)
        self.rev.post('sign', fund=self.fund, id=b[0], hash=sha(b[1]), accept=False, note='重新核对地址')
        self.ir.post('mail_plan', 409, **both)
        self.ir.post('mail_plan', 409, fund=self.fund, ids=[b[0]])
        for fmt in ('pdf', 'eml'):
            self.ir.post('artifact', 403, fund=self.fund, id=b[0], format=fmt)
        args = dict(fund=self.fund, ids=[a[0]])
        manifest = self.ir.post('mail_plan', **args)
        for actor in (reader, self.prep, self.rev, admin):
            actor.post('mail_plan', 403, **args)
            actor.post('mail_zip', 403, **args, signature=manifest['signature'], confirmed=True)
        self.fixture.admin.post('grant', fund=self.fund, uid=self.ir.uid, role='none')
        self.ir.post('mail_zip', 401, **args, signature=manifest['signature'], confirmed=True)

    def test_stale_approval_job_and_wrong_previous_are_isolated(self):
        self.approved_pair()
        a, b = self.contacts[:2]
        old_a, old_b = self.ids
        self.prep.post('batch_plan', 409, **self.params)
        self.prep.post('batch_plan', 409, **dict(self.params, contacts=[dict(a, previous=old_b)]))
        versions = [dict(a, previous=old_a), dict(b, previous=old_b)]
        earlier = self.start(contacts=versions)
        next_a = dict(versions[0], address='revision@example.invalid')
        later = self.start(contacts=[next_a])
        packet, pdf = self.step(later, 0)
        self.assertNotIn(packet, self.ids)
        self.prep.post('batch_plan', 409, **dict(self.params, contacts=versions))
        self.ir.post('mail_plan', 409, fund=self.fund, ids=self.ids)
        self.ir.post('mail_zip', 409, **self.mail)
        for fmt in ('pdf', 'eml'):
            self.ir.post('artifact', 409, fund=self.fund, id=old_a, format=fmt)
        self.ir.post('mail_plan', fund=self.fund, ids=[old_b])
        for retry in (False, True):
            result = self.prep.post('batch_step', fund=self.fund, job=earlier, index=0, retry=retry)
            self.assertEqual(result['status'], 'failed')
            self.assertTrue(result['error'])
            self.record(stale=result)
        self.approve(packet, pdf)
        new_b = self.step(earlier, 1)
        self.approve(*new_b)
        current = self.ir.post('mail_plan', fund=self.fund, ids=[packet, new_b[0]])
        self.assertEqual({r['id']: r['address'] for r in current['rows']},
                         {packet: next_a['address'], new_b[0]: b['address']})
        self.assertEqual(len(self.rev.post('state', fund=self.fund)['packets']), 4)
        self.ir.post('mail_zip', 409, **dict(self.mail, ids=[packet, new_b[0]]))

    def test_selection_confirmation_and_recipient_override(self):
        self.approved_pair()
        a, b = self.ids
        for bad in ([], [a, a], [a, b] * 51):
            self.ir.post('mail_plan', 422, fund=self.fund, ids=bad)
            self.ir.post('mail_zip', 422, **dict(self.mail, ids=bad))
        for invalid in (dict(signature='wrong'), dict(ids=[a]), dict(ids=[b, a])):
            self.ir.post('mail_zip', 409, **dict(self.mail, **invalid))
        for wrong in (False, None, 'true', 1):
            self.ir.post('mail_zip', 422, **dict(self.mail, confirmed=wrong))
        altered = dict(recipient='wrong@example.invalid', address='wrong@example.invalid',
                       cc=['wrong@example.invalid'], bcc=['wrong@example.invalid'], subject='错误标题')
        raw = self.ir.post('mail_zip', **self.mail, **altered)
        with ZipFile(BytesIO(raw)) as archive:
            for row in json.loads(archive.read('manifest.json'))['rows']:
                i = self.ids.index(row['id'])
                self.assertEqual(row['address'], self.contacts[i]['address'])
                self.check_eml(archive.read(row['filename']), i, 'plain')
        self.check_eml(self.ir.post('artifact', fund=self.fund, id=a, format='eml', **altered), 0, 'plain')

    def test_changed_approved_bytes_fail_single_and_batch(self):
        self.approved_pair()
        a, b = self.ids
        with closing(self.core.connect(self.http.db)) as db:
            changed = db.execute('update packets set pdf=? where id=? and pdfhash=?',
                                 (self.pdf[b], a, sha(self.pdf[a])))
            self.assertEqual(changed.rowcount, 1)
        self.ir.post('mail_plan', 409, fund=self.fund, ids=self.ids)
        self.ir.post('mail_zip', 409, **self.mail)
        for fmt in ('pdf', 'eml'):
            self.ir.post('artifact', 409, fund=self.fund, id=a, format=fmt)
        self.rev.post('artifact', 409, fund=self.fund, id=a, format='pdf')
        self.check_eml(self.ir.post('artifact', fund=self.fund, id=b, format='eml'), 1, 'plain')

    def test_cross_fund_with_second_approval_and_identical_codes(self):
        job = self.approved_pair()
        other = test_http.TestLocal()
        other.f = self.fixture.other
        # Reuse the synthetic organization's account factory, scoped to its second fund.
        with patch.object(self.fixture, 'f', other.f):
            other.prep = self.fixture.make('乙基金经办', 'prepare')
            other.rev = self.fixture.make('乙基金复核', 'review')
            other_ir = self.fixture.make('乙基金分发', 'ir')
        other.team = lambda: None  # Already provisioned in this same isolated organization.
        capital = other.call()['id']
        args = dict(self.params, fund=other.f, capital=capital, contacts=[
            dict(self.contacts[0], interest=other.lpids[0], address='fund2@example.invalid')])
        plan = other.prep.post('batch_plan', **args)
        second = other.prep.post('batch_start', **args, signature=plan['signature'])['id']
        result = other.prep.post('batch_step', fund=other.f, job=second, index=0)
        self.assertEqual(result['status'], 'pending')
        packet = result['packet']
        other.rev.post('sign', fund=other.f, id=packet, hash=result['hash'], accept=True)
        allowed = other_ir.post('mail_plan', fund=other.f, ids=[packet])
        self.assertEqual(allowed['rows'][0]['address'], 'fund2@example.invalid')
        self.prep.post('batch_step', 404, fund=self.fund, job=second, index=0)
        self.prep.post('batch_plan', 404, **dict(args, fund=self.fund))
        self.assertEqual([j['id'] for j in self.rev.post('batch_jobs', fund=self.fund)['jobs']], [job])
        self.ir.post('mail_plan', 403, fund=other.f, ids=[packet])
        self.ir.post('mail_plan', 409, fund=self.fund, ids=[self.ids[0], packet])
        self.ir.post('mail_zip', 409, **dict(self.mail, ids=[packet], signature=allowed['signature']))
        other_ir.post('mail_zip', 409, **dict(self.mail, fund=other.f))
        for fmt in ('pdf', 'eml'):
            self.ir.post('artifact', 404, fund=self.fund, id=packet, format=fmt)
        self.assertNotIn('fund2@example.invalid', str(self.ir.post('state', fund=self.fund)))

    def test_retry_while_first_conversion_running_must_not_start_another(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        import print_local
        job = self.start()
        args = dict(fund=self.fund, job=job, index=0)
        entered, release = Event(), Event()
        real_convert = print_local.convert

        def controlled_convert(word):
            if not entered.is_set():
                entered.set()
                if not release.wait(20):
                    raise AssertionError('First synthetic render was not released')
            return real_convert(word)

        with patch.object(print_local, 'convert', side_effect=controlled_convert) as render:
            with ThreadPoolExecutor(max_workers=1) as pool:
                first = pool.submit(self.prep.post, 'batch_step', **args)
                try:
                    self.assertTrue(entered.wait(5))
                    self.assertEqual(self.rows(job)[0]['status'], 'prepared')
                    try:
                        replay = self.prep.post('batch_step', **args, retry=True)
                        status = 200
                    except AssertionError as exc:
                        path, expected, status, replay = exc.args[0]
                        self.assertEqual((path, expected), ('batch_step', 200))
                finally:
                    release.set()
                original = first.result(timeout=10)
        row = self.rows(job)[0]
        self.record(first=original, retryHTTP=status, retry=replay, renders=render.call_count, final=row)
        self.assertEqual((status, render.call_count, original['status'], row['status']),
                         (409, 1, 'pending', 'pending'))
        self.assertEqual((original['packet'], original['hash']), (row['packet'], row['hash']))

    def test_shared_recipient_cannot_skip_reason_by_combining_separate_jobs(self):
        a, b = self.contacts[:2]
        first = self.step(self.start(contacts=[a]), 0)
        self.approve(*first)
        second_contact = dict(b, address=a['address'])
        try:
            # Both approvals concern different agreements for the same fund and call.
            second = self.step(self.start(contacts=[second_contact]), 0)
            self.approve(*second)
            plan = self.ir.post('mail_plan', fund=self.fund, ids=[first[0], second[0]])
        except AssertionError as exc:
            failure = exc.args[0]
            if not isinstance(failure, tuple) or len(failure) != 4:
                raise
            path, expected, status, error = failure
            self.assertIn(path, ('batch_plan', 'batch_start', 'mail_plan'))
            self.assertEqual(expected, 200)
            self.assertIn(status, (409, 422))
            self.record(blocked=path, status=status, error=error)
            return
        self.record(sharedWithoutReason=plan['rows'])
        self.fail('Two contracts with the same recipient entered one mail plan without sharedReason')

    def test_authorized_shared_address_keeps_two_distinct_attachments(self):
        self.contacts[1]['address'] = self.contacts[0]['address']
        self.approved_pair(sharedReason='合成授权函 QA-01')
        raw = self.ir.post('mail_zip', **self.mail)
        with ZipFile(BytesIO(raw)) as archive:
            rows = json.loads(archive.read('manifest.json'))['rows']
            self.assertCountEqual([row['id'] for row in rows], self.ids)
            self.assertEqual(len({row['hash'] for row in rows}), 2)
            for row in rows:
                self.check_eml(archive.read(row['filename']), self.ids.index(row['id']), 'plain')

    def test_custom_statement_cutoff_does_not_replace_call_notice(self):
        import base64
        import pymupdf
        first = self.step(self.start(contacts=self.contacts[:1]), 0)
        self.approve(*first)
        receipt = self.fixture.approved('journal', capital=self.capital, interest=self.fixture.lpids[0],
                                        source='D07-01', amount='17800', day='2026-10-13')
        self.rev.post('post', fund=self.fund, id=receipt, version=2)
        period = dict(fund=self.fund, month='2026-10')
        ledger = self.rev.post('ledger', **period)
        end = self.rev.close_period(accept_warnings=True, **period, signature=ledger['signature'])['end']
        self.assertEqual(end, '2026-10-31')
        template = self.prep.post('template', fund=self.fund, capital=self.capital,
                                  interest=self.fixture.lpids[0], cutoff=end)
        out = BytesIO()
        with ZipFile(BytesIO(template)) as source, ZipFile(out, 'w') as changed:
            for name in source.namelist():
                part = source.read(name)
                if name == 'word/document.xml':
                    part = part.replace(b'{{CODE}}', b'{{CODE}} D07-CUSTOM')
                changed.writestr(name, part)
        args = dict(self.params, cutoff=end, template=base64.b64encode(out.getvalue()).decode())
        signature = self.prep.post('batch_plan', **args)['signature']
        self.prep.post('batch_start', 409, **dict(args, template=base64.b64encode(template).decode()),
                       signature=signature)
        self.prep.post('batch_plan', 409, **dict(args, contacts=[dict(self.contacts[0], previous=first[0])]))
        self.prep.post('batch_plan', 409, **dict(args, cutoff='2026-11-30'))
        job = self.prep.post('batch_start', **args, signature=signature)['id']
        for i in range(2):
            packet, pdf = self.step(job, i)
            with pymupdf.open(stream=pdf, filetype='pdf') as doc:
                text = ''.join(''.join(page.get_text() for page in doc).split())
            for term in ('D07-CUSTOM', end, NAMES[i], '3,282,200.00' if i == 0 else '2,042,500.00'):
                self.assertIn(term, text)
            self.assertNotIn(NAMES[1-i], text)
            self.approve(packet, pdf)
        self.assertEqual(len(self.ir.post('state', fund=self.fund)['packets']), 3)
        self.assertTrue(self.ir.post('artifact', fund=self.fund, id=first[0], format='pdf') == first[1])


class TestDraftMemory(DeliveryCase):
    """No listener. Only this explicitly in-memory fixture can simulate a draft result."""

    def transport(self, tmp):
        import business
        import office
        core = self.core
        db = self.db = self.enterContext(closing(core.connect(':memory:')))
        core.init(db)
        self.assertEqual(db.execute('pragma database_list').fetchone()['file'], '')
        key = self.fixture.key
        self.fixture.url = ':memory:'

        class MemoryClient:
            def __init__(client, url):
                self.assertEqual(url, ':memory:')
                client.session = ''

            def post(client, path, expected=200, **params):
                db.execute('begin immediate')
                try:
                    result, token = core.auth(db, path, params, client.session, key, False)
                    if path not in ('setup', 'login', 'logout', 'session'):
                        params.update(_demo=False, _session=token)
                        result = business.dispatch(db, result, path, params)
                    db.commit()
                    client.session = token
                    status = 200
                except core.Error as exc:
                    db.rollback()
                    status, result = exc.status, {'error': str(exc)}
                if path in ('mail_draft', 'outlook'):
                    self.record(path=path, status=status, packet=params['id'], result=result)
                self.assertEqual(status, expected, path)
                return result[0] if isinstance(result, tuple) else result

        self.enterContext(patch.object(test_http, 'Client', MemoryClient))
        self.mock_draft = self.enterContext(patch.object(office, 'outlook',
                                                        side_effect=AssertionError('Unexpected mock draft')))

    def check_attempts(self, *indices):
        self.assertEqual(self.mock_draft.call_count, len(indices))
        for call, i in zip(self.mock_draft.call_args_list, indices):
            meta, pdf, slug = call.args
            packet = self.ids[i]
            self.assertEqual(slug, 'FH-' + packet[:10] + '-R1')
            self.assertTrue(pdf == self.pdf[packet], 'Mock received another attachment')
            for key in ('address', 'cc', 'bcc'):
                self.assertEqual(meta[key], self.contacts[i][key])
            self.assertEqual(meta['subject'], f'核对 CC-08 · LP{i} · {NAMES[i]}')
            self.assertIn(AMOUNTS[i], meta['body'])

    def drafts(self):
        return [self.db.execute('select draft from packets where id=?', (i,)).fetchone()[0] for i in self.ids]

    def test_wrong_recipient_digest_selection_and_role_cannot_draft(self):
        self.approved_pair()
        request = self.draft(0)
        for actor in (self.prep, self.rev, self.fixture.admin, self.fixture.make('观察', 'read')):
            actor.post('mail_draft', 403, **request)
        for field in ('id', 'recipient', 'hash'):
            with self.subTest(field=field):
                self.ir.post('mail_draft', 409, **dict(request, **{field: self.draft(1)[field]}))
        one = self.ir.post('mail_plan', fund=self.fund, ids=self.ids[:1])
        self.ir.post('mail_draft', 409, **dict(self.draft(1), ids=self.ids[:1], signature=one['signature']))
        self.ir.post('mail_draft', 409, **dict(request, signature='stale'))
        for value in (False, 1, 'true', None):
            self.ir.post('mail_draft', 422, **dict(request, confirmed=value))
        self.mock_draft.assert_not_called()
        self.assertEqual(self.drafts(), ['', ''])

    def test_draft_rechecks_the_entire_plan_after_preview(self):
        self.approved_pair()
        a, b = self.ids
        # A remains valid. Replacing B's bytes must invalidate the two-row confirmation.
        self.db.execute('update packets set pdf=? where id=?', (self.pdf[a], b))
        self.ir.post('mail_draft', 409, **self.draft(0))
        self.ir.post('mail_draft', 409, **self.draft(1))
        self.db.execute('update packets set pdf=? where id=?', (self.pdf[b], b))
        revised = dict(self.contacts[1], previous=b, address='new-b@example.invalid')
        self.step(self.start(contacts=[revised]), 0)
        for i in range(2):
            self.ir.post('mail_draft', 409, **self.draft(i))
        self.mock_draft.assert_not_called()
        self.assertEqual(self.drafts(), ['', ''])

    def test_creating_saved_and_second_operator_cannot_duplicate(self):
        self.approved_pair(style='letter')
        other = self.fixture.make('分发乙', 'ir')
        first, second = self.draft(0), self.draft(1)

        def during_first_save(*args):
            # Re-enter the service after the committed intent, before the mock returns.
            self.assertFalse(self.db.in_transaction)
            self.assertEqual(self.drafts(), ['creating', ''])
            other.post('mail_draft', 409, **first)
            self.check_attempts(0)
            return 'saved'

        self.mock_draft.side_effect = during_first_save
        self.assertEqual(self.ir.post('mail_draft', **first)['draft'], 'saved')
        self.assertEqual(self.drafts(), ['saved', ''])
        for actor in (self.ir, other):
            actor.post('mail_draft', 409, **first)
        self.mock_draft.side_effect = ['saved']
        self.assertEqual(other.post('mail_draft', **second)['draft'], 'saved')
        self.ir.post('mail_draft', 409, **second)
        self.assertEqual(self.drafts(), ['saved', 'saved'])
        self.check_attempts(0, 1)
        self.assertEqual(self.mock_draft.call_args.args[0]['style'], 'letter')

    def test_failed_retry_only_and_unknown_blocks_replacement(self):
        self.approved_pair()
        a, b = self.draft(0), self.draft(1)
        self.mock_draft.side_effect = ['failed', 'saved', OSError('synthetic interruption')]
        self.assertEqual(self.ir.post('mail_draft', **a)['draft'], 'failed')
        self.ir.post('mail_draft', 409, **dict(a, recipient=b['recipient']))
        self.assertEqual(self.ir.post('mail_draft', **a)['draft'], 'saved')
        self.ir.post('mail_draft', 409, **a)
        self.assertEqual(self.ir.post('mail_draft', **b)['draft'], 'unknown')
        self.ir.post('mail_draft', 409, **b)
        self.prep.post('batch_plan', 409, **dict(self.params, contacts=[
            dict(self.contacts[1], previous=self.ids[1])]))
        self.assertEqual(self.drafts(), ['saved', 'unknown'])
        self.check_attempts(0, 0, 1)
