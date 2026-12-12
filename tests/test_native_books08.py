"""Synthetic-only checks. No server, file database, Office or network."""
import io
import json
from pathlib import Path
import subprocess
import unittest
import zipfile
from copy import deepcopy

from openpyxl import load_workbook
import core
import je_workspace
import native_books as nb

ROOT = Path(__file__).resolve().parents[1]
JAN, END = '2026-01-01', '2026-01-31'
KEYS = ('code', 'opening', 'debit', 'credit', 'closing')


def pair(usd=125, native=975, currency='HKD', reverse=False):
    return [dict(code=code, dr_cr=side, amount_cents=native, usd_cents=usd,
                 currency=currency, desc='=2+2', project='@test')
            for code, side in zip(('001', 200), 'CD' if reverse else 'DC')]


def voucher(ident=11, date=JAN, **kwargs):
    return dict(book_id='A', entity='Synthetic', id=ident, no='J'+str(ident),
                date=date, lines=pair(), **kwargs)


def sample():
    basis = dict(status='verified', date='2025-12-31', reference_date=END,
                 archive_mode='source_final', archive_period=dict(start=JAN, end=END),
                 source_id='a'*64, sheet_name='TB', file_name='synth.xlsx',
                 rows=[dict(code=code, name=name, cents=opening, reference=closing,
                            source='=1+1', original_row=i, original_file='a.xlsx',
                            original_sheet='Base', original_sha256='b'*64)
                       for i, (code, name, opening, closing) in enumerate([
                           ('001', '+cash', 1000, 1100), ('200', '-capital', -1000, -1100),
                           ('300', 'unused', 0, 0)], 5)])
    v = voucher(historical_import=dict(original_file='history.xlsx', original_sheet='JE',
                                      original_sha256='c'*64, source_rows=[2, 3]))
    for i, line in enumerate(v['lines']):
        line.update(historical_value_date='2026-01-18', historical_source_row=8+i,
                    historical_original_number='raw-1')
    other = dict(v, book_id='B', entity='Synthetic B', no='other-only')
    inv = dict(key='key1', date='2026-01-15', lines=pair(25, 20, 'EUR', True))
    later = voucher(22, '2026-02-01', entry_mode='manual', manual_reason='test reason',
                    description='Balance adjustment / 001 / 2026-02-01')
    later['lines'] = pair(10, 10, 'USD')
    return dict(_rev=4, stores=dict(
        books=[dict(id='A', name='Synthetic'), dict(id='B', name='Synthetic B')],
        coa=[dict(book_id='A', code=x['code'], name=x['name']) for x in basis['rows']],
        vouchers=[voucher(99, '2026-03-01'), later, other, v],
        meta=[dict(id=1, key='historical_opening_tb', book_id='A', value=basis),
              dict(id=9, key='inv.journal', book_id='A', value=inv),
              dict(id=10, key='inv.event', book_id='A',
                   value=dict(key='key1', raw=dict(Original_File='inv.xlsx', Original_Row=45))),
              dict(id=11, key='inv.event', book_id='A', value=dict(key='unposted', date=END))],
        sources=[], flows=[]))


def by_code(report, code='001'):
    return next(x for x in report['rows'] if x['code'] == code)


def compare_js(case, data, start, end):
    # Run the in-repository JE 0092 functions, independent of the Python logic.
    script = r"""
const fs=require('node:fs'),src=fs.readFileSync('app/engines/je92/engine.js','utf8');
const lo=src.indexOf('function fullTrialBalance('), hi=src.indexOf('function fullTrialBalanceWorkbook(',lo);
if(lo<0||hi<=lo)throw Error('JE 0092 TB functions missing');
const E={validDate:d=>new Date(d).toISOString().slice(0,10)===d};
const R=Function('E',src.slice(lo,hi)+';return {fullTrialBalance,storedTBOpening}')(E);
const [s,from,end]=JSON.parse(fs.readFileSync(0,'utf8'));
const book=s.books[0],own=x=>x.book_id===book.id,m=s.meta.filter(own);
const stored=m.find(r=>r.key==='historical_opening_tb').value;
const opening=R.storedTBOpening(stored,new Date(Date.parse(from)-86400000).toISOString().slice(0,10),end);
const vs=s.vouchers.filter(own).concat(m.filter(x=>x.key==='inv.journal').map(x=>({...x.value,entity:book.name})));
console.log(JSON.stringify(R.fullTrialBalance(book.name,from,end,opening,vs).rows));
"""
    raw = subprocess.run([str(ROOT/'runtime'/'je-node.exe'), '-e', script], cwd=ROOT, check=True,
                         input=json.dumps([data['stores'], start, end]).encode(), capture_output=True,
                         timeout=15).stdout
    result = nb.trial(data, 'A', start, end)
    values = lambda rows: sorted(tuple(x[k] for k in KEYS) for x in rows)
    case.assertEqual(values(json.loads(raw)), values(result['rows']))
    return result


class Trial(unittest.TestCase):
    def setUp(self):
        self.data = sample()
        self.s = self.data['stores']
        self.base = self.s['meta'][0]['value']

    def trial(self, start=JAN, end=END):
        return nb.trial(self.data, 'A', start, end)

    def test_full_trial_exact_and_pure(self):
        before = deepcopy(self.data)
        r = compare_js(self, self.data, JAN, END)
        self.assertEqual(self.data, before)
        self.assertEqual(self.trial(), r)
        self.assertEqual([tuple(x[k] for k in KEYS) for x in r['rows']],
                         [('001', 1000, 125, 25, 1100), ('200', -1000, 25, 125, -1100),
                          ('300', 0, 0, 0, 0)])
        self.assertEqual([x['balance'] for x in r['entries']], [1125, -1125, 1100, -1100])
        self.assertEqual(r['totals']['debit'], 150)
        self.assertTrue(r['balanced'])
        self.assertEqual(by_code(r)['difference'], 0)
        self.assertNotIn('other-only', json.dumps(r))
        self.assertIn('history.xlsx', r['entries'][0]['source'])
        self.assertIn('8', r['entries'][0]['source'])
        self.assertIn('inv.xlsx', r['entries'][2]['source'])
        self.assertEqual(r['entries'][2]['recordId'], 'investment:key1')
        self.assertEqual(r['entries'][0]['value_date'], '2026-01-18')

    def test_period_boundary_and_roll_forward(self):
        r = self.trial('2026-01-15')
        self.assertEqual(len(r['carry']), 2)
        self.assertEqual([x['date'] for x in r['entries']], ['2026-01-15']*2)
        self.assertEqual(by_code(r)['opening'], 1125)
        self.assertEqual(by_code(r)['closing'], 1100)
        self.assertEqual(by_code(r)['difference'], 0)
        r = compare_js(self, self.data, '2026-02-01', '2026-02-28')
        self.assertEqual(r['basis']['kind'], 'source_final')
        self.assertFalse(r['carry'])
        self.assertEqual(by_code(r)['opening'], 1100)
        self.assertIsNone(by_code(r)['reference'])
        self.assertIn('adjustment', r['entries'][0]['flags'])
        r = self.trial('2026-02-02', '2026-02-28')
        self.assertEqual(by_code(r)['opening'], 1110)
        self.assertFalse(r['entries'])
        r = compare_js(self, self.data, JAN, '2026-02-28')
        self.assertEqual(by_code(r)['closing'], 1110)
        self.assertIsNone(by_code(r)['reference'])

    def test_locked_prior_tb(self):
        self.data['_book_locks'] = {'A': dict(cutoff='2026-02-15', revision=4,
            tb_ending=[dict(code='001', cents=1500), dict(code='200', cents=-1500)])}
        r = self.trial('2026-02-20', '2026-03-01')
        self.assertEqual(r['basis']['kind'], 'previous_seal')
        self.assertEqual(by_code(r)['closing'], 1625)
        self.assertEqual(by_code(self.trial())['closing'], 1100)

    def test_missing_basis_is_activity_only(self):
        for value in ('draft', 'verified'):
            self.base.update(status=value, date='2026-01-02')
            r = self.trial()
            self.assertIsNone(r['balanced'])
            self.assertIsNone(by_code(r)['opening'])
            self.assertIsNone(by_code(r)['closing'])
            self.assertIsNone(r['entries'][0]['balance'])
            self.assertEqual(by_code(r)['debit'], 125)
            self.assertEqual(r['basis']['kind'], 'unavailable')
        self.s['meta'] = []
        self.assertIsNone(self.trial()['totals']['closing'])

    def test_reference_gap_and_zero(self):
        self.base['rows'][0]['reference'] = None
        r = self.trial()
        self.assertIsNone(by_code(r)['difference'])
        self.assertIn('missing_reference', by_code(r)['flags'])
        self.assertEqual(by_code(r, '300')['difference'], 0)
        self.base['rows'][0]['reference'] = 1099
        self.assertEqual(by_code(self.trial())['difference'], 1)
        self.s['vouchers'][-1]['lines'][0]['code'] = '00*?~'
        r = compare_js(self, self.data, JAN, END)
        x = by_code(r, '00*?~')
        self.assertIsNone(x['reference'])
        self.assertIn('outside_opening', x['flags'])
        self.assertIn('missing_reference', x['flags'])
        self.assertIn('missing_chart', x['flags'])

    def test_native_separation_missing_and_split(self):
        a, b = self.s['vouchers'][-1]['lines']
        a.update(historical_native_missing=True, amount_cents=0)
        b.update(historical_report_only=True, amount_cents=0)
        self.s['vouchers'].append(voucher(100, '2026-01-28'))
        self.s['vouchers'][-1]['lines'][0]['historical_native_negative'] = True
        r = self.trial()
        for entry in r['entries'][:2]:
            self.assertIsNone(entry['amount_cents'])
            self.assertIn('missing_native', entry['flags'])
        self.assertIn('report_only', r['entries'][1]['flags'])
        self.assertIn('split_native', r['entries'][-2]['flags'])
        self.assertIsNone(r['entries'][-2]['native_running'])
        n = {(x['code'], x['currency']): x for x in r['native']}
        self.assertIsNone(n['001', 'HKD']['debit'])
        self.assertIsNone(n['001', 'HKD']['net'])
        self.assertEqual(n['001', 'EUR']['net'], -20)
        self.assertEqual(n['001', 'EUR']['credit'], 20)
        self.assertIsNone(n['001', 'EUR']['opening'])
        self.assertEqual(by_code(r)['closing'], 1225)
        self.assertTrue(r['balanced'])

    def test_unknown_currency_and_true_zero(self):
        a, b = self.s['vouchers'][-1]['lines']
        a['amount_cents'] = 0
        b.pop('currency')
        r = self.trial()
        self.assertEqual(r['entries'][0]['amount_cents'], 0)
        self.assertIn('missing_currency', r['entries'][1]['flags'])
        self.assertIsNone(r['entries'][1]['native_running'])
        self.assertNotIn('USD', [x['currency'] for x in r['native']])
        a.pop('amount_cents')
        self.assertIsNone(self.trial()['entries'][0]['amount_cents'])

    def test_unbalanced_even_if_other_entry_offsets_it(self):
        self.s['vouchers'][-1]['lines'][0]['usd_cents'] += 1
        self.s['meta'][1]['value']['lines'][0]['usd_cents'] += 1
        r = self.trial()
        self.assertEqual(r['totals']['closing'], 0)
        self.assertFalse(r['balanced'])
        self.assertEqual(sum(x['kind']=='unbalanced_usd' for x in r['issues']), 2)
        self.assertFalse(self.trial('2026-01-15')['balanced'])
        self.base['rows'][0]['cents'] += 1
        self.assertIn('unbalanced_opening', [x['kind'] for x in self.trial()['issues']])

    def test_currency_balance_not_mixed(self):
        v = self.s['meta'][1]['value']
        v['lines'][0]['amount_cents'] += 1
        self.assertIn('unbalanced_native', [x['kind'] for x in self.trial()['issues']])
        v['lines'][0]['currency'] = 'GBP'
        self.assertNotIn('unbalanced_native', [x['kind'] for x in self.trial()['issues']])
        self.assertTrue(self.trial()['balanced'])

    def test_duplicate_identity_and_period(self):
        self.s['vouchers'].append(deepcopy(self.s['vouchers'][-1]))
        self.assertEqual(len(self.trial()['entries']), 4)
        self.s['vouchers'][-1]['lines'][0]['usd_cents'] = 999
        with self.assertRaises(core.Error):
            self.trial()
        for dates in [('2026-02-29', END), (END, JAN), ('2026-1-1', END), (None, END)]:
            with self.assertRaises(core.Error):
                nb.trial(sample(), 'A', *dates)
        with self.assertRaises(core.Error):
            nb.trial(sample(), 'B-missing', JAN, END)

    def test_incomplete_final_and_missing_native_coverage(self):
        self.base['rows'][0]['reference'] = None
        r = self.trial('2026-02-01','2026-02-28')
        self.assertEqual(r['basis']['kind'], 'verified')
        self.assertEqual(by_code(r)['opening'], 1100)
        self.assertIn('incomplete_final', by_code(r)['flags'])
        self.assertIsNone(by_code(r)['reference'])
        self.assertIn('incomplete_final', [x['kind'] for x in r['issues']])

    def test_source_evidence_order_and_supplement(self):
        self.s['flows'] = [dict(id=51,book_id='B',source_id='not-ours',source_row=88),
                           dict(id=51,book_id='A',source_id='q'*64,source_sheet='cash',source_row=42)]
        self.s['vouchers'].extend([voucher(10, END),
            voucher(2, END, source_ids=[51], custody_monthly={'supplement':{'prior_voucher_id':10}})])
        self.s['vouchers'][-1]['lines'][0]['source_flow_id'] = 51
        r = self.trial()
        self.assertEqual([x['recordId'] for x in r['entries'][-4::2]], ['cash:2','cash:10'])
        self.assertIn('42', r['entries'][-4]['source'])
        self.assertNotIn('not-ours', str(r))
        self.assertIn('adjustment', r['entries'][-4]['flags'])
        self.assertEqual(r['entries'][-2]['native_running'], 2925)

    def test_historical_source_ref_is_line_specific(self):
        v = self.s['vouchers'][-1]
        v['source_refs'] = [dict(book_id='A', file_name='normalized.csv', source_id='q'*64,
                                sheet_name='rows', source_row=i) for i in [222, 333]]
        v['historical_import']['source_rows'] = [222,333]
        x, y = self.trial()['entries'][:2]
        self.assertIn('222', x['source'])
        self.assertNotIn('333', x['source'])
        self.assertIn('333', y['source'])
        self.assertIn('history.xlsx', y['source'])
        self.assertIn('normalized.csv', y['source'])
        self.assertNotIn('222', y['source'])
        v['source_refs'] = []
        v['historical_import'].update(file_name='normalized.csv',source_id='q'*64,sheet_name='rows')
        self.assertIn('222', self.trial()['entries'][0]['source'])

    def test_precision_and_bad_input(self):
        for value in (1.5, True, -1, 2**53, '25', None):
            with self.subTest(value=value), self.assertRaises(core.Error):
                d = sample()
                d['stores']['vouchers'][-1]['lines'][0]['usd_cents'] = value
                nb.trial(d, 'A', JAN, END)
        self.s['vouchers'][-1]['lines'] = pair(2**53-1)
        with self.assertRaises(core.Error):
            self.trial()
        self.s['vouchers'][-1]['lines'] = pair(2**53-10000)
        self.assertEqual(by_code(self.trial())['closing'], 2**53-9025)
        self.base['rows'].append(self.base['rows'][0])
        with self.assertRaises(core.Error):
            self.trial()
        self.s['meta'].append(self.s['meta'][0])
        with self.assertRaises(core.Error):
            self.trial()


class Api(unittest.TestCase):
    def setUp(self):
        self.db = core.connect(':memory:')
        self.addCleanup(self.db.close)
        core.init(self.db)
        self.db.executemany('insert into funds values(?,?)', [('F', 'Synthetic fund'), ('G', 'Other')])
        for role in ['prepare', 'read', 'review', 'ir']:
            self.db.execute('insert into users(id,name) values(?,?)', (role, role))
            self.db.execute('insert into grants values(?,?,?)', (role, 'F', role))
        self.save(sample())
        self.params = dict(book_id='A', start=JAN, end=END, revision=4)

    def save(self, data):
        je_workspace.save(self.db, 'F', 'prepare', data, {}, 'synthetic')

    def request(self, path='native_trial', actor='prepare', fund='F', role=None, **params):
        return nb.handle(self.db, {'id':actor}, role or actor, fund, path, self.params | params)

    def denied(self, status, *args, **kwargs):
        with self.assertRaises(core.Error) as c:
            self.request(*args, **kwargs)
        self.assertEqual(c.exception.status, status)

    def test_permissions_and_catalog(self):
        self.denied(403, actor='ir')
        self.denied(403, fund='G')
        self.denied(403, actor='read', role='prepare')
        self.denied(403, 'native_excel', actor='read')
        self.denied(404, book_id='unknown')
        self.denied(404, 'native_other')
        self.denied(409, 'native_excel', revision=3)
        self.denied(409, 'native_excel', revision=True)
        before = self.db.total_changes
        r = self.request(actor='read')
        self.assertTrue(r['balanced'])
        self.assertFalse(r['canExport'])
        for needle in ('history.xlsx', 'raw-1', 'inv.xlsx', 'a.xlsx', '=2+2', 'c'*64, 'a'*64):
            self.assertNotIn(needle, json.dumps(r))
        catalog = nb.handle(self.db, {'id':'read'}, 'read', 'F', 'native_trial', {'catalog': True})
        self.assertEqual([x['id'] for x in catalog['books']], ['A', 'B'])
        self.assertNotIn('rows', catalog)
        self.assertEqual(self.db.total_changes, before)

    def test_dispatch_uses_fund_and_role(self):
        import business
        args = self.params | dict(fund='F', asDuty='')
        def call(who, path, **kw):
            return business.dispatch(self.db, dict(id=who, admin=0, user='Synthetic'), path, args | kw)
        self.assertEqual(by_code(call('prepare', 'native_trial'))['closing'], 1100)
        self.assertFalse(call('read', 'native_trial')['canExport'])
        self.assertTrue(call('review','native_excel')[0].startswith(b'PK'))
        for who, path, fund in [('read','native_excel','F'), ('ir','native_trial','F'), ('review','native_trial','G')]:
            with self.assertRaises(core.Error) as ctx:
                call(who, path, fund=fund)
            self.assertEqual(ctx.exception.status, 403)

    def test_read_hides_event_identifiers_even_in_diagnostics(self):
        data = sample()
        data['_rev'] = 5
        v = data['stores']['meta'][1]['value']
        v['key'] = 'private-synthetic-event'
        v['lines'][0]['usd_cents'] += 1
        self.save(data)
        reader = self.request(actor='read', revision=5)
        self.assertNotIn('private-synthetic-event', json.dumps(reader))
        issue = next(x for x in reader['issues'] if x['kind']=='unbalanced_usd')
        self.assertEqual(issue['recordId'], reader['entries'][2]['recordId'])
        self.assertIn('private-synthetic-event', self.request(revision=5)['entries'][2]['recordId'])

    def test_delegated_ledger_scope(self):
        self.db.execute('insert into duties values(?,?,?,?,?,?,?,?,?,?,?,null)',
                        ('d','F','read','prepare','operations','2020-01-01','2099-12-31',
                         None,'QA','2020-01-01','prepare'))
        self.db.execute('insert into role_choices values(?,?,?,?)',
                        (core.digest(b'synthetic'),'F','read','d'))
        params = dict(actor='read', role='prepare', _session='synthetic', asDuty='d')
        self.denied(403, **params)
        self.db.execute("update duties set scope='ledger' where id='d'")
        self.assertTrue(self.request(**params)['canExport'])
        self.db.execute("update duties set revoked='done' where id='d'")
        self.denied(403, **params)

    def test_excel_formula_cache_trace_and_literals(self):
        blob, name = self.request('native_excel', actor='review', start='2026-01-15')
        self.assertTrue(name.endswith('.xlsx'))
        self.assertEqual(self.db.execute('select note from audit order by seq desc limit 1').fetchone()[0],
                         core.digest(blob))
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            self.assertFalse(any('externalLinks' in k or 'vba' in k.lower() for k in z.namelist()))
        wb = load_workbook(io.BytesIO(blob))
        val = load_workbook(io.BytesIO(blob), data_only=True)
        self.assertTrue(wb.calculation.fullCalcOnLoad)
        self.assertTrue({'核对说明','全科目 TB','期前明细','序时账','原币发生','期初依据'} <= set(wb.sheetnames))
        self.assertEqual([val['全科目 TB'][f'{c}2'].value for c in 'ACDEFGH'],
                         ['001', 11.25, 0, 0.25, 11, 11, 0])
        for col in 'CDEFH':
            self.assertEqual(wb['全科目 TB'][col+'2'].data_type, 'f')
        self.assertTrue(any('期前明细' in cell.value for row in wb['全科目 TB'] for cell in row if cell.data_type=='f'))
        self.assertTrue(any('序时账' in cell.value for row in wb['全科目 TB'] for cell in row if cell.data_type=='f'))
        texts = []
        for sheet in wb:
            self.assertTrue(sheet.freeze_panes)
            for row in sheet:
                for cell in row:
                    self.assertIsNone(cell.hyperlink)
                    if cell.data_type == 's':
                        texts.append(cell.value)
                    if cell.data_type == 'f':
                        self.assertNotIn('1+1', cell.value)
                        self.assertNotIn('2+2', cell.value)
        for text in ('=2+2', '@test', '+cash', '-capital'):
            self.assertIn(text, texts)
        self.assertIn('history.xlsx', str(texts))
        self.assertIn('c'*64, str(texts))
        self.assertIn('inv.xlsx', str(texts))
        self.assertNotIn('other-only', str(texts))

    def test_recalculate_from_cents_not_decimal_amounts(self):
        data = sample()
        data['_rev'] = 5
        data['stores']['vouchers'].append(voucher(78, '2026-01-16'))
        data['stores']['vouchers'][-1]['lines'][0]['code'] = '1'
        data['stores']['vouchers'][-1]['lines'][1]['code'] = '=X?*~'
        self.save(data)
        blob, _ = self.request('native_excel', revision=5)
        wb = load_workbook(io.BytesIO(blob))
        val = load_workbook(io.BytesIO(blob), data_only=True)
        self.assertIn("'序时账'!$G$2", wb['全科目 TB']['D2'].value)
        self.assertIn("'序时账'!$H$2", wb['原币发生']['D2'].value)
        self.assertIn('G2', wb['序时账']['K2'].value)
        self.assertEqual(wb['全科目 TB']['A6'].data_type, 's')
        self.assertEqual(val['全科目 TB']['A6'].value, '=X?*~')
        self.assertEqual([row[3].value for row in list(val['全科目 TB'].rows)[1:4]], [1.25,1.25,0.25])
        self.assertEqual([row[0].value for row in list(val['全科目 TB'].rows)[1:4]], ['001','1','200'])

    def test_blank_missing_and_no_rounding(self):
        data = sample()
        data['_rev'] = 5
        data['stores']['vouchers'][-1]['lines'][0].update(historical_native_missing=True, amount_cents=0)
        data['stores']['meta'][0]['value']['rows'][0].pop('reference')
        self.save(data)
        self.denied(409, 'native_excel')
        blob, _ = self.request('native_excel', revision=5)
        wb = load_workbook(io.BytesIO(blob), data_only=True)
        self.assertIsNone(wb['全科目 TB']['G2'].value)
        self.assertIsNone(wb['全科目 TB']['H2'].value)
        sheet = wb['序时账']
        line = {h.value:c.value for h,c in zip(sheet[1], sheet[2])}
        self.assertIsNone(line['原币分'])
        self.assertIsNone(line['原币累计净发生'])
        self.assertEqual(line['USD 余额'], 11.25)
        data['_rev'] = 6
        data['stores']['vouchers'][-1]['lines'] = pair(10**15+1)
        self.save(data)
        self.denied(422, 'native_excel', revision=6)


if __name__ == '__main__':
    unittest.main()
