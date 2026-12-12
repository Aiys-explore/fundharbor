"""FundHarbor 0.6 role C. All HTTP cases start a separate, disposable workspace."""
import base64
import email.policy
import hashlib
import json
import os
import sys
import tempfile
import unittest
from datetime import date
from decimal import Decimal
from email.parser import BytesParser
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import test_http  # importing TestLocal itself would also discover its old tests


QA = test_http.ROOT / '.qa' / 'role-c'
START, DAY, NEXT = '2025-01-01', '2026-01-01', '2027-01-01'
OWNERS = (('LP A', 'C-LPA', 'LP', '6000000'), ('LP B', 'C-LPB', 'LP', '3800000'),
          ('GP C', 'C-GPC', 'GP', '200000'))

# Independent expectations in yuan, ordered by contract, never by API row order.
LAYERS = ('gross', 'principal', 'preferred', 'catchup', 'carry', 'net', 'carryIn', 'due')
BASE = [
    (9000000, 6000000, 480000, 0, 504000, 8496000, 0, 8496000),
    (5700000, 3800000, 228000, 0, 250800, 5449200, 0, 5449200),
    (300000, 200000, 0, 0, 0, 300000, 754800, 1054800),
]
FULL = [
    (9000000, 6000000, 480000, 120000, 600000, 8400000, 0, 8400000),
    (5700000, 3800000, 228000, '40235.29', 285000, 5415000, 0, 5415000),
    (300000, 200000, 0, 0, 0, 300000, 885000, 1185000),
]
HALF = [
    (3000000, 3000000, 0, 0, 0, 3000000, 0, 3000000),
    (1900000, 1900000, 0, 0, 0, 1900000, 0, 1900000),
    (100000, 100000, 0, 0, 0, 100000, 0, 100000),
]
# 365 days at full principal, then 365 days on half. No preference paid in round 1.
LATER = [
    (6000000, 3000000, 720000, 180000, 600000, 5400000, 0, 5400000),
    (3800000, 1900000, 342000, '60352.94', 285000, 3515000, 0, 3515000),
    (200000, 100000, 0, 0, 0, 200000, 885000, 1085000),
]


def fen(yuan):
    value = Decimal(str(yuan)) * 100
    assert value == int(value), yuan
    return int(value)


def b64(data):
    return base64.b64encode(data).decode('ascii')


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='run-', dir=QA))
    print('role-c evidence:', evidence.relative_to(test_http.ROOT), file=sys.stderr)


class Checks(unittest.TestCase):
    def record(self, label, **fields):
        path = evidence / (self._testMethodName + '.jsonl')
        with path.open('a', encoding='utf8') as handle:
            print(json.dumps(dict(check=label, **fields), ensure_ascii=False), file=handle)

    def amount(self, label, actual, yuan):
        want = fen(yuan)
        self.record(label, actual_fen=actual, expected_fen=want,
                    delta_fen=actual-want if type(actual) is int else None)
        self.assertIs(type(actual), int, label)
        self.assertEqual(actual, want, label)

    def ratio(self, label, actual, expected):
        self.record(label, actual=actual, expected=expected,
                    delta=actual-expected if actual is not None else None)
        self.assertIsNotNone(actual, label)
        self.assertAlmostEqual(actual, expected, delta=1e-9, msg=label)


    def allocation(self, rows, expected, pool, stage):
        self.assertCountEqual([r['interest'] for r in rows], [self.a, self.b, self.gp])
        by_key = {r['interest']: r for r in rows}
        for key, owner, amounts in zip((self.a, self.b, self.gp), OWNERS, expected, strict=True):
            row = by_key[key]
            self.assertEqual(row['code'], owner[1])
            for field, want in zip(LAYERS, amounts, strict=True):
                with self.subTest(stage=stage, owner=owner[0], field=field):
                    self.amount(f'{stage} {owner[0]} {field}', row[field], want)
        for field in ('principal', 'preferred', 'carry', 'due'):
            want = pool if field == 'due' else sum(r[LAYERS.index(field)] for r in expected)
            self.amount(f'{stage} total {field}', sum(r[field] for r in rows), want)


class TestPerformance(Checks):
    def test_c01_c02_waterfall(self):
        from performance import waterfall
        self.a, self.b, self.gp = ('A', 'B', 'G')
        for label, catch, prior, day, pool, expected in [
                ('C01', 0, False, DAY, 15000000, BASE),
                ('C02 full', 10000, False, DAY, 15000000, FULL),
                ('C02 partial', 10000, False, DAY, 5000000, HALF),
                ('C02 next', 10000, True, NEXT, 10000000, LATER)]:
            with self.subTest(case=label):
                people = []
                for key, owner, hurdle, carry in zip(('A', 'B', 'G'), OWNERS, (800, 600, 0), (2000, 1500, 0)):
                    name, code, kind, amount = owner
                    paid = fen(amount)
                    terms = dict(gp='G', hurdle=hurdle, carry=carry, catchup=catch) if kind == 'LP' else None
                    people.append(dict(id=key, name=name, code=code, kind=kind, terms=terms,
                                       paid=paid, returned=paid//2 if prior else 0, pref=0,
                                       caught=0, catchLayer=0,
                                       basis=[(START, paid)] + ([(DAY, -paid//2)] if prior else [])))
                self.allocation(waterfall(people, fen(pool), day), expected, pool, label)

    def test_c03_xirr(self):
        from performance import xirr
        # Two cash flows admit a closed form. -100 + 230/x - 132/x² = 0
        # factors as -100(x-1.1)(x-1.2)/x² for x = 1 + r.
        cases = [
            ('365d', [(START, -10000), (DAY, 11000)], 'ok', .1),
            ('same day', [(START, -10000), (START, 11000)], 'no_sign_change', None),
            ('offset', [(START, -10000), (START, 10000)], 'indeterminate', None),
            ('same sign', [(START, 10000), (DAY, 11000)], 'no_sign_change', None),
            ('loss', [(START, -10000), (DAY, 8000)], 'ok', -.2),
            ('unordered', [(DAY, 2000), (START, -10000), (DAY, 8000)], 'ok', 0),
            ('leap', [('2024-01-01', -10000), (START, 11000)], 'ok', 1.1**(365/366)-1),
            ('no real root', [(START, -100), (DAY, 100), (NEXT, -100)], 'no_root_in_range', None),
            ('two roots', [(START, -10000), (DAY, 23000), (NEXT, -13200)], 'multiple', None),
        ]
        for label, flows, status, expected in cases:
            with self.subTest(label=label):
                got = xirr(flows)
                self.record(label, flows=flows, actual=got, expected_status=status, expected=expected)
                self.assertEqual(got['status'], status)
                if expected is None:
                    self.assertIsNone(got['rate'])
                else:
                    self.ratio(label, got['rate'], expected)
                if status == 'multiple':
                    self.assertEqual(len(got['roots']), 2)
                    for root, want in zip(sorted(got['roots']), (.1, .2)):
                        self.ratio(label, root, want)


class TestRolesC(Checks):
    start = test_http.TestLocal.start
    stop = staticmethod(test_http.TestLocal.stop)
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team
    approved = test_http.TestLocal.approved

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=evidence)
        self.addCleanup(tmp.cleanup)
        # Keep the child server's document scratch files in this same sandbox.
        self.enterContext(patch.dict(os.environ, TMP=tmp.name, TEMP=tmp.name, TMPDIR=tmp.name))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp.name))
        self.root = Path(tmp.name) / 'C 临时库'
        self.start()
        self.team()

    def ops(self, asof=DAY):
        return self.rev.post('ops', fund=self.f, asof=asof)

    def data(self, kind, number, day, **fields):
        return dict(type=kind, number=number, day=day, ref='Synthetic ' + number, **fields)

    def preview(self, data):
        return self.prep.post('op_preview', fund=self.f, data=data)

    def reject(self, data, status, message):
        result = self.prep.post('op_preview', status, fund=self.f, data=data)
        self.record(data['number'], http=status, error=result['error'])
        self.assertIn(message, result['error'])

    def review(self, data, preview=None):
        preview = self.preview(data) if preview is None else preview
        item = self.prep.post('op_submit', fund=self.f, data=data, signature=preview['signature'])
        self.assertEqual(item['status'], 'pending')
        result = self.rev.post('op_review', fund=self.f, id=item['id'], version=item['version'],
                               accept=True, note='Synthetic check')
        self.assertEqual(result['status'], 'approved')
        self.assertEqual(result['id'], item['id'])
        return result

    def post(self, item):
        self.rev.post('post', fund=self.f, id=item['id'], version=item['version'])

    def op(self, kind, number, day, **fields):
        item = self.review(self.data(kind, number, day, **fields))
        if item['payload'].get('lines'):
            self.post(item)
        return item['id']

    def funded(self, *, catchup='0', income='5000000'):
        ids = []
        for name, code, kind, commit in OWNERS:
            key = self.approved('interest', name=name, code=code, kind=kind, commit=commit,
                                rate='0', clause='Synthetic agreement', effective=START)
            ids.append(key)
            self.op('kyc', 'K-'+code, START, interest=key, category='entity', owners='Owner '+code,
                    signer='Signer '+code, identity='ID-'+code, suitability='Qualified',
                    clearance='passed',screening='Cleared', signed=START, expires='2028-12-31')
        self.a, self.b, self.gp = ids
        call = dict(number='CALL-C', investment='10000000', fee=False,
                    quarter='2025-Q1', due=START)
        calc = self.prep.post('preview', fund=self.f, **call)
        capital = self.approved('capital', signature=calc['signature'], **call)
        for key, (_, code, _, amount) in zip(ids, OWNERS):
            receipt = self.approved('journal', capital=capital, interest=key,
                                    source='IN-'+code, amount=amount, day=START)
            self.rev.post('post', fund=self.f, id=receipt, version=2)
        if income:
            gain = self.approved('manual', day='2025-12-31', number='GAIN-C', memo='虚构投资收益',
                                 lines=[dict(side='D', account='银行存款', amount=income),
                                        dict(side='C', account='投资收益', amount=income)])
            self.rev.post('post', fund=self.f, id=gain, version=2)
        if catchup is not None:
            self.terms(catchup)

    def terms(self, catchup):
        for key, code, hurdle, carry in [(self.a, 'A', '8', '20'), (self.b, 'B', '6', '15')]:
            self.op('terms', 'T-'+code, START, interest=key, gp=self.gp,
                    hurdle=hurdle, carry=carry, catchup=catchup)

    def dist(self, amount='15000000', number='DIST-C', day=DAY):
        return self.data('distribution', number, day, amount=amount)

    def payout(self, dist, key, number, day, amount):
        return self.op('payout', number, day, distribution=dist, interest=key,
                       bank='BNK-'+number, amount=amount)

    def by_id(self, state, collection, key):
        rows = [row for row in state[collection] if row['id'] == key]
        self.assertEqual(len(rows), 1, (collection, key, rows))
        return rows[0]

    def test_c01_declaration(self):
        self.funded(catchup=None)
        data = self.dist()
        self.reject(data, 422, '缺少已核准')
        self.reject(self.data('terms', 'T-BAD', START, interest=self.a, gp=self.gp,
                              hurdle='8', carry='20', catchup='20'), 422, '追补率')
        self.terms('0')
        self.reject(self.dist('15000000.01'), 409, '可用资金不足')
        self.reject(self.dist('0'), 422, '大于零')
        calc = self.preview(data)
        self.allocation(calc['rows'], BASE, 15000000, 'preview')
        for field, expected in [('principal', 10000000), ('preferred', 708000), ('carry', 754800)]:
            self.amount(field, calc[field], expected)
        self.prep.post('op_submit', 409, fund=self.f, data=dict(data, amount='14999999.99'),
                       signature=calc['signature'])
        item = self.review(data, calc)
        cmd = dict(fund=self.f, id=item['id'], version=item['version'])
        self.assertEqual(item['payload']['rows'], calc['rows'])
        self.prep.post('post', 403, **cmd)
        before = self.ops()
        self.assertEqual(before['distributions'], [])
        self.amount('approved available', before['available'], 15000000)
        self.post(item)
        self.rev.post('post', 409, **cmd)
        after = self.ops()
        self.assertTrue(self.by_id(after, 'records', item['id'])['posted'])
        self.assertEqual(len(after['distributions']), 1)
        batch = self.by_id(after, 'distributions', item['id'])
        self.allocation(batch['rows'], BASE, 15000000, 'posted')
        self.amount('reserved', after['reserved'], 15000000)
        self.amount('cash unchanged', after['cash'], 15000000)
        self.amount('available', after['available'], 0)
        self.reject(self.dist('0.01', 'OVER-RESERVE'), 409, '可用资金不足')
        self.reject(self.data('terms', 'LATE', DAY, interest=self.a, gp=self.gp,
                              hurdle='5', carry='10', catchup='0'), 409, '条款不可追溯修改')
        ledger = self.rev.post('ledger', fund=self.f, month='2026-01')
        accounts = {r['name']: r['closing'] for r in ledger['accounts']}
        self.amount('investor payable', accounts['应付投资人分配'], -14245200)
        self.amount('carry payable', accounts['应付业绩报酬'], -754800)
        self.assertEqual(ledger['debit'], ledger['credit'])

    def test_c02_full_catchup(self):
        self.funded(catchup='100')
        draft = self.preview(self.dist())
        self.amount('full catch-up carry', draft['carry'], 885000)
        self.allocation(draft['rows'], FULL, 15000000, 'full')
        # LP A only has 60,000 after preference, below the 120,000 catch-up target.
        limited = self.preview(self.dist('10900000', 'LIMIT'))
        a = next(r for r in limited['rows'] if r['interest'] == self.a)
        self.amount('capped catch-up', a['catchup'], 60000)
        self.amount('no residual after cap', a['residual'], 0)
        item = self.review(self.dist(), draft)
        self.post(item)
        self.allocation(self.by_id(self.ops(), 'distributions', item['id'])['rows'],
                        FULL, 15000000, 'full posted')

    def test_c02_partial_principal_and_payouts(self):
        self.funded(catchup='100')
        first = self.op('distribution', 'FIRST', DAY, amount='5000000')
        batch = self.by_id(self.ops(), 'distributions', first)
        self.allocation(batch['rows'], HALF, 5000000, 'first')

        def unpaid(remaining, total):
            state = self.ops('2026-01-02')
            batch = self.by_id(state, 'distributions', first)
            row = next(r for r in batch['rows'] if r['interest'] == self.a)
            self.amount('LP A remaining', row['remaining'], remaining)
            self.amount('LP A unpaid', self.by_id(state, 'people', self.a)['unpaid'], remaining)
            self.amount('batch remaining', batch['remaining'], total)
            self.amount('cash less reserved', state['available'], 10000000)

        unpaid(3000000, 5000000)
        data = self.data('payout', 'PART', '2026-01-02', distribution=first,
                         interest=self.a, bank='BNK-PART', amount='1000000.01')
        part = self.review(data)
        unpaid(3000000, 5000000)
        self.post(part)
        unpaid('1999999.99', '3999999.99')
        self.reject(dict(data, number='DUP'), 409, '银行流水')
        self.reject(dict(data, number='OVER', bank='BNK-OVER', amount='2000000'), 422, '超出该户')
        self.payout(first, self.a, 'REST', '2026-01-02', '1999999.99')
        unpaid(0, 2000000)
        self.reject(dict(data, number='OVER2', bank='BNK-OVER2', amount='0.01'), 422, '超出该户')
        second = self.op('distribution', 'NEXT', NEXT, amount='10000000')
        final = self.ops(NEXT)
        self.allocation(self.by_id(final, 'distributions', second)['rows'], LATER, 10000000, 'second')
        self.amount('total principal ever returned', sum(p['returned'] for p in final['people']), 10000000)
        self.amount('remaining second-round capacity', final['available'], 0)

    def test_a04_distribution_packets(self):
        import pymupdf
        from openpyxl import load_workbook
        self.funded()
        ir = self.make('分发丙', 'ir')
        item = self.review(self.dist())
        batch = dict(fund=self.f, capital=item['id'], cutoff='')
        result = self.prep.post('sheet', 409, **batch, interest=self.a)
        self.record('approved without posting', http=409, error=result['error'])
        self.post(item)
        keys = (self.a, self.b, self.gp)
        sheets = {}
        for key, (name, code, _, _), amounts in zip(keys, OWNERS, BASE):
            cfg = dict(batch, interest=key)
            raw = self.prep.post('sheet', **cfg)
            wb = load_workbook(BytesIO(raw))
            try:
                fields = {r[0].value: r[3] for r in wb['AFS_Output'].iter_rows(min_row=6)}
                self.assertEqual(fields['NAME'].value, name)
                self.assertEqual(fields['CODE'].value, code)
                self.assertEqual(fields['NUMBER'].value, 'DIST-C')
                self.assertEqual(fields['DUE'].value, DAY)
                for field, index in [('GROSS', 0), ('PRINCIPAL', 1), ('PREFERRED', 2),
                                     ('CARRY', 4), ('CARRY_IN', 6), ('TOTAL', 7)]:
                    self.assertEqual(fields[field].value, amounts[index], (name, field))
                fields['EMAIL'].value = code.lower()+'@example.invalid'
                stream = BytesIO()
                wb.save(stream)
                sheets[key] = stream.getvalue()
                (evidence / (code+'.xlsx')).write_bytes(sheets[key])
                if key == self.a:
                    fields['TOTAL'].value += .01
                    wrong = BytesIO()
                    wb.save(wrong)
                    result = self.prep.post('assemble', 422, **cfg, excel=b64(wrong.getvalue()))
                    self.record('total plus one cent', http=422, error=result['error'])
                    self.assertIn('TOTAL', result['error'])
            finally:
                wb.close()
        result = self.prep.post('assemble', 422, **batch, interest=self.a, excel=b64(sheets[self.b]))
        self.record('wrong workbook', http=422, error=result['error'])
        self.assertIn('不匹配', result['error'])

        signed = []
        for key, (name, code, _, _), amounts in zip(keys, OWNERS, BASE):
            with self.subTest(contract=code):
                address = code.lower()+'@example.invalid'
                cfg = dict(batch, interest=key)
                template = self.prep.post('template', **cfg)
                job = self.prep.post('assemble', **cfg, template=b64(template), excel=b64(sheets[key]))
                self.assertEqual(job['status'], 'prepared')
                cmd = dict(fund=self.f, id=job['id'])
                draft = self.prep.post('convert', **cmd, engine='local')
                self.assertEqual(draft['status'], 'pending')
                pre_pdf = self.rev.post('artifact', **cmd, format='pdf')
                (evidence / (code+'-pending.pdf')).write_bytes(pre_pdf)
                digest = hashlib.sha256(pre_pdf).hexdigest()
                self.assertEqual(draft['hash'], digest)
                self.prep.post('sign', 403, **cmd, hash=digest, accept=True)
                self.rev.post('sign', 409, **cmd, hash='stale', accept=True)
                state = ir.post('state', fund=self.f)
                self.assertCountEqual([b['id'] for b in state['packets']], signed)
                self.assertNotIn(address, str(state))
                self.assertFalse(state.get('distributions'))
                blocked = {fmt: ir.post('artifact', 403, **cmd, format=fmt)['error']
                           for fmt in ('pdf', 'eml', 'word', 'workbook')}
                self.record(code+' pending', status=draft['status'], sha256=digest,
                            ir_visible_count=len(signed), denied_403=blocked)
                approval = self.rev.post('sign', **cmd, hash=digest, accept=True)
                self.assertEqual(approval['status'], 'approved')
                signed.append(job['id'])
                packets = ir.post('state', fund=self.f)['packets']
                self.assertCountEqual([b['id'] for b in packets], signed)
                for fmt in ('word', 'workbook', 'template'):
                    ir.post('artifact', 403, **cmd, format=fmt)
                self.prep.post('artifact', 403, **cmd, format='eml')
                ir.post('artifact', 403, fund=self.other, id=job['id'], format='pdf')
                pdf = ir.post('artifact', **cmd, format='pdf')
                raw = ir.post('artifact', **cmd, format='eml')
                (evidence / (code+'.pdf')).write_bytes(pdf)
                (evidence / (code+'.eml')).write_bytes(raw)
                self.assertTrue(pdf.startswith(b'%PDF-') and pdf == pre_pdf)
                with pymupdf.open(stream=pdf, filetype='pdf') as doc:
                    text = ''.join(''.join(page.get_text() for page in doc).split())
                self.assertNotIn('{{', text)
                for marker in (name.replace(' ', ''), code, 'DIST-C', DAY, '收益分配通知',
                               f'本次应付净额{amounts[7]:,.2f}'):
                    self.assertIn(marker, text)
                mail = BytesParser(policy=email.policy.default).parsebytes(raw)
                self.assertEqual(str(mail['To']), address)
                self.assertNotIn('Cc', mail)
                self.assertNotIn('Bcc', mail)
                self.assertIn('收益分配通知', mail['Subject'])
                self.assertIn(code, mail['Subject'])
                self.assertIn(name, mail.get_body().get_content())
                for _, other, _, _ in OWNERS:
                    if other != code:
                        self.assertNotIn(other, text + str(mail['Subject']) + mail.get_body().get_content())
                files = list(mail.iter_attachments())
                self.assertEqual(len(files), 1)
                self.assertEqual(files[0].get_content_type(), 'application/pdf')
                attached = files[0].get_payload(decode=True)
                self.record(code+' approved', status=approval['status'], ir_visible_count=len(packets),
                            recipient=str(mail['To']), subject=str(mail['Subject']), pdf_text=text,
                            pdf_sha256=hashlib.sha256(pdf).hexdigest(), net_yuan=amounts[7],
                            attachment_sha256=hashlib.sha256(attached).hexdigest(), identical=attached == pdf)
                self.assertTrue(attached == pdf, 'EML attachment differs from the approved PDF')

    def report(self, prefix, asof):
        from openpyxl import load_workbook
        raw = self.rev.post('op_report', fund=self.f, asof=asof)
        name = f'{prefix}-{asof}.xlsx'
        (evidence / name).write_bytes(raw)
        wb = load_workbook(BytesIO(raw), data_only=True)
        try:
            result = {}
            for sheet in wb:
                rows = list(sheet.values)
                if sheet.title == 'Notes':
                    result['Notes'] = dict(rows)
                else:
                    result[sheet.title] = [dict(zip(rows[0], row)) for row in rows[1:]]
        finally:
            wb.close()
        self.record('report', file=name, sha256=hashlib.sha256(raw).hexdigest(),
                    asof=result['Notes']['As of'], tabs=list(result))
        self.assertEqual(result['Notes']['As of'], asof)
        self.assertEqual(result['Notes']['Currency'], 'CNY')
        self.assertEqual({r['As of'] for r in result['Performance']}, {asof})
        self.assertTrue(all(r['Date'] <= asof for r in result['Events']))
        return result

    def metric(self, book, key, scope, invested, received, nav, flows):
        # Compare raw export to independent inputs, never to another system-derived ratio.
        rows = [r for r in book['Performance'] if r['ID'] == key]
        self.assertEqual(len(rows), 1)
        row = rows[0]
        label = scope+' '+row['Name']+' '+row['As of']
        self.assertEqual(row['Scope'], scope)
        actual = [(r['Date'].date().isoformat(), r['Signed CNY'], r['Source'])
                  for r in book['Cash flows'] if r['ID'] == key]
        self.record(label, actual_flows=actual, expected_flows=flows, result=row)
        self.assertCountEqual(actual, flows)
        self.assertEqual((row['Paid in'], row['Received'], row['NAV']), (invested, received, nav))
        self.ratio(label+' DPI', row['DPI'], received/invested)
        if nav is None:
            self.assertEqual(row['XIRR status'], 'missing_value')
            for field in ('MOIC', 'TVPI', 'RVPI', 'XIRR'):
                self.assertIsNone(row[field], field)
            return
        for col, value in [('RVPI', nav), ('TVPI', received+nav), ('MOIC', received+nav)]:
            self.ratio(label+' '+col, row[col], value/invested)
        self.assertEqual(row['XIRR status'], 'ok')
        rate = row['XIRR']
        self.assertGreater(rate, -1)
        first = date.fromisoformat(min(d for d, _, _ in flows))
        residual = sum(n / (1+rate)**((date.fromisoformat(d)-first).days/365) for d, n, _ in flows)
        self.record(label+' XNPV', residual_yuan=residual)
        self.assertLess(abs(residual), .005, label)

    def partial_exit(self):
        self.funded(income=None)
        project = self.op('project', 'PROJ-C', START, name='Synthetic C', instrument='Equity',
                          approval='A-C', contract='C-C', conditions='Met', limit='50000')
        lot = self.op('buy', 'BUY', START, project=project, units='100', amount='10000',
                      trade=START, bank='BANK-BUY')
        self.op('mark', 'OLD', '2025-02-01', project=project, amount='13500')
        sale = self.op('sell', 'SALE', '2025-03-31', project=project, lot=lot, trade='2025-03-31',
                       units='40', amount='6500', costs='500')
        return project, sale

    def test_c03_c04_project_report(self):
        project, sale = self.partial_exit()
        self.op('collect', 'REC', '2025-05-01', sale=sale, amount='4000', bank='BANK-REC')
        self.op('dividend', 'DIV', '2025-07-01', project=project, amount='300', bank='BANK-DIV')
        self.op('mark', 'REMAIN', DAY, project=project, amount='9000')
        self.op('collect', 'LAST', '2026-01-02', sale=sale, amount='2000', bank='BANK-LAST')

        # Run historical exports AFTER the last collection to detect future leakage.
        flows = [(START, -10000, 'BUY'), ('2025-05-01', 4000, 'REC'), ('2025-07-01', 300, 'DIV')]
        missing = self.report('project', '2025-12-31')
        self.metric(missing, project, 'project', 10000, 4300, None, flows)
        self.assertIsNone(missing['Portfolio'][0]['Value'])
        self.assertEqual({r['XIRR status'] for r in missing['Performance']}, {'missing_value'})
        state = self.ops()
        pos = self.by_id(state, 'projects', project)
        self.assertEqual(pos['units'], 6000)
        self.amount('remaining cost', pos['cost'], 6000)
        self.amount('open receivable', pos['receivable'], 2000)
        self.amount('remaining mark', pos['value'], 9000)
        book = self.report('project', DAY)
        self.metric(book, project, 'project', 10000, 4300, 11000, flows+[(DAY, 11000, 'NAV')])
        row, = book['Portfolio']
        self.assertEqual([row[k] for k in ('Units', 'Cost', 'Proceeds', 'Receivable', 'Value', 'Valuation date')],
                         [60, 6000, 4300, 2000, 9000, DAY])
        later = self.report('project', '2026-01-02')
        self.metric(later, project, 'project', 10000, 6300, 9000, flows+[
            ('2026-01-02', 2000, 'LAST'), ('2026-01-02', 9000, 'NAV')])
        self.assertEqual(later['Portfolio'][0]['Receivable'], 0)

    def test_c04_net_report(self):
        self.funded()
        dist = self.op('distribution', 'DIST-C', DAY, amount='15000000')
        pay_a, pay_rest = '2026-01-02', '2026-01-03'
        a = self.review(self.data('payout', 'PAY-A', pay_a, distribution=dist, interest=self.a,
                                  amount='8496000', bank='BNK-A'))
        unposted = self.report('unposted', pay_a)
        self.assertNotIn('PAY-A', [r['Source'] for r in unposted['Events']])
        self.assertEqual(unposted['Notes']['Distributions payable'], 15000000)
        self.assertEqual({r['Received'] for r in unposted['Performance']}, {0})
        self.post(a)
        self.payout(dist, self.b, 'PAY-B', pay_rest, '5449200')
        self.payout(dist, self.gp, 'PAY-G', pay_rest, '1054800')
        self.amount('final cash', self.ops(pay_rest)['cash'], 0)

        # GP contribution is included. The manager's 754,800 is not a capital return.
        ids = (self.a, self.b, self.gp)
        calls = [(START, -int(c), 'IN-'+code) for _, code, _, c in OWNERS]
        receipts = [(pay_a, 8496000, 'PAY-A'), (pay_rest, 5449200, 'PAY-B'), (pay_rest, 300000, 'PAY-G')]
        for asof, count, received, nav, due in [
                (DAY, 0, 0, 14245200, 15000000),
                (pay_a, 1, 8496000, 5749200, 6504000),
                (pay_rest, 3, 14245200, 0, 0)]:
            with self.subTest(asof=asof):
                book = self.report('distribution', asof)
                self.assertEqual(book['Notes']['Distributions payable'], due)
                self.assertEqual(book['Notes']['Cash'], due)
                self.assertEqual(book['Notes']['Available'], 0)
                self.assertCountEqual([r['Source'] for r in book['Events'] if r['Type'] == 'payout'],
                                      [r[2] for r in receipts[:count]])
                self.metric(book, 'fund', 'fund', 10000000, received, nav,
                            calls+receipts[:count]+([(asof, nav, 'NAV')] if nav else []))
                self.assertEqual(len(book['Waterfall']), 3)
                for i, key in enumerate(ids):
                    _, code, kind, principal = OWNERS[i]
                    paid = i < count
                    net = receipts[i][1]
                    self.metric(book, key, kind, int(principal), net if paid else 0,
                                0 if paid else net, [calls[i], receipts[i] if paid else (asof, net, 'NAV')])
                    row, = [r for r in book['Waterfall'] if r['Code'] == code]
                    self.assertEqual(tuple(row[k] for k in LAYERS), BASE[i])
                    self.assertEqual(row['remaining'], 0 if paid else BASE[i][-1])
                    self.assertEqual(row['carryRemaining'], 0 if paid else BASE[i][-2])

    def test_c04_fee_once(self):
        self.funded()
        plan = self.op('plan', 'PLAN-C', START, name='Synthetic audit', vendor='Vendor C',
                       start=START, end='2025-01-31', frequency='month', method='fixed', amount='1000')
        self.op('accrue', 'ACCR', '2025-01-31', plan=plan, period='2025-01-31')
        invoice = self.op('invoice', 'INV', '2025-02-01', plan=plan, amount='1000')
        self.op('pay', 'FEE', '2025-02-02', invoice=invoice, amount='1000', bank='BANK-FEE')
        for asof in ('2025-01-31', '2025-02-01', '2025-02-02'):
            state = self.ops(asof)
            self.amount(asof+' net assets', self.by_id(state, 'metrics', 'fund')['nav'], 9999000)
        # 15m less 1,000. Carry falls by 600*20% + 380*15% = 177.
        book = self.report('fee', DAY)
        fee, = book['Expenses']
        self.assertEqual([fee[k] for k in ('Accrued', 'Invoiced', 'Paid', 'Unbilled', 'Due')],
                         [1000, 1000, 1000, 0, 0])
        self.assertEqual(book['Notes']['Cash'], 14999000)
        calls = [(START, -int(c), 'IN-'+code) for _, code, _, c in OWNERS]
        self.metric(book, 'fund', 'fund', 10000000, 0, 14244377, calls+[(DAY, 14244377, 'NAV')])
        for key, owner, call, nav in zip((self.a, self.b, self.gp), OWNERS, calls, (8495520, 5448877, 299980)):
            self.metric(book, key, owner[2], int(owner[3]), 0, nav, [call, (DAY, nav, 'NAV')])

    def test_c02_backdated_overpayment(self):
        """A later paid-in-full row cannot become negative after a backdated payment."""
        self.funded(catchup='100')
        dist = self.op('distribution', 'FIRST', DAY, amount='5000000')
        last = '2026-01-03'
        self.payout(dist, self.a, 'FULL-A', last, '3000000')
        self.amount('before backdating', self.by_id(self.ops(last), 'people', self.a)['unpaid'], 0)
        # Cash is plentiful. Only the limit for this beneficiary should prevent the extra cent.
        try:
            self.payout(dist, self.a, 'BACK-A', '2026-01-02', '0.01')
        except AssertionError as exc:
            if not isinstance(exc.args[0], tuple):
                raise
            path, _, code, reason = exc.args[0]
            self.record('backdated payout', endpoint=path, status=code, reason=reason)
            self.assertIn(code, (409, 422))
            self.assertNotIn('输入格式错误', reason)
        else:
            self.report('overpayment', last)
        state = self.ops(last)
        batch = self.by_id(state, 'distributions', dist)
        person = self.by_id(state, 'people', self.a)
        row = next(r for r in batch['rows'] if r['interest'] == self.a)
        self.record('backdated balances', remaining_fen=row['remaining'], unpaid_fen=person['unpaid'],
                    paid_out_fen=person['paidOut'], flows=person['flows'], batch_remaining_fen=batch['remaining'])
        self.amount('LP A unpaid after backdating', person['unpaid'], 0)
        self.amount('LP A remaining after backdating', row['remaining'], 0)
        self.amount('LP A paid after backdating', person['paidOut'], 3000000)
        self.amount('batch remaining after backdating', batch['remaining'], 2000000)

    def test_c03_same_day_partial_exit_mark(self):
        """An approved close-of-day mark entered after the sale is for the remaining units."""
        project, _ = self.partial_exit()
        day = '2025-03-31'
        mark = self.op('mark', 'CLOSE', day, project=project, amount='9000')
        state = self.ops(day)
        position = self.by_id(state, 'projects', project)
        actual = self.by_id(state, 'metrics', project)
        event = self.by_id(state, 'records', mark)
        book = self.report('same-day', day)
        self.record('post-sale valuation', approved=event['status'], amount_fen=event['payload']['amount'],
                    position=position, metric=actual, portfolio=book['Portfolio'])
        self.assertEqual(event['status'], 'approved')
        self.assertEqual(position['units'], 6000)
        self.amount('post-sale value', position['value'], 9000)
        self.amount('post-sale NAV (9000 + 6000 receivable)', actual['nav'], 15000)
        self.metric(book, project, 'project', 10000, 0, 15000, [(START, -10000, 'BUY'), (day, 15000, 'NAV')])

    def test_c04_stepped_fee_report(self):
        """A missing second rate must not silently change expenses or the reported NAV."""
        self.funded(income=None)
        end = '2026-01-31'
        plan = self.data('plan', 'STEP-C', DAY, name='Synthetic fee', vendor='Vendor C',
                         start=DAY, end=end, frequency='month', method='rate', base='36500',
                         rate='10', step='2026-01-11')
        self.reject(plan, 422, '分段日期或费率错误')
        self.reject(dict(plan, number='BLANK-C', rate2='  '), 422, '分段日期或费率错误')
        self.assertEqual(self.ops(end)['plans'], [])
        self.amount('explicit zero second rate', self.preview(dict(plan, rate2='0'))['amount'], 100)
        approved = self.review(dict(plan, rate2='20'))
        # ACT/365 on 36,500: 10 days at 10% and 21 days at 20%.
        self.amount('two rate segments', approved['payload']['amount'], 520)
        self.op('accrue', 'STEP-ACCR', end, plan=approved['id'], period=end)
        book = self.report('step-fee', end)
        expense, = book['Expenses']
        self.assertEqual((expense['Accrued'], expense['Unbilled']), (520, 520))
        self.assertEqual(book['Notes']['Expenses due'], 520)
        calls = [(START, -int(c), 'IN-'+code) for _, code, _, c in OWNERS]
        self.metric(book, 'fund', 'fund', 10000000, 0, 9999480, calls+[(end, 9999480, 'NAV')])
