"""Synthetic, in-memory equity workpapers. No server, Office, external files or real funds."""
import base64
import io
import unittest
import zipfile
from unittest.mock import patch

from openpyxl import load_workbook

import core
import financials
import equity_compare as eq


MONTH = '2026-02'
END = '2026-02-28'


def example():
    # Integer fen. Gross 150.00, LP Carry 3.00, net 147.00, unpaid 1.25.
    capital = []
    for key, paid, gross, charge, gp_share, paid_out, unpaid in (
        ('L1', 8000, 9000, 200, 0, 500, 125), ('L2', 4000, 5000, 100, 0, 0, 0),
        ('G1', 500, 600, 0, 200, 0, 0), ('G2', 300, 400, 0, 100, 0, 0),
    ):
        capital.append(dict(id='id' + key, kind=key[0] + 'P', code=key, name='Sample ' + key,
                            paid=paid, gross=gross, net=gross-charge, paidOut=paid_out, unpaid=unpaid,
                            carryAccrued=charge, carry=charge, carryPaid=50 if key == 'G1' else 0,
                            declaredCarry=50 if key == 'L1' else 0, carryIn=gp_share))
    positions = [dict(interest='idL'+n, kind='LP', project='P1', code='L'+n,
                      gp='G'+n, bookedGP='G'+n, booked=c, carry=c) for n, c in [('1', 200), ('2', 100)]]
    performance = [dict(scope=x['kind'], id=x['id'], nav=x['net']+x['unpaid']) for x in capital]
    performance.append(dict(scope='fund', id='fund', nav=14825))
    return dict(fund='F', fundName='Synthetic Fund', month=MONTH, end=END, capital=capital,
                balance=dict(gross=15000, carryBalance=300, estimatedCarry=300, bookNet=14700,
                             net=14700, adjustment=0), performance=performance,
                carryDetail=dict(positions=positions), blockers=[], lock=dict(cutoff=END),
                evidence=[dict(id='X', number='J1', seq=1, version=2, sha='c'*64)], signature='a'*64)


def pack(wb):
    stream = io.BytesIO()
    wb.save(stream)
    return stream.getvalue()


def upload(blob):
    return dict(filename='synthetic.xlsx', file=base64.b64encode(blob).decode('ascii'))


def fill(wb, with_source=True):
    for row in wb['Equity'].iter_rows(min_row=2):
        if row[5].value is not None:
            row[6].value = row[5].value
            if with_source:
                row[7].value = 'Ref!B'+str(row[6].row)
    return wb


def cells(wb, key, metric):
    return next(row for row in wb['Equity'].iter_rows(min_row=2)
                if (row[8].value, row[3].value) == (key, metric))


def item(preview, key, metric):
    return next(r for r in preview['rows'] if r['key'] == key and r['metric'] == metric)


def repack(blob, change):
    with zipfile.ZipFile(io.BytesIO(blob)) as src:
        parts = {key: src.read(key) for key in src.namelist()}
    change(parts)
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as dst:
        for key, value in parts.items():
            dst.writestr(key, value)
    return out.getvalue()


class Equity(unittest.TestCase):
    def setUp(self):
        db = self.db = core.connect(':memory:')
        self.addCleanup(db.close)
        core.init(db)
        db.executescript("""
            insert into funds values ('F','Synthetic Fund'),('B','Synthetic Second');
            insert into users(id,name,admin) values ('p','Maker',0),('v','Checker',0),
                ('r','Reader',0),('i','IR',0),('a','Admin',1);
            insert into grants values ('p','F','prepare'),('v','F','review'),('r','F','read'),
                ('i','F','ir'),('p','B','prepare');
        """)
        self.state = example()
        self.mock = patch.object(financials, 'financials', return_value=self.state)
        self.calc = self.mock.start()
        self.addCleanup(self.mock.stop)

    def call(self, path='equity_preview', who='p', role='prepare', f='F', **data):
        request = dict({'month': MONTH, 'fund': f, 'asUser': who}, **data)
        return eq.handle(self.db, dict(id=who, admin=who == 'a'), role, f, path, request)

    def template(self):
        raw, name = self.call('equity_template')
        self.assertTrue(name.endswith('.xlsx'))
        return load_workbook(io.BytesIO(raw))

    def preview(self, wb):
        return self.call(**upload(pack(wb)))

    def rejected(self, status, *args, **kw):
        with self.assertRaises(core.Error) as err:
            self.call(*args, **kw)
        self.assertEqual(err.exception.status, status, str(err.exception))

    def test_template_blank_no_false_pass(self):
        wb = self.template()
        self.assertEqual(wb.sheetnames, ['Equity', 'Guide'])
        rows = list(wb['Equity'].iter_rows(min_row=2, values_only=True))
        self.assertTrue(all(r[6:8] == (None, None) for r in rows))
        self.assertTrue(all(r[9:12] == ('F', MONTH, END) and r[13] == 'a'*64 for r in rows))
        self.assertFalse(any(c.data_type == 'f' for ws in wb for row in ws for c in row))
        before = self.db.total_changes
        blank = self.preview(wb)
        self.assertEqual(self.db.total_changes, before)
        self.assertFalse(blank['allMatch'])
        self.assertEqual(blank['counts']['match'], 0)
        self.assertEqual(item(blank, 'idL1', 'carryIn')['status'], 'not_applicable')
        self.assertEqual(item(blank, 'idL2', 'paidOut')['status'], 'missing')
        copied = self.preview(fill(wb, False))
        self.assertFalse(copied['allMatch'])
        self.assertEqual(item(copied, 'idL2', 'paidOut')['status'], 'no_basis')
        self.assertEqual(copied['counts']['match'], 0)

    def test_money_basis_and_independent_totals(self):
        out = self.preview(fill(self.template()))
        self.assertTrue(out['allMatch'])
        expected = {
            'idL1': dict(paid=8000, distributed=625, paidOut=500, unpaid=125, carryAccrued=200,
                         declaredCarry=50, carry=200, net=8800, nav=8925),
            'idG1': dict(net=600, carryIn=200, gpAccrued=200, carryPaid=50),
            'idG2': dict(net=400, carryIn=100, gpAccrued=100),
            '@LP': dict(paid=12000, net=13700), '@GP': dict(paid=800, net=1000, carryIn=300),
            '@total': dict(paid=12800, distributed=625, net=14700, nav=14825, carryIn=300),
            '@fund': dict(gross=15000, carryBalance=300, estimatedCarry=300, adjustment=0,
                          net=14700, nav=14825, bookNet=14700),
        }
        for key, metrics in expected.items():
            for k, v in metrics.items():
                actual = item(out, key, k)
                self.assertEqual([actual[t] for t in ('running', 'external', 'delta', 'status')],
                                 [v, v, 0, 'match'], (key, k))
        self.assertEqual(item(out, 'idL2', 'paidOut')['external'], 0)
        self.assertEqual(item(out, 'idG1', 'carryAccrued')['status'], 'not_applicable')

    def test_gp_offsets_and_independent_total(self):
        wb = fill(self.template())
        cells(wb, 'idG1', 'carryIn')[6].value = 2.01
        cells(wb, 'idG2', 'carryIn')[6].value = '0.99'
        cells(wb, '@total', 'paid')[6].value = '127.99'
        out = self.preview(wb)
        self.assertFalse(out['allMatch'])
        self.assertEqual(out['counts']['difference'], 3)
        self.assertEqual([item(out, k, 'carryIn')['delta'] for k in ['idG1', 'idG2', '@GP']], [-1, 1, 0])
        self.assertEqual(item(out, '@total', 'paid')['delta'], 1)
        self.assertTrue(any(a['side'] == 'external' and a['delta'] == 1 for a in out['checks']))

    def test_missing_and_unknown_are_not_zero(self):
        del self.state['carryDetail']
        del self.state['capital'][0]['paidOut']
        self.state['balance']['net'] = None
        self.state['performance'] = []
        wb = fill(self.template())
        cells(wb, 'idG1', 'gpAccrued')[6].value = 0
        cells(wb, 'idL1', 'carryIn')[6].value = 0
        wb['Equity'].delete_rows(cells(wb, 'idG2', 'net')[0].row)
        out = self.preview(wb)
        self.assertFalse(out['allMatch'])
        for key, k in [('idG1', 'gpAccrued'), ('idL1', 'distributed'), ('@total', 'paidOut'),
                       ('@fund', 'net'), ('@fund', 'nav'), ('idL2', 'nav')]:
            r = item(out, key, k)
            self.assertEqual((r['status'], r['running'], r['delta']), ('no_basis', None, None))
        self.assertEqual(item(out, 'idG2', 'net')['status'], 'missing')
        self.assertIsNone(item(out, 'idG2', 'net')['row'])
        self.assertEqual(item(out, 'idL1', 'carryIn')['status'], 'difference')

    def test_blockers_and_broken_internal_ties(self):
        self.state['blockers'] = ['Period open / 该期间尚未锁账']
        self.state['lock'] = None
        first = self.preview(fill(self.template()))
        self.assertFalse(first['allMatch'])
        self.assertEqual(first['blockers'], self.state['blockers'])
        self.state = self.calc.return_value = example()
        self.state['balance']['net'] -= 1
        bad = self.preview(fill(self.template()))
        self.assertFalse(bad['allMatch'])
        self.assertTrue(any(c['side'] == 'running' and c['delta'] == 1 for c in bad['checks']))

    def test_keys_and_signed_columns(self):
        base = pack(fill(self.template()))
        wb = load_workbook(io.BytesIO(base))
        sheet = wb['Equity']
        a, b = tuple(sheet[2]), tuple(sheet[3])
        for x, y in zip(a, b):
            x.value, y.value = y.value, x.value
        self.assertTrue(self.preview(wb)['allMatch'])
        sheet.append([c.value for c in sheet[2]])
        self.rejected(422, **upload(pack(wb)))
        for col, value in [('A', 'GP'), ('B', 'other'), ('C', 'other'), ('D', 'alien'), ('E', 'other'),
                           ('F', 1234), ('I', 'unknown'), ('J', 'B'), ('K', '2026-01'), ('L', '2026-02-27'),
                           ('M', 'changed'), ('N', 'd'*64), ('O', 'Other')]:
            with self.subTest(col=col):
                wb = load_workbook(io.BytesIO(base))
                wb['Equity'][col+'2'] = value
                with self.assertRaises(core.Error):
                    self.preview(wb)
        self.state['capital'][1]['code'] = 'L1'
        self.rejected(409, 'equity_template')
        self.state['capital'][1]['code'] = 'L2'
        self.state['capital'][1]['id'] = 'idL1'
        self.rejected(409, 'equity_template')

    def test_current_period_and_export_signature(self):
        wb = fill(self.template())
        body = upload(pack(wb))
        sig = self.call(**body)['signature']
        self.rejected(409, 'equity_book', **body)
        self.rejected(409, 'equity_book', signature='f'*64, **body)
        self.rejected(422, month='2026-13', **body)
        cells(wb, 'idL1', 'net')[7].value = 'New ref'
        self.rejected(409, 'equity_book', signature=sig, **upload(pack(wb)))
        self.state['signature'] = 'b'*64
        self.rejected(409, **body)
        self.rejected(409, 'equity_book', signature=sig, **body)
        self.state.update(month='2026-01', end='2026-01-31')
        self.rejected(409, month='2026-01', **body)
        self.state.update(fund='B', month=MONTH, end=END)
        self.rejected(409, f='B', **body)
        self.assertEqual(self.db.execute('select count(*) from audit').fetchone()[0], 1)

    def test_decimal_serializer_and_subcent(self):
        wb = fill(self.template())
        line = cells(wb, 'idL1', 'net')
        for n in [88.01, -88.01, 0.29, 10000000.01, 1234567890123.45]:
            line[6].value = n
            out = self.preview(wb)
            self.assertEqual(item(out, 'idL1', 'net')['external'], round(n*100))
        for n in [0.009, 88.0101, '88.01000000000001', 1234567890.001]:
            line[6].value = n
            self.rejected(422, **upload(pack(wb)))

    def test_invalid_xlsx(self):
        from datetime import date
        raw = pack(self.template())
        for value in [True, date(2026, 2, 28), 'NaN', 'Inf', '0.001', 0.001, '1,234.00', '#N/A',
                      '1e3', 10**15, '=F2', ' =F2', '1%']:
            with self.subTest(value=value):
                wb = load_workbook(io.BytesIO(raw))
                wb['Equity']['G2'] = value
                self.rejected(422, **upload(pack(wb)))
        for alter in [
            lambda w: w['Equity'].__setitem__('H2', '=F2'),
            lambda w: w['Guide'].__setitem__('A1', '=1+1'),
            lambda w: w.create_sheet('Extra'),
            lambda w: setattr(w['Guide'], 'sheet_state', 'hidden'),
            lambda w: setattr(w['Equity']['H2'], 'hyperlink', 'https://example.invalid/'),
            lambda w: w['Equity'].__setitem__('XFD1', 'more'),
            lambda w: w['Equity'].__setitem__('A1000000', 'more'),
            lambda w: w['Equity'].merge_cells('G2:H2'),
        ]:
            wb = load_workbook(io.BytesIO(raw))
            alter(wb)
            self.rejected(422, **upload(pack(wb)))
        for name in ['xl/vbaProject.bin', 'xl/externalLinks/externalLink1.xml', '../odd.xml',
                     'xl/embeddings/object.bin', 'xl/calcChain.xml']:
            self.rejected(422, **upload(repack(raw, lambda p: p.update({name: b'bad'}))))
        sheet = 'xl/worksheets/sheet1.xml'
        def cached(p):
            p[sheet] = p[sheet].replace(b'<v>80</v>', b'<f>40+40</f><v>80</v>', 1)
            self.assertIn(b'<f>', p[sheet])
        self.rejected(422, **upload(repack(raw, cached)))
        self.rejected(422, **upload(b'PK-broken'))
        self.rejected(422, file='??', filename='a.xlsx')
        for name in ['a.xlsm', 'a.xls', '../a.xlsx', 'C:\\a.xlsx']:
            self.rejected(422, file=upload(raw)['file'], filename=name)

    def test_roles_and_scopes_before_calculation(self):
        db = self.db
        for path in ('equity_template', 'equity_preview', 'equity_book'):
            for who, role in [('r', 'read'), ('r', 'prepare'), ('v', 'prepare'), ('a', 'prepare'),
                              ('i', 'ir'), ('p', 'read'), ('nobody', 'review')]:
                self.rejected(403, path, who=who, role=role)
            self.rejected(403, path, who='v', role='review', f='B')
            self.rejected(409, path, asUser='other')
            self.rejected(409, path, fund='other')
        db.execute("insert into duties(id,fund,uid,role,scope,start,end) values "
                   "('D','F','r','review','ledger','2020-01-01','2099-12-31')")
        db.execute("insert into role_choices values (?,'F','r','D')", (core.digest(b'test'),))
        duty = dict(who='r', role='review', asDuty='D', _session='test')
        for path in ('equity_template', 'equity_preview', 'equity_book'):
            self.rejected(403, path, **duty)
        self.calc.assert_not_called()
        db.execute("update duties set scope='reporting'")
        raw, _ = self.call('equity_template', **duty)
        out = self.call(**duty, **upload(raw))
        db.execute("update duties set revoked='yes'")
        self.rejected(403, 'equity_book', signature=out['signature'], **duty, **upload(raw))
        db.execute("update users set active=0 where id='p'")
        self.rejected(403, 'equity_template')
        self.rejected(404, 'equity_approve', who='v', role='review')

    def test_export_reloads_and_only_audit_is_written(self):
        self.state['capital'][0]['name'] = '=LITERAL'
        before = self.db.total_changes
        wb = self.template()
        self.assertEqual(wb['Equity']['C2'].value, '=LITERAL')
        fill(wb)
        row = cells(wb, 'idL1', 'net')
        row[6].value, row[7].value = 88.01, 'Ref-99!C14'
        blob = pack(wb)
        out = self.call(**upload(blob))
        book, name = self.call('equity_book', who='v', role='review', signature=out['signature'], **upload(blob))
        self.assertTrue(name.endswith('.xlsx'))
        self.assertEqual(self.db.total_changes - before, 2)
        audit = core.many(self.db, 'select * from audit order by seq')
        self.assertEqual([a['actor'] for a in audit], ['p', 'v'])
        self.assertIn(core.digest(book), audit[1]['note'])
        self.assertNotIn('Ref-99', str(audit))
        result = load_workbook(io.BytesIO(book))
        self.assertTrue({'Summary', 'Differences', 'Sources', 'Checks'} <= set(result.sheetnames))
        for title in ['Differences', 'Sources']:
            text = str(list(result[title].values))
            for token in ['Ref-99!C14', 'idL1', 'capital.net', 'Equity!G'+str(row[6].row)]:
                self.assertIn(token, text)
        self.assertIn(core.digest(blob), str(list(result['Summary'].values)))
        self.assertIn(out['signature'], str(list(result['Summary'].values)))
        self.assertFalse(any(c.data_type == 'f' or c.hyperlink for ws in result for r in ws for c in r))
        self.rejected(422, **upload(book))

    def test_nav_bridges_are_independent_of_external_matches(self):
        self.state['balance'].update(net=14699, bookNet=14701, adjustment=1)
        out = self.preview(fill(self.template()))
        self.assertEqual(out['counts']['difference'], 0)
        self.assertFalse(out['allMatch'])
        for side in ['running', 'external']:
            failed = {x['formula']: x['delta'] for x in out['checks'] if x['side'] == side}
            self.assertEqual(failed['gross - estimatedCarry / net'], 1)
            self.assertEqual(failed['gross - carryBalance / bookNet'], -1)
            self.assertEqual(failed['estimatedCarry - carryBalance / adjustment'], -1)

    def test_stored_bulk_template_and_size_limit(self):
        self.state['capital'] = [dict(r, id=r['id']+str(i), code=r['code']+str(i))
                                 for i in range(10) for r in self.state['capital']]
        self.state.pop('carryDetail')
        raw, _ = self.call('equity_template')
        buf = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(raw)) as src, zipfile.ZipFile(buf, 'w', zipfile.ZIP_STORED) as dst:
            for key in src.namelist():
                dst.writestr(key, src.read(key))
        body = upload(buf.getvalue())
        self.assertGreater(len(body['file']), 500000)
        out = self.call(**body)
        self.assertEqual(len(out['rows']), 560)
        self.assertFalse(out['allMatch'])
        self.assertEqual(out['counts']['match'], 0)
        self.rejected(422, filename='synthetic.xlsx', file='A'*(4*((10_000_000+2)//3)+1))

    def test_excel_metadata_is_ignored_but_formulas_are_not(self):
        raw = pack(fill(self.template()))
        def metadata(parts, extra=b''):
            key = 'xl/workbook.xml'
            marker = (b'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
                      b'<mc:Choice Requires="x15" xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main">'
                      b'<x15ac:absPath xmlns:x15ac="http://schemas.microsoft.com/office/spreadsheetml/2010/11/ac" '
                      b'url="synthetic-workpaper-directory"/>' + extra + b'</mc:Choice></mc:AlternateContent>')
            parts[key] = parts[key].replace(b'<sheets>', marker+b'<sheets>')
            self.assertIn(marker, parts[key])
        body = upload(repack(raw, metadata))
        out = self.call(**body)
        self.assertTrue(out['allMatch'])
        self.assertNotIn('synthetic-workpaper-directory', str(out))
        data, _ = self.call('equity_book', signature=out['signature'], **body)
        with zipfile.ZipFile(io.BytesIO(data)) as result:
            self.assertFalse(any(b'synthetic-workpaper-directory' in result.read(f) for f in result.namelist()))
        self.rejected(422, **upload(repack(raw, lambda p: metadata(p, b'<f>1+1</f>'))))

    def test_nonzero_carry_without_beneficiary_cannot_pass(self):
        self.state['capital'] = self.state['capital'][:2]
        self.state['performance'] = self.state['performance'][:2] + [dict(scope='fund',id='fund',nav=13825)]
        self.state['balance'].update(gross=14000, net=13700, bookNet=13700)
        out = self.preview(fill(self.template()))
        self.assertFalse(out['allMatch'])
        self.assertTrue(any('GP' in issue for issue in out['blockers']))

    def test_source_and_gp_basis(self):
        wb = fill(self.template())
        row = cells(wb, 'idL1', 'paid')
        for invalid in ['—', 'n/a', '无依据', '待补', 'capital.paid', 'Equity!$F$2']:
            row[7].value = invalid
            out = self.preview(wb)
            self.assertFalse(out['allMatch'])
            self.assertEqual(item(out, 'idL1', 'paid')['reason'], 'no_source')
        self.state['carryDetail']['positions'][0]['bookedGP'] = ''
        out = self.preview(fill(self.template()))
        self.assertEqual(item(out, 'idG1', 'gpAccrued')['status'], 'no_basis')
        self.assertEqual(item(out, 'idG1', 'carryIn')['running'], 200)
        self.assertFalse(out['allMatch'])
        self.state['carryDetail']['positions'][0]['bookedGP'] = 'G2'
        out = self.preview(fill(self.template()))
        self.assertFalse(out['allMatch'])
        self.assertTrue(any(x['side'] == 'running' and x['key'] == 'idG1' for x in out['checks']))

    def test_xml_types_and_shared_strings(self):
        wb = fill(self.template())
        row = cells(wb, 'idL1', 'paid')
        row[6].number_format = '0.00%'
        self.rejected(422, **upload(pack(wb)))
        row[6].number_format = '0.00'
        raw = pack(wb)
        key = 'xl/worksheets/sheet1.xml'
        def duplicate_cell(parts):
            parts[key] = parts[key].replace(b'r="H2"', b'r="G2"', 1)
        self.rejected(422, **upload(repack(raw, duplicate_cell)))
        def shared(parts):
            from lxml import etree
            ns = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
            tree = etree.fromstring(parts[key])
            cell = tree.find('.//'+ns+'c[@r="H2"]')
            cell.set('t', 's')
            cell.remove(cell.find(ns+'is'))
            etree.SubElement(cell, ns+'v').text = '0'
            parts[key] = etree.tostring(tree)
            parts['xl/sharedStrings.xml'] = (
                b'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                b'count="1" uniqueCount="1"><si><t>Synth!B1</t></si></sst>')
            types = '[Content_Types].xml'
            parts[types] = parts[types].replace(b'</Types>', b'<Override PartName="/xl/sharedStrings.xml" '
                b'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>')
            rel = 'xl/_rels/workbook.xml.rels'
            parts[rel] = parts[rel].replace(b'</Relationships>', b'<Relationship Id="rId51" '
                b'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" '
                b'Target="sharedStrings.xml"/></Relationships>')
        out = self.call(**upload(repack(raw, shared)))
        self.assertTrue(out['allMatch'])
        self.assertEqual(item(out, 'idL1', 'paid')['source'], 'Synth!B1')

    def test_live_calculation_closed_synthetic_month(self):
        self.mock.stop()
        db = self.db
        # One funded LP, a zero-capital GP, simple interest income and a 10% Carry.
        def seed(key, kind, payload, seq=None):
            db.execute("insert into actions(id,fund,kind,number,payload,creator,status,dt) "
                       "values (?,'F',?,?,?,'p','approved','seed')", (key, kind, key, core.encode(payload)))
            if seq:
                snap = core.encode(dict(lines=payload['lines'], kind=kind, source=key, memo='Synthetic'))
                db.execute("insert into postings values (?,'F',?,?,'p','seed',?)", (key, seq, END, snap))

        def lines(n, debit, credit):
            return [dict(account=name, amount_cents=n, dr_cr=side, currency='CNY')
                    for side, name in [('D', debit), ('C', credit)]]

        for role in ['LP', 'GP']:
            seed(role, 'interest', dict(code=role+'01', name='Sample '+role, kind=role,
                                        effective='2026-01-01', commit=10000, rate=0))
        terms = dict(gp='GP', carry=1000, hurdle=0, catchup=0, tierMetric='moic',
                     tiers=[dict(at=20000, rate=2000)])
        seed('T', 'op', dict(day=END, amount=0, type='terms', data=dict(interest='LP'), terms=terms, lines=[]))
        seed('C', 'capital', dict(rows=[dict(interest='LP', investment=10000, fee=0)]))
        seed('J', 'journal', dict(interest='LP', amount=10000, day=END, capital='C', call='C',
                                  lines=lines(10000, '银行存款', '实收资本')), 1)
        seed('I', 'manual', dict(day=END, lines=lines(2000, '银行存款', '利息收入')), 2)
        charge = dict(interest='LP', code='LP01', gp='GP', delta=200, prior=0, target=200, terms='T')
        seed('A', 'op', dict(day=END, type='carry_accrual', data={}, amount=200, rows=[charge],
                             lines=lines(200, '业绩报酬费用', '预提业绩报酬')), 3)
        db.execute("insert into periods values ('F',?,'v','seed','synthetic','{}')", (END,))
        wb = self.template()
        payload = upload(pack(fill(wb)))
        start = db.total_changes
        out = self.call(**payload)
        self.assertEqual(db.total_changes, start)
        self.assertTrue(out['allMatch'], (out['counts'], out['checks'], out['blockers']))
        for key, metric, n in [('LP', 'paid', 10000), ('LP', 'carry', 200), ('GP', 'net', 0),
                               ('GP', 'gpAccrued', 200), ('GP', 'carryIn', 200), ('@fund', 'net', 11800)]:
            self.assertEqual(item(out, key, metric)['running'], n)
        data, _ = self.call('equity_book', signature=out['signature'], **payload)
        book = load_workbook(io.BytesIO(data))
        self.assertEqual(book['Differences'].max_row, 1)
        self.assertIn('LP01', str(list(book['GP attribution'].values)))
        self.assertIn('GP01', str(list(book['GP attribution'].values)))
        self.assertEqual(book['Evidence'].max_row, 4)
        self.assertEqual(db.total_changes-start, 1)

    def test_real_financials_with_synthetic_only(self):
        self.mock.stop()
        empty = self.preview(self.template())
        self.assertFalse(empty['allMatch'])
        self.assertTrue(empty['blockers'])
        # Seed rows only. No business action, approval or posting API is invoked.
        db = self.db
        def action(key, kind, payload):
            db.execute("insert into actions(id,fund,kind,number,payload,creator,status,dt) "
                       "values (?,'F',?,?,?,'p','approved','seed')", (key, kind, key, core.encode(payload)))
        action('S1', 'interest', dict(code='S1', name='Test GP', kind='GP', effective='2026-01-01',
                                      commit=12345, rate=0))
        action('SC', 'capital', dict(rows=[dict(interest='S1', investment=12345, fee=0)]))
        lines = [dict(account=name, amount_cents=12345, dr_cr=side, currency='CNY')
                 for side, name in [('D', '银行存款'), ('C', '实收资本')]]
        action('SJ', 'journal', dict(interest='S1', amount=12345, day=END, capital='SC', call='SC', lines=lines))
        snapshot = core.encode(dict(lines=lines, kind='journal', source='SJ', memo='Seed'))
        db.execute("insert into postings values ('SJ','F',1,?,'p','seed',?)", (END, snapshot))
        wb = self.template()
        before = db.total_changes
        out = self.preview(fill(wb))
        self.assertEqual(db.total_changes, before)
        self.assertEqual(item(out, 'S1', 'paid')['running'], 12345)
        self.assertEqual(item(out, '@fund', 'net')['running'], 12345)
        self.assertEqual(item(out, 'S1', 'gpAccrued')['status'], 'no_basis')
        self.assertFalse(out['allMatch'])
        self.rejected(409, month='2026-01', **upload(pack(wb)))


if __name__ == '__main__':
    unittest.main()
