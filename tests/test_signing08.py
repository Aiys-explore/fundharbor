"""Synthetic documents and in-memory SQLite only. No Office, account data or network."""
import base64
import io
import sqlite3
import subprocess
import struct
import sys
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import core
import flow
import signing
import team


def pdf(text='Synthetic document 0841', **options):
    import pymupdf
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((25, 40), text)
        if options.pop('embedded', False):
            doc.embfile_add('test.txt', b'example')
        if options.pop('active', False):
            doc.xref_set_key(doc.pdf_catalog(), 'OpenAction', '<</S /JavaScript /JS (test)>>')
        return doc.tobytes(**options)


def image(fmt):
    import pymupdf
    pix = pymupdf.Pixmap(pymupdf.csRGB, (0, 0, 10, 15), False)
    pix.clear_with(117)
    return pix.tobytes(fmt)


def docx(extra=None, text='Synthetic addendum', rel='', content='', root='word/document.xml'):
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    package = 'http://schemas.openxmlformats.org/package/2006'
    word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    typ = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
    files = {
        '[Content_Types].xml': f'<Types xmlns="{package}/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/word/document.xml" ContentType="{typ}"/>{content}</Types>',
        '_rels/.rels': f'<Relationships xmlns="{package}/relationships">'
            f'<Relationship Id="rId1" Type="{office}/officeDocument" Target="{root}"/>{rel}</Relationships>',
        'word/document.xml': f'<w:document xmlns:w="{word}"><w:body><w:p><w:r>'
                             f'<w:t>{text}</w:t></w:r></w:p></w:body></w:document>'
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        for k, v in (files | (extra or {})).items():
            z.writestr(k, v)
    return buf.getvalue()


def binary(data):
    return dict(file=base64.b64encode(data).decode(), sha256=core.digest(data))


class SigningTest(unittest.TestCase):
    def setUp(self):
        db = self.db = core.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript((Path(core.__file__).parent / 'schema.sql').read_text('utf8'))
        db.executemany('insert into funds values(?,?)', [('F', 'Synthetic'), ('G', 'Other')])
        self.roles = dict(m='prepare', r='review', s='review', q='read', i='ir', a='admin')
        for who, role in self.roles.items():
            db.execute('insert into users(id,name,admin) values(?,?,?)', (who, 'Test-' + who, who == 'a'))
            if who != 'a':
                db.execute('insert into grants values(?,?,?)', (who, 'F', role))
        db.execute("insert into grants values('r','G','review')")
        self.lp = self.contract('F', 'L01')
        self.other = self.contract('F', 'L02')
        self.gp = self.contract('F', 'GP', kind='GP')
        self.pending = self.contract('F', 'L03', pending=True)
        self.foreign = self.contract('G', 'L01')
        signing.install(db)
        self.raw = pdf()

    def contract(self, fund, code, kind='LP', pending=False):
        payload = flow.interest(dict(kind=kind, commit='100.00', name='Test-' + fund + code, code=code,
                                     rate='1', effective='2025-01-02', clause='Test clause'))
        item = flow.create(self.db, fund, 'm', 'interest', code, payload)
        if not pending:
            flow.change(self.db, fund, 's', 'review', 'decision',
                        dict(id=item['id'], version=1, accept=True))
        return item['id']

    def call(self, path='overview', data=None, who='m', role=None, fund='F'):
        params = dict(fund=fund, asUser=who, asDuty='', _session='test-' + who)
        params.update(data or {})
        return signing.handle(self.db, dict(id=who, admin=who == 'a'),
                              role or self.roles[who], fund, 'signing_' + path, params)

    def payload(self, raw=None, **overrides):
        lp = overrides.get('interest', self.lp)
        contract = next((c for c in self.call()['contracts'] if c['id'] == lp), {})
        data = dict(interest=lp, contractStamp=contract.get('stamp', '0'*64),
                    kind='contract', series='MAIN', previous='', filename='主合同.pdf',
                    signed='2025-01-01', effective='2025-01-02', expires='',
                    parties='Demo LP & Demo GP', **binary(self.raw if raw is None else raw))
        return data | overrides

    def submit(self, raw=None, **kwargs):
        return self.call('submit', self.payload(raw, **kwargs))

    @staticmethod
    def ref(row):
        return dict(id=row['id'], signature=row['signature'])

    def decide(self, row, accept=True, note='', **kw):
        return self.call('review', dict(**self.ref(row), accept=accept, note=note), who='r', **kw)

    def denied(self, status, *args, **kw):
        with self.assertRaises(core.Error) as error:
            self.call(*args, **kw)
        self.assertIn(error.exception.status, (status,) if isinstance(status, int) else status)

    def count(self, table='signing_files'):
        return self.db.execute('select count(*) from ' + table).fetchone()[0]

    def test_install_nested_and_atomic(self):
        db = self.db
        before = (self.count('actions'), self.count('audit'))
        db.execute('begin immediate')
        signing.install(db)
        signing.install(db)
        self.submit()
        self.assertTrue(db.in_transaction)
        db.rollback()
        self.assertEqual(0, self.count())
        self.assertEqual(before, (self.count('actions'), self.count('audit')))
        db.execute("""create trigger fail_audit before insert on audit
                       begin select raise(abort,'audit failed'); end""")
        with self.assertRaises((sqlite3.IntegrityError, core.Error)):
            self.submit()
        self.assertEqual(0, self.count())

    def test_dpapi_roundtrip_and_audit(self):
        pending = self.submit()
        self.assertEqual('pending', pending['status'])
        row = self.db.execute('select * from signing_files').fetchone()
        self.assertIsInstance(row['encrypted'], bytes)
        self.assertNotIn(self.raw[:12], row['encrypted'])
        self.assertNotIn(self.raw, self.db.serialize())
        self.assertNotIn(binary(self.raw)['file'].encode(), self.db.serialize())
        self.assertEqual(core.digest(self.raw), pending['sha256'])
        content, name = self.call('download', self.ref(pending), 'r')
        self.assertEqual(self.raw, content)
        self.assertRegex(name, r'^[A-Za-z0-9_-]+\.pdf$')
        final = self.decide(pending, note='Verified')
        self.assertEqual('approved', final['status'])
        self.assertNotEqual(final['signature'], pending['signature'])
        self.denied(409, 'download', self.ref(pending), 'r')
        self.assertEqual(content, self.call('download', self.ref(final), 's')[0])
        events = core.many(self.db, 'select * from audit where ref=? order by seq', pending['id'])
        self.assertEqual(['m', 'r', 'r', 's'], [e['actor'] for e in events])
        for event in events:
            self.assertIn(pending['sha256'], event['note'])
            self.assertNotIn('Demo LP', core.encode(event))
            self.assertNotIn('主合同.pdf', core.encode(event))
        self.assertEqual(5, self.count('actions'))

    def test_same_windows_profile_new_process(self):
        record = self.decide(self.submit())
        # Pipe only the synthetic in-memory database to a fresh embedded process.
        program = """
import sys
sys.path.insert(0, 'app')
import core, signing
db = core.connect(':memory:')
db.deserialize(sys.stdin.buffer.read())
assert db.execute('pragma integrity_check').fetchone()[0] == 'ok'
signing.install(db)
user = dict(id='s', admin=False)
rows = signing.handle(db, user, 'review', 'F', 'signing_overview', {})['rows']
assert len(rows) == 1 and rows[0]['status'] == 'approved'
params = {k: rows[0][k] for k in ('id', 'signature')}
content, name = signing.handle(db, user, 'review', 'F', 'signing_download', params)
print(core.digest(content))
db.close()
"""
        child = subprocess.run([sys.executable, '-B', '-c', program], input=self.db.serialize(),
                               cwd=Path(__file__).resolve().parents[1], capture_output=True,
                               check=True, timeout=30)
        self.assertEqual(record['sha256'], child.stdout.decode('ascii').strip())

    def test_replacement_return_and_stale_forms(self):
        pending = self.submit()
        self.denied(409, 'submit', self.payload(pdf('wait'), previous=pending['id']))
        first = self.decide(pending)
        self.denied(409, 'review', dict(**self.ref(pending), accept=True), 'r')
        self.denied(409, 'submit', self.payload(pdf('unlinked')))
        second = self.submit(pdf('corrected'), previous=first['id'])
        self.assertEqual(2, second['version'])
        self.denied(422, 'review', dict(**self.ref(second), accept=False, note=''), 'r')
        returned = self.decide(second, False, 'Check date')
        self.denied(409, 'submit', self.payload(pdf('stale'), previous=first['id']))
        self.assertEqual([first['id']], [r['id'] for r in self.call()['rows'] if r['current']])
        third = self.submit(pdf('corrected again'), previous=returned['id'])
        final = self.decide(third)
        rows = self.call()['rows']
        self.assertEqual([3, 2, 1], [r['version'] for r in rows])
        self.assertEqual([final['id']], [r['id'] for r in rows if r['current']])
        self.assertEqual('Check date', rows[1]['note'])
        self.assertEqual(self.raw, self.call('download', self.ref(first), 'r')[0])
        self.denied(403, 'download', self.ref(returned), 'r')

    def test_contract_binding_series_and_duplicates(self):
        self.assertEqual({self.lp, self.other}, {c['id'] for c in self.call()['contracts']})
        for lp in (self.gp, self.pending, self.foreign, 'missing'):
            self.denied((404, 409), 'submit', self.payload(interest=lp))
        self.denied(409, 'submit', self.payload(contractStamp='0'*64))
        first = self.decide(self.submit())
        for change in (dict(interest=self.other), dict(kind='addendum', series='A'),
                       dict(kind='kyc', series='ID')):
            self.denied(409, 'submit', self.payload(pdf('wrong'), previous=first['id'], **change))
        self.denied(409, 'submit', self.payload(interest=self.other, filename='renamed.pdf'))
        for kind, series in [('addendum','A1'), ('addendum','A2'), ('kyc','ID')]:
            new = self.submit(pdf(series), kind=kind, series=series)
            self.assertEqual(1, new['version'])
            self.decide(new)
        self.denied(409, 'submit', self.payload(pdf('dup'), kind='addendum', series='a1'))
        self.assertEqual(4, len([r for r in self.call()['rows'] if r['current']]))
        self.denied(404, 'download', self.ref(first), 'r', fund='G')
        self.assertEqual([], self.call(who='r', fund='G')['rows'])

    def test_role_filters_and_lost_grant(self):
        data = self.payload()
        record = self.call('submit', data)
        decision = dict(**self.ref(record), accept=True)
        for who in ('i', 'a'):
            self.denied(403, 'overview', who=who)
        for who in ('i','a','m','q'):
            self.denied(403, 'review', decision, who)
            self.denied(403, 'download', self.ref(record), who)
        for who in ('r','q','i','a'):
            self.denied(403, 'submit', data, who)
        self.denied(403, 'review', decision, 'm', role='review')
        self.denied(409, 'overview', {'asUser':'r'})
        self.denied(409, 'overview', {'fund':'G'})
        self.denied(403, 'overview', fund='G')
        self.denied(404, 'unknown')
        self.decide(record, note='Private instruction')
        view = self.call(who='q')
        self.assertEqual(record['id'], view['rows'][0]['id'])
        for forbidden in ('Private instruction', '主合同.pdf', 'Demo LP', 'encrypted', 'signature',
                          'parties', 'reviewerName', 'makerName', data['file']):
            self.assertNotIn(forbidden, core.encode(view))
        self.db.execute("update users set active=0 where id='r'")
        self.denied(403, 'overview', who='r')
        self.db.execute("delete from grants where user='s'")
        self.denied(403, 'overview', who='s')

    def duty(self, who, scope='investor', limit=None, role='review'):
        ident = core.uid()
        self.db.execute("insert into duties values(?,?,?,?,?,?,?,?,?,?,?,null)",
                        (ident, 'F', who, role, scope, team.today(), team.today(), limit,
                         'Test', core.now(), 'a'))
        self.db.execute("insert or replace into role_choices values(?,?,?,?)",
                        (core.digest(('test-' + who).encode()), 'F', who, ident))
        return dict(asDuty=ident)

    def test_delegation_and_independence(self):
        record = self.submit()
        ref = self.ref(record)
        for scope in ('operations','ledger','delivery','reporting'):
            self.denied(403, 'overview', self.duty('q', scope), 'q', 'review')
        for who, limit in [('m', None), ('q', 9999)]:
            p = ref | self.duty(who, limit=limit)
            self.denied(403, 'review', dict(**p, accept=True), who, 'review')
            self.denied(403, 'download', p, who, 'review')
        delegate = self.duty('q', limit=10000)
        self.denied(409, 'overview', {}, 'q', 'review')
        p = ref | delegate
        self.assertEqual(self.raw, self.call('download', p, 'q', 'review')[0])
        result = self.call('review', dict(**p, accept=True), 'q', 'review')
        self.assertEqual(delegate['asDuty'], result['reviewDuty'])
        self.db.execute('update duties set revoked=? where id=?', (core.now(), delegate['asDuty']))
        self.denied(403, 'overview', delegate, 'q', 'review')
        d = self.duty('q')
        self.db.execute("update duties set end='2001-01-01' where id=?", (d['asDuty'],))
        self.denied(403, 'overview', d, 'q', 'review')


    def test_bad_metadata_payloads(self):
        valid = self.payload()
        for key, values in {
            'filename':['../a.pdf', 'a\\b.pdf', 'a.pdf.exe', 'a.exe.pdf', 'a.pdf ', 'AUX.pdf',
                        'x:alt.pdf', '＝x.pdf', ' +x.pdf', '-1.pdf', 'x\u202epdf.pdf', 'x\n.pdf',
                        'a.xlsm', 'a.docm', 'nul .pdf', 'a' * 130 + '.pdf', '==.pdf'],
            'parties':['', ' @test', '＝test', ' \tBad', 'x\u200bY', [], '+cmd', 'x'*241],
            'signed':['2025-02-29','2026-01-01','2099-99-99',None],
            'effective':['2025-1-3','2024-01-01'], 'expires':['2024-01-02', 'bad'],
            'sha256':['a'*64, 'not sha', None], 'kind':['agreement',[],None],
            'series':['A', '=B', 'Main/1'], 'file':['', '%%', valid['file']+'\n', None],
            'mime':['image/jpeg'], 'reviewer':['r'], 'version':[2], 'encrypted':['ABC']
        }.items():
            for value in values:
                with self.subTest(key=key, value=str(value)[:25]):
                    self.denied((409,422), 'submit', valid | {key:value})
        self.denied(413, 'submit', valid | dict(file='A'*13_333_340))
        self.assertEqual(0, self.count())

    def test_docx_and_image_roundtrips(self):
        for ext, raw in [('docx',docx()), ('png',image('png')), ('jpg',image('jpeg'))]:
            with self.subTest(ext=ext):
                doc = self.submit(raw, filename='KYC.' + ext, kind='kyc', series=ext,
                                  expires='2027-01-02')
                result = self.decide(doc)
                self.assertEqual(raw, self.call('download', self.ref(result), 'r')[0])

    def test_normal_docx_metadata_page_number_and_picture(self):
        rels = 'http://schemas.openxmlformats.org/package/2006/relationships'
        office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
        raw = docx({
            'docProps/core.xml': '<p xmlns:dc="http://purl.org/dc/elements/1.1/">'
                                 '<dc:description>Synthetic</dc:description></p>',
            'word/_rels/document.xml.rels': f'<Relationships xmlns="{rels}">'
                f'<Relationship Id="rId2" Type="{office}/image" Target="media/seal.png"/></Relationships>',
            'word/media/seal.png': image('png'),
            'word/footer1.xml': '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                                '<w:p><w:r><w:instrText> PAGE </w:instrText></w:r></w:p></w:ftr>'
        }, content='<Default Extension="png" ContentType="image/png"/>')
        pending = self.submit(raw, filename='Evidence.docx')
        self.assertEqual(raw, self.call('download', self.ref(self.decide(pending)), 'r')[0])

    def test_delegated_maker_and_corrected_metadata(self):
        p = self.payload(kind='kyc',series='Client_1')
        d = self.duty('q', role='prepare')
        record = self.call('submit', p | d, 'q', 'prepare')
        self.assertEqual(d['asDuty'], record['duty'])
        self.assertEqual('CLIENT_1', record['series'])
        self.decide(record, False, 'Correct the issuer')
        corrected = p | d | dict(previous=record['id'], parties='Demo issuer')
        second = self.call('submit', corrected, 'q', 'prepare')
        self.assertEqual(2, second['version'])
        self.assertEqual(record['sha256'], second['sha256'])
        approved = self.decide(second)
        self.denied(409, 'submit', corrected | dict(previous=approved['id']), 'q', 'prepare')
        self.assertEqual(2, self.count())
        self.assertEqual(2, self.count('signing_reviews'))

    def test_review_and_download_require_audit(self):
        doc = self.submit()
        self.db.execute("""create trigger deny_audit before insert on audit
                           begin select raise(abort,'no audit'); end""")
        before = self.count('audit')
        with self.assertRaises((sqlite3.IntegrityError, core.Error)):
            self.decide(doc)
        self.assertEqual(0, self.count('signing_reviews'))
        with self.assertRaises((sqlite3.IntegrityError, core.Error)):
            self.call('download', self.ref(doc), 'r')
        self.assertEqual(before, self.count('audit'))

    def test_silently_ignored_writes_are_not_successes(self):
        db = self.db
        db.execute('create trigger skip_log before insert on audit begin select raise(ignore); end')
        self.denied(409, 'submit', self.payload())
        self.assertEqual(0, self.count())
        db.execute('drop trigger skip_log')
        row = self.submit()
        before = self.count('audit')
        db.execute('create trigger skip_log before insert on audit begin select raise(ignore); end')
        self.denied(409, 'review', self.ref(row) | dict(accept=True), 'r')
        self.denied(409, 'download', self.ref(row), 'r')
        db.execute('drop trigger skip_log')
        db.execute('create trigger skip_decision before insert on signing_reviews begin select raise(ignore); end')
        self.denied(409, 'review', self.ref(row) | dict(accept=True), 'r')
        self.assertEqual(0, self.count('signing_reviews'))
        self.assertEqual(before, self.count('audit'))

    def test_dpapi_binding_and_decision_corruption(self):
        record = self.submit()
        locked = core.one(self.db, 'select encrypted from signing_files')[0]
        with self.assertRaises(core.Error) as err:
            signing._unprotect(locked, '0'*64)
        self.assertEqual(503, err.exception.status)
        row = self.decide(record)
        self.db.execute('drop trigger signing_reviews_no_update')
        self.db.execute("update signing_reviews set note='Altered'")
        self.denied(409, 'download', self.ref(row), 'r')
        self.denied(409, 'overview', who='q')

    def test_decoded_size_boundary_and_zip_flags(self):
        # Both base64 strings have the same length. Test the decoded size independently.
        tail = self.raw.index(b'startxref')
        raw = self.raw[:tail] + b' ' * (10_000_000 - len(self.raw)) + self.raw[tail:]
        self.assertEqual(len(binary(raw)['file']), len(binary(raw+b'\n')['file']))
        self.denied(413, 'submit', self.payload(raw+b'\n'))
        doc = self.submit(raw)
        self.assertEqual(10_000_000, doc['size'])
        self.assertEqual(raw, self.call('download', self.ref(doc), 'r')[0])
        zipped = bytearray(docx())
        central = zipped.index(b'PK\x01\x02')
        zipped[6] |= 1
        zipped[central+8] |= 1
        self.denied(422, 'submit', self.payload(bytes(zipped), kind='kyc', series='A', filename='Test.docx'))

    def test_invalid_png_palette_and_chunk_order(self):
        def chunk(tag, data):
            return struct.pack('>I', len(data))+tag+data+struct.pack('>I', zlib.crc32(tag+data))
        def indexed(palette, after=b''):
            return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB',1,1,8,3,0,0,0))
                    + palette + chunk(b'IDAT', zlib.compress(b'\0\0')) + after + chunk(b'IEND', b''))
        palette = chunk(b'PLTE', b'\0\0\0')
        for value in (indexed(b''), indexed(chunk(b'PLTE', b'\0')), indexed(palette+palette),
                      indexed(b'',palette)):
            self.denied(422, 'submit', self.payload(value, filename='A.png'))
        self.assertEqual('pending', self.submit(indexed(palette), filename='A.png')['status'])

    def test_disguised_and_active_files(self):
        import pymupdf
        png, jpg = image('png'), image('jpeg')
        ihdr = struct.pack('>I', 100000) + png[20:29]
        large_png = png[:16] + ihdr + struct.pack('>I',zlib.crc32(b'IHDR'+ihdr)) + png[33:]
        examples = [
            ('pdf', b'%PDF-1.7\n%%EOF'), ('pdf', self.raw+b'PK\x03\x04'), ('pdf', pdf(active=True)),
            ('pdf', pdf(embedded=True)), ('pdf', pdf(encryption=pymupdf.PDF_ENCRYPT_AES_256,
                                                   owner_pw='test', user_pw='test')),
            ('png', png[:15]), ('png', png[:-12]), ('png', png+b'<script>'), ('png', large_png),
            ('jpeg', jpg[:-4]), ('jpg', jpg+b'Other'), ('jpg', b'\xff\xd8\xff\xe0\xff\xd9'),
            ('png', jpg), ('docx', self.raw), ('pdf', jpg), ('pdf', docx()),
            ('docx', docx({'word/vbaProject.bin':b'no'})),
            ('docx', docx({'word/WhAt.XML':b'bad'})),
            ('docx', docx({'word/DOCUMENT.xml':b'<test/>'})),
            ('docx', docx({'../a.xml':b'<a/>'})), ('docx', docx({'word/embeddings/x.bin':b'x'})),
            ('docx', docx(root='word/other.xml')),
            ('docx', docx(text='</w:t><w:instrText>DDEAUTO test</w:instrText><w:t>')),
            ('docx', docx({'word/document.xml':b'<!DOCTYPE a [<!ENTITY xx "x">]><a>&xx;</a>'})),
            ('docx', docx(rel='<Relationship Id="rId2" Type="link" Target="https://example.invalid" TargetMode="External"/>')),
            ('docx', docx(content='<Override PartName="/x.bin" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/>')),
            ('docx', docx({'word/media/x.png':self.raw})), ('docx', docx(text='a'*2000000)),
            ('docx', docx({f'word/test{i}.xml':'<a/>' for i in range(520)})),
            ('docx', docx()[:-6]), ('docx', docx()+b'other')
        ]
        for i, (ext, raw) in enumerate(examples):
            with self.subTest(case=i, ext=ext):
                self.denied((413,422), 'submit', self.payload(raw, filename='test.'+ext))
        self.assertEqual(0, self.count())

    def test_fail_closed_without_dpapi_and_on_wrong_plaintext(self):
        with patch.object(signing.sys, 'platform', 'unsupported'):
            self.denied(503, 'submit', self.payload())
        self.assertEqual(0, self.count())
        with patch.object(signing, '_unprotect', return_value=b'wrong'):
            self.denied(409, 'submit', self.payload())
        self.assertEqual(0, self.count())
        pending = self.submit()
        with patch.object(signing, '_unprotect', return_value=pdf('wrong document')):
            self.denied(409, 'review', dict(**self.ref(pending), accept=True), 'r')
            self.denied(409, 'download', self.ref(pending), 'r')
        self.assertEqual(0, self.count('signing_reviews'))
        approved = self.decide(pending)
        before = self.count('audit')
        with patch.object(signing, '_unprotect', return_value=b'wrong'):
            self.denied(409, 'download', self.ref(approved), 'r')
        self.assertEqual(before, self.count('audit'))

    def test_immutable_and_damaged_archive(self):
        first = self.decide(self.submit())
        for table in ('signing_files','signing_reviews'):
            for sql in (f'delete from {table}', f'update {table} set rowid=rowid',
                        f'insert or replace into {table} select * from {table}'):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(sql)
        self.db.execute('drop trigger signing_files_no_update')
        self.db.execute('update signing_files set encrypted=zeroblob(length(encrypted))')
        self.denied((409,503), 'download', self.ref(first), 'r')
        self.db.execute("update signing_files set sha256='changed'")
        self.denied(409, 'overview')

    def test_contract_change_and_forged_decisions(self):
        pending = self.submit()
        ref = self.ref(pending)
        for bad in (dict(accept=1), dict(accept=True, note='=CMD()'), dict(accept=True, maker='q')):
            self.denied(422, 'review', ref | bad, 'r')
        self.denied(409, 'review', ref | dict(accept=True, signature='0'*64), 'r')
        self.db.execute('update actions set version=version+1 where id=?', (self.lp,))
        self.denied(409, 'review', ref | dict(accept=True), 'r')
        self.denied(409, 'download', ref, 'r')
        self.assertEqual(0, self.count('signing_reviews'))


if __name__ == '__main__':
    unittest.main(verbosity=2)
