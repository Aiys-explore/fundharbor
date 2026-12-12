"""Synthetic only. Exercise the 0092 archive importer and closure_write in memory."""
import base64
import csv
import io
import json
import os
import sqlite3
import subprocess
import unittest
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import je_guard as engine
import je_workspace
from core import Error, digest

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'verified08'
END = '2026-12-31'
BANK = dict(book_id='a', entity='QA08', bank='Demo', currency='USD')
FLOW = dict(BANK, id=1, source_id='a'*64, source_sheet='Cash report', source_row=2,
            row=2, amount=10, date='2026-12-12', acct='018')
ORIGIN = dict(sha256='b'*64, file='raw.pdf', row='007', page='2', leg_id='L1')
ACTOR = dict(login='qa', full_name='QA', role='admin')


def workspace(*flows):
    d = engine.migrate_database(dict(_ver=4, _rev=0, stores={}))
    s = d['stores']
    s['books'] = [dict(id='a', name='QA08', created_at='2026-11-01T00:00:00Z', period_kind='month')]
    s['coa'] = [dict(book_id='a', entity='QA08', id=i, code=c, name='QA'+c)
                for i, c in enumerate(['1101', '3250', '6101'], 1)]
    s['flows'] = list(flows)
    return d


def archive():
    QA.mkdir(exist_ok=True, parents=True)
    data = workspace()
    for mode in ('--quality', '--archive'):
        result = subprocess.run([ROOT/'runtime/je-node.exe', ROOT/'tests/je_audit08.cjs', mode],
            input=json.dumps(data).encode(), capture_output=True, check=True, cwd=ROOT, timeout=30,
            env=dict(SystemRoot=os.environ['SystemRoot'], TEMP=str(QA), TMP=str(QA)))
        data = json.loads(result.stdout)
    if not data['result']['ok']:
        raise AssertionError(data['result']['issues'])
    return data['candidate']


def csv_archive(current):
    """Feed UTF-8 CSV to the same JEFinalArchive.plan used by the 0092 UI."""
    from openpyxl import load_workbook
    files = {}
    for source in current['stores']['sources']:
        wb = load_workbook(io.BytesIO(base64.b64decode(source['content_b64'])), read_only=True)
        try:
            sheet = wb.active.title
            rows = [list(r) for r in wb.active.values]
        finally:
            wb.close()
        if sheet == 'JE':
            rows[1][7:11] = ['hkd', '', '10.00', 'QA, "quoted"']
            rows[1][-2:] = ['HKD', 'report_only']
            rows[2][5] = None
            rows[2][-1] = 'split_native'
            rows.insert(2, [])
        else:
            rows[1][5] = ''
            rows[1][-2] = '0007'
        buf = io.StringIO(newline='')
        writer = csv.writer(buf)
        writer.writerow([])
        writer.writerows(rows)
        files[sheet] = base64.b64encode(buf.getvalue().encode('utf-8-sig')).decode('ascii')
    script = r"""
const fs=require('node:fs'), vm=require('node:vm'), dir='./app/engines/je92/';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const ctx=vm.createContext({TextEncoder,btoa,atob,XLSX:require(dir+'xlsx.js')},
    {codeGeneration:{strings:false,wasm:false}});
function load(file,end,first=false){
  const code=fs.readFileSync(dir+file,'utf8').split('\n');
  const i=code.findIndex(x=>new RegExp('^\\s*(g|global)\\.'+end+'\\s*=').test(x));
  const left=first?0:code.findLastIndex((x,k)=>k<i && /^\(function\s*\(/.test(x));
  const right=code.findIndex((x,k)=>k>i && /^}\)\(typeof window/.test(x));
  if(i<0||left<0||right<0)throw Error('Missing 0092 module');
  vm.runInContext(code.slice(left,right+1).join('\n'),ctx,{timeout:6000});
}
load('engine.js','JEDividendBridge',true);
load('engine.js','JEPeriods');
load('desk.js','JEPeriodImport');
load('desk.js','JEFinalArchive');
const file=k=>({name:k+'.csv',arrayBuffer:async()=>Buffer.from(input.files[k],'base64')});
ctx.JEFinalArchive.plan(input.data,{bookId:'a',period:input.period,openingFile:file('TB'),jeFile:file('JE')})
 .then(x=>process.stdout.write(JSON.stringify(x)));
"""
    request = dict(files=files, data=initial(current), period=basis(current)['archive_period'])
    proc = subprocess.run([ROOT/'runtime/je-node.exe', '-e', script], input=json.dumps(request).encode(),
        capture_output=True, cwd=ROOT, env=dict(SystemRoot=os.environ['SystemRoot'], TEMP=str(QA), TMP=str(QA)),
        check=True, timeout=30)
    result = json.loads(proc.stdout)
    if not result['result']['ok']:
        raise AssertionError(result['result']['issues'])
    return result['candidate']


def managed(current, d, ctrl, scope=None):
    from urllib.parse import quote
    headers = {'If-Match': str(d['_rev'])}
    if scope:
        headers['X-JE-Period-Scope'] = quote(json.dumps(scope), safe='')
    handler = SimpleNamespace(actor=ACTOR, headers=headers, snapshot=(current, ctrl, None, False),
                              _read_json=lambda: d)
    candidate, control, result = engine.save_managed(handler)
    if not result['ok']:
        raise AssertionError('0092 save_managed failed')
    return candidate, control


def initial(data):
    d = workspace()
    for table in ('books', 'quality_rules'):
        d['stores'][table] = deepcopy(data['stores'][table])
    return d


def basis(data):
    return next(x['value'] for x in data['stores']['meta'] if x['key'] == 'historical_opening_tb')


def inflate(data):
    for leg in data['stores']['vouchers'][0]['lines']:
        leg.update(amount_cents=1500, usd_cents=1500)
    for row in basis(data)['rows']:
        row['reference'] += {'1101': 500, '6101': -500}.get(row['code'], 0)


def account(data, balance, acct='018', bank=BANK, code='1101', end=END):
    s = data['stores']
    s['bank_accounts'].append(dict(bank, acct=acct, id=200+len(s['bank_accounts']), cash_code=code))
    for kind, day in [('opening', end[:8]+'01'), ('ending', end)]:
        s['checkpoints'].append(dict(bank, id=300+len(s['checkpoints']), acct=acct,
                                     date=day, checkpoint_type=kind, balance=balance))


def close(data, ctrl, end=END):
    request = dict(type='close', book='a', cutoff=end, priorSeal=ctrl['book_locks'].get('a'))
    result = engine.replay_accounting(data, ctrl, request)
    if not result['ok']:
        raise AssertionError(result['blockers'])
    query = dict(book_id='a', expected_rev=data['_rev'], checks=result['checks'], cutoff=end)
    res = engine.closure_write(SimpleNamespace(actor=ACTOR), '/lock-book', query, data, ctrl, None, False)
    if res['seal'] != ctrl['book_locks']['a']:
        raise AssertionError('0092 closure seal mismatch')
    return res['seal']


def tb(cents=10000):
    return dict(book_id='a', cutoff=END, tb_evidence=dict(start='2026-12-01', end=END),
                tb_ending=[dict(code='1101', cents=cents), dict(code='3250', cents=-cents)])


class Checks(unittest.TestCase):
    def run_check(self, action, args, status=None):
        import je_verification
        before = deepcopy(args)
        fn = getattr(je_verification, action)
        if status is None:
            fn(*args)
        else:
            with self.assertRaises(Error) as error:
                fn(*args)
            self.assertEqual(error.exception.status, status, str(error.exception))
        self.assertEqual(args, before, '校验不得改写输入')
        if status:
            return str(error.exception)

    def save(self, old, data, status=None):
        return self.run_check('check_save', (old, data), status)

    def lock(self, data, seal, status=None, end=END):
        return self.run_check('check_lock', (data, 'a', end, seal), status)


class Rows(Checks):
    def test_13_overlap(self):
        old = workspace(FLOW)
        for changes in (dict(source_sheet=''), dict(source_sheet=None, source_row='002'),
                        dict(source_sheet=' cash REPORT '), dict(source_row='002'),
                        dict(source_sheet='', source_row=None)):
            with self.subTest(changes=changes):
                d = workspace(FLOW, dict(FLOW, id=2, **changes))
                self.save(old, d, 409)
                self.lock(d, {}, 409)

    def test_14_move_or_drop(self):
        second = dict(FLOW, id=2, source_row=3, row=3)
        old = workspace(FLOW, second)
        for changes in (dict(source_row=2, row=2), dict(source_row=5), dict(row=5),
                        dict(source_sheet=None), dict(source_sheet='Other'), dict(source_id='b'*64),
                        dict(book_id='b'), dict(source_id=None, source_row=None)):
            with self.subTest(changes=changes):
                self.save(old, workspace(FLOW, dict(second, **changes)), 422)

    def test_checkpoint_and_cross_transport(self):
        d = workspace(dict(FLOW, origin_evidence=ORIGIN))
        cp = dict(FLOW, id=3, source_id='c'*64, origin_evidence=dict(sha256='b'*64, row='7', file='other'))
        d['stores']['checkpoints'] = [cp]
        self.save(workspace(), d, 409)
        self.lock(d, {}, 409)
        d['stores']['checkpoints'] = [dict(FLOW, id=4, source_sheet=None)]
        self.save(workspace(), d, 409)
        self.save(workspace(), workspace(dict(FLOW, origin_evidence=ORIGIN),
                  dict(FLOW, id=7, source_id='b'*64, source_row=7, row=7, source_sheet='')), 409)

    def test_distinct_legs_pages_and_transport(self):
        a = dict(FLOW, origin_evidence=ORIGIN)
        for field in (dict(leg_id='L2'), dict(page='3')):
            b = dict(a, id=2, origin_evidence=dict(ORIGIN, **field))
            self.save(workspace(a), workspace(a, b), 409)
            self.save(workspace(a), workspace(a, dict(b, source_id='c'*64)))
        for field in (dict(page='02'), dict(leg_id=''), dict(page='')):
            b = dict(a, id=2, origin_evidence=dict(ORIGIN, **field), source_id='c'*64)
            self.save(workspace(a), workspace(a, b), 409)

    def test_legacy_and_replace(self):
        self.save(workspace(FLOW), workspace(dict(FLOW, source_row='002', row='002')))
        self.save(workspace(FLOW), workspace(dict(FLOW, id=20)))
        self.save(workspace(FLOW), workspace(dict(FLOW, id=20, source_sheet='')), 409)
        self.save(workspace(), workspace(FLOW, dict(FLOW, id=2, source_sheet='Other'),
                  dict(FLOW, id=3, book_id='b'), dict(id=4, book_id='a', row=2)))
        self.save(workspace(), workspace(dict(FLOW, sheet_name='Other')), 422)
        self.lock(workspace(FLOW, dict(FLOW, id=2, book_id='b')), tb())

    def test_aliased_row_and_source_cells(self):
        old = workspace(dict(FLOW, source_cells=dict(amount='C2')))
        self.save(old, workspace(dict(FLOW, source_cells=dict(amount='C3'))), 422)
        self.save(workspace(), workspace(dict(FLOW, source_row=7, row=2)), 422)
        self.save(workspace(), workspace(dict(FLOW, source_row='002', row=2, sheet_name='Cash report')))
        self.save(workspace(), workspace(dict(FLOW, source_id='c'*64), dict(FLOW, id=3)))

    def test_reused_file_without_sheet(self):
        row = dict(FLOW, source_row=7, row=7, id=2)
        row.pop('source_sheet')
        self.save(workspace(FLOW), workspace(FLOW, row), 422)
        self.save(workspace(FLOW), workspace(FLOW, dict(row, sheet_name='Other')))

    def test_legacy_hkd_closure(self):
        d = workspace()
        d['stores']['books'][0].pop('period_kind')
        account(d, 780, bank=dict(BANK, currency='HKD'))
        d['stores']['bank_accounts'] = []
        self.save(workspace(), d)
        checks = {k: dict(status='na', count=0) for k in engine.CLOSE_CHECKS}
        checks.update(bank_balances=dict(status='pass', count=2), bank_reports=dict(status='pass', count=1))
        query = dict(book_id='a', cutoff=END, expected_rev=0, checks=checks)
        ctrl = dict(book_locks={}, audit=[])
        res = engine.closure_write(SimpleNamespace(actor=ACTOR), '/lock-book', query, d, ctrl, None, False)
        self.assertNotIn('tb_ending', res['seal'])
        self.lock(d, res['seal'])

    def test_legacy_usd_interest_replay(self):
        d = workspace()
        s = d['stores']
        s['books'][0].pop('period_kind')
        account(d, 90)
        s['checkpoints'][1]['balance'] = 100
        raw = (b'Date,Amount,Currency,Bank,Account,Transaction Type\r\n'
               b'2026-12-12,10,USD,Demo,018,Bank Interest Income\r\n')
        sha = digest(raw)
        s['sources'].append(dict(id=sha, sha256=sha, name='QA.csv', size=len(raw),
                                 content_b64=base64.b64encode(raw).decode()))
        s['flows'].append(dict(FLOW, source_id=sha, source_sheet='Sheet1', file_name='QA.csv',
                               amount_rounded=10, amount_usd=10, account_name='Bank Interest Income',
                               description='Synthetic Interest', project=''))
        expr = dict(amount_expr='ROUND(ABS(amount_usd),2)', amount_orig_expr='ROUND(ABS(amount_rounded),2)',
                    currency_expr='currency', desc_expr='description', project_expr='project')
        s['rules'].append(dict(id=4, book_id='a', code='BANK_INTEREST', name='QA Interest',
            priority=10, enabled=True, action='voucher', direction='sign_flip',
            match_expr='account_name="Bank Interest Income"', tiny_policy='skip', pairing=dict(mode='none'),
            lines=[dict(expr, side='debit', account_expr='"1101"'), dict(expr, side='credit', account_expr='"6101"')]))
        result = engine.replay_accounting(d, {}, dict(type='posting', scope=None, books=['a']))
        self.assertEqual([l['usd_cents'] for l in result['bank'][0]['lines']], [1000, 1000])
        candidate = deepcopy(d)
        candidate['stores'].update(vouchers=result['bank'], flows=result['flows'])
        self.save(d, candidate)
        checks = {k: dict(status='na', count=0) for k in engine.CLOSE_CHECKS}
        for name in ('bank_flows', 'bank_balances', 'bank_vouchers', 'bank_reports', 'quality'):
            checks[name] = dict(status='pass', count=2 if name == 'bank_balances' else 1)
        query = dict(book_id='a', cutoff=END, expected_rev=0, checks=checks)
        ctrl = dict(book_locks={}, audit=[])
        res = engine.closure_write(SimpleNamespace(actor=ACTOR), '/lock-book', query, candidate, ctrl, None, False)
        self.lock(candidate, res['seal'])

    def test_original_sheet_precedes_page_and_transport_can_differ(self):
        a = dict(FLOW, origin_evidence=dict(ORIGIN, sheet='Bank'))
        b = dict(FLOW, id=2, source_id='d'*64, origin_evidence=dict(ORIGIN, sheet='Bank', page='4'))
        self.lock(workspace(a, b), tb(), 409)
        b['origin_evidence']['sheet'] = 'Other'
        self.save(workspace(a), workspace(a, b))
        b['origin_evidence']['sheet'] = 'Bank'
        b['origin_evidence']['leg_id'] = 'L2'
        self.save(workspace(a), workspace(a, b))

    def test_500_distinct_rows_and_last_row_collision(self):
        flows = [dict(FLOW, id=n, row=n, source_row=n, sheet_name=FLOW['source_sheet'],
                      origin_evidence=dict(sha256=FLOW['source_id'], file='QA.xlsx',
                                           sheet=FLOW['source_sheet'], row=str(n))) for n in range(3, 503)]
        d = workspace(*flows)
        self.save(workspace(), d)
        self.save(d, deepcopy(d))
        self.lock(d, tb())
        d['stores']['flows'][-1].update(row=3, source_row=3)
        self.lock(d, tb(), 409)

    def test_sheet_fingerprint(self):
        a = dict(FLOW, sheet_content_sha256='d'*64)
        b = dict(a, source_id='c'*64, id=2, source_sheet=None)
        self.save(workspace(), workspace(a, b), 409)


class Archive(Checks):
    @classmethod
    def setUpClass(cls):
        cls.valid = archive()

    def test_20_0092_and_22_sequential_seals(self):
        d = deepcopy(self.valid)
        self.save(workspace(), d)
        ctrl = dict(book_locks={}, audit=[])
        for end, kind in [(END, 'source_final'), ('2027-01-31', 'previous_seal')]:
            account(d, 100, end=end)
            seal = close(d, ctrl, end)
            self.assertEqual(kind, seal['tb_evidence']['proof']['kind'])
            self.lock(d, seal, end=end)

    def test_csv_native_flags_and_managed_round_trip(self):
        csv_data = csv_archive(self.valid)
        v = csv_data['stores']['vouchers'][0]
        self.assertTrue(v['lines'][0]['historical_native_missing'])
        self.assertTrue(v['lines'][0]['historical_report_only'])
        self.assertTrue(v['lines'][1]['historical_native_negative'])
        self.assertEqual(v['historical_import']['source_rows'], [3, 5])
        self.assertEqual(basis(csv_data)['rows'][0]['source'], 'RawTB.xlsx / TB!E7')
        for d in (csv_data, deepcopy(self.valid)):
            with self.subTest(source=basis(d)['file_name']):
                prior = initial(d)
                ctrl = dict(format=1, audit=[], book_locks={}, closure_format=2, business_format=1)
                scope = dict(book_id='a', mode='archive_final', categories=['opening_tb', 'historical_je'],
                             **basis(d)['archive_period'])
                saved, ctrl = managed(prior, d, ctrl, scope)
                self.save(prior, saved)
                db = sqlite3.connect(':memory:')
                self.addCleanup(db.close)
                db.row_factory = sqlite3.Row
                db.executescript((ROOT/'app/schema.sql').read_text(encoding='utf-8'))
                je_workspace.save(db, 'qa', 'qa', saved, ctrl, 'synthetic archive')
                change, _ = je_workspace.load(db, 'qa')
                self.assertTrue(all(s['content_b64'] is None for s in change['stores']['sources']))
                account(change, 100)
                current, ctrl = je_workspace.load(db, 'qa', sources=True)
                candidate, ctrl = managed(current, change, ctrl)
                self.save(current, candidate)
                je_workspace.save(db, 'qa', 'qa', candidate, ctrl, 'synthetic checkpoints')
                candidate, ctrl = je_workspace.load(db, 'qa', sources=True)
                seal = close(candidate, ctrl)
                self.lock(candidate, seal)
                candidate['stores']['vouchers'][0]['lines'][0]['amount_cents'] += 1
                self.lock(candidate, seal, 422)

    def test_21_balanced_but_untrue(self):
        d = deepcopy(self.valid)
        inflate(d)
        engine.guard_final_archive(initial(d), d, dict(book_id='a', **basis(d)['archive_period']))
        self.save(workspace(), d, 422)
        account(d, 105)
        seal = close(d, dict(book_locks={}, audit=[]))
        self.lock(d, seal, 422)

    def test_archive_je_and_tb_provenance(self):
        for part, fields in {
            'line': dict(code='9999', historical_value_date='2026-11-02', historical_source_row=3,
                         historical_original_number='S09', dr_cr='C', amount_cents=1, currency='EUR',
                         historical_native_missing=True, historical_source_currency='HKD', desc='changed'),
            'row': dict(original_sheet='ZZ', original_row=5, original_sha256='a'*64,
                        normalized_row=1, cents=100, reference=500, code='1000', source='changed'),
            'proof': dict(original_rows=[2], original_numbers=['Q'], sheet_name='X', source_rows=[1, 2]),
            'voucher': dict(no='F', date='2026-11-25', entity='B', source_refs=[]),
            'basis': dict(sheet_name='other', reference_date='2026-11-29', rows=[]),
        }.items():
            for key, value in fields.items():
                with self.subTest(part=part, key=key):
                    d = deepcopy(self.valid)
                    v = d['stores']['vouchers'][0]
                    obj = dict(line=v['lines'][0], row=basis(d)['rows'][0], proof=v['historical_import'],
                               voucher=v, basis=basis(d))[part]
                    obj[key] = value
                    self.save(workspace(), d, 422)

    def test_typed_original_rows(self):
        d = deepcopy(self.valid)
        d['stores']['vouchers'][0]['historical_import']['original_rows'][0] = True
        self.save(workspace(), d, 422)

    def test_no_deleted_or_extra_lines(self):
        for table in ('vouchers', 'lines', 'rows'):
            for extra in (True, False):
                d = deepcopy(self.valid)
                v = d['stores']['vouchers']
                group = dict(vouchers=v, lines=v[0]['lines'], rows=basis(d)['rows'])[table]
                if extra:
                    group.append(deepcopy(group[0]))
                else:
                    group.pop()
                self.lock(d, {}, 422)

    def test_missing_and_damaged_bytes(self):
        for source in (0, 1):
            for raw in (None, 'AAAA', '%%%'):
                d = deepcopy(self.valid)
                d['stores']['sources'][source]['content_b64'] = raw
                self.lock(d, {}, 409)

    def test_seal_bound_to_archive(self):
        d = deepcopy(self.valid)
        seal = tb()
        m = basis(d)
        proof = dict(kind='source_final', source_id=m['source_id'], archive_je_source_id=m['archive_je_source_id'])
        seal['tb_evidence']['proof'] = proof
        self.lock(d, seal)
        proof['source_id'] = '0'*64
        self.lock(d, seal, 422)
        self.lock(workspace(), seal, 422)

    def test_bad_source_rehashed_and_no_side_effects(self):
        d = deepcopy(self.valid)
        s = d['stores']
        m = basis(d)
        src = next(x for x in s['sources'] if x['id'] == m['source_id'])
        raw = b'PK-invalid'
        m['source_id'] = digest(raw)
        src.update(id=digest(raw), sha256=digest(raw), size=len(raw), content_b64=base64.b64encode(raw).decode())
        self.save(workspace(), d, 422)
        self.lock(d, tb(), 422)

    def test_legacy_reference_is_not_final(self):
        d = workspace()
        d['stores']['vouchers'].append(dict(id=1, book_id='a', historical_import=True))
        self.save(d, d)

    def test_workspace_archive_two_seals(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((ROOT/'app/schema.sql').read_text(encoding='utf-8'))
        d = deepcopy(self.valid)
        ctrl = dict(format=1, audit=[], book_locks={}, closure_format=2, business_format=1)
        je_workspace.save(db, 'synthetic', 'qa', initial(d), ctrl, 'synthetic initial')
        scope = dict(book_id='a', mode='archive_final', categories=['opening_tb', 'historical_je'],
                     **basis(d)['archive_period'])

        def call(role, **params):
            return je_workspace.handle(db, dict(id='qa', user='QA'), role, 'synthetic', params)

        call('prepare', action='write', candidate=d, scope=scope)
        for end, kind in [(END, 'source_final'), ('2027-01-31', 'previous_seal')]:
            change, _ = je_workspace.load(db, 'synthetic')
            account(change, 100, end=end)
            if kind == 'previous_seal':
                change['stores']['bank_accounts'].pop()  # reuse the sealed mapping
            call('prepare', action='write', candidate=change)
            data, ctrl = je_workspace.load(db, 'synthetic')
            request = dict(type='close', book='a', cutoff=end, priorSeal=ctrl['book_locks'].get('a'))
            replay = engine.replay_accounting(data, ctrl, request)
            self.assertTrue(replay['ok'], replay['blockers'])
            query = dict(book_id='a', cutoff=end, expected_rev=data['_rev'], checks=replay['checks'])
            result = call('review', action='lock', value=query)
            saved, ctrl = je_workspace.load(db, 'synthetic')
            seal = ctrl['book_locks']['a']
            self.assertEqual(result['seal'], seal)
            self.assertEqual(kind, seal['tb_evidence']['proof']['kind'])
            self.assertEqual(saved['_rev'], data['_rev']+1)
            self.assertEqual(next(r['cents'] for r in seal['tb_ending'] if r['code']=='1101'), 10000)
        self.assertEqual(db.execute('select count(*) from je_sources').fetchone()[0], 2)

    def test_workspace_rejections_are_atomic(self):
        def create_db(data):
            db = sqlite3.connect(':memory:')
            self.addCleanup(db.close)
            db.row_factory = sqlite3.Row
            db.executescript((ROOT/'app/schema.sql').read_text(encoding='utf-8'))
            ctrl = dict(format=1, audit=[], book_locks={}, closure_format=2, business_format=1)
            je_workspace.save(db, 'synthetic', 'qa', data, ctrl, 'synthetic initial')
            return db

        def state(db):
            return tuple([tuple(r) for r in db.execute('select * from '+table)]
                         for table in ('je_versions', 'je_sources', 'audit'))

        def reject(db, status, reason, **params):
            before = state(db)
            role = 'review' if params['action'] == 'lock' else 'prepare'
            with self.assertRaises(Error) as error:
                je_workspace.handle(db, dict(id='qa', user='QA'), role, 'synthetic', params)
            self.assertEqual(error.exception.status, status, str(error.exception))
            self.assertIn(reason, str(error.exception))
            self.assertEqual(state(db), before)

        raw = (b'Date,Amount,Currency,Bank,Account\r\n'
               + b'2026-12-12,10,USD,Demo,018\r\n'*2)
        row = dict(FLOW, source_sheet='Sheet1', source_id=digest(raw), file_name='QA.csv')
        bank = workspace(row, dict(row, id=2, source_row=3, row=3))
        bank['stores']['books'][0].pop('period_kind')
        bank['stores']['sources'].append(dict(id=digest(raw), sha256=digest(raw), size=len(raw),
                                              name='QA.csv', content_b64=base64.b64encode(raw).decode()))
        db = create_db(bank)
        data, _ = je_workspace.load(db, 'synthetic')
        extra = dict(row, id=3)
        extra.pop('source_sheet')
        data['stores']['flows'].append(extra)
        reject(db, 409, '原件行', action='write', candidate=data)
        data, _ = je_workspace.load(db, 'synthetic')
        data['stores']['flows'][1].update(source_row=2, row=2)
        reject(db, 422, '来源位置', action='write', candidate=data)

        d = deepcopy(self.valid)
        db = create_db(initial(d))
        scope = dict(book_id='a', mode='archive_final', categories=['opening_tb', 'historical_je'],
                     **basis(d)['archive_period'])
        inflate(d)
        reject(db, 422, '定稿 TB', action='write', candidate=d, scope=scope)
        d = deepcopy(self.valid)
        account(d, 105)
        db = create_db(d)
        data, ctrl = je_workspace.load(db, 'synthetic', sources=True)
        result = engine.replay_accounting(data, ctrl, dict(type='close', book='a', cutoff=END, priorSeal=None))
        self.assertTrue(result['ok'])
        query = dict(book_id='a', cutoff=END, expected_rev=data['_rev'], checks=result['checks'])
        reject(db, 422, '500 美分', action='lock', value=query)

    def test_26_real_0092_seal(self):
        d = deepcopy(self.valid)
        account(d, 105)
        self.save(self.valid, d)
        seal = close(d, dict(book_locks={}, audit=[]))
        self.assertEqual(next(x['cents'] for x in seal['tb_ending'] if x['code']=='1101'), 10000)
        msg = self.lock(d, seal, 422)
        self.assertIn('1101', msg)
        self.assertIn('500', msg)


class Balances(Checks):
    def test_same_code_multi_account_other_period_and_other_book(self):
        d = workspace()
        account(d, 40)
        account(d, 55, '019')
        account(d, 5, bank=dict(BANK, bank='Other'))
        account(d, 99, bank=dict(BANK, book_id='b'))
        account(d, 70, end='2026-11-30')
        account(d, 60, end='2027-01-31')
        self.lock(d, tb())
        self.lock(d, tb(9999), 422)
        d['stores']['books'][0].pop('period_kind')
        self.lock(d, {})

    def test_non_usd_or_shared_code(self):
        d = workspace()
        account(d, 780, bank=dict(BANK, currency='HKD'), code='1122')
        self.lock(d, tb())
        account(d, 100.01)
        self.lock(d, tb(), 422)
        d['stores']['bank_accounts'][0]['cash_code'] = '1101'
        self.lock(d, tb())

    def test_negative_balance_and_kind_alias(self):
        d = workspace()
        account(d, -20.01)
        for cp in d['stores']['checkpoints']:
            cp['kind'] = cp.pop('checkpoint_type')
        self.lock(d, tb(-2001))
        self.lock(d, tb(-2000), 422)

    def test_each_code_independently_and_cross_entity(self):
        d = workspace()
        account(d, 110)
        account(d, -10, bank=dict(BANK, bank='Other'), code='1102')
        seal = tb()
        seal['tb_ending'].append(dict(code='1102', cents=0))
        self.lock(d, seal, 422)
        d['stores']['bank_accounts'].append(dict(BANK, id=222, entity='QA-other', currency='HKD', cash_code='1101'))
        self.assertIn('1101', self.lock(d, seal, 422))

    def test_one_cent_and_typed_balance(self):
        d = workspace()
        account(d, 0.29)
        self.lock(d, tb(29))
        self.lock(d, tb(30), 422)
        for bad in [True, ' ', 'NaN', None, float('inf')]:
            d['stores']['checkpoints'][-1]['balance'] = bad
            self.lock(d, tb(0), 422)

    def test_wrong_cutoff_or_invalid_tb(self):
        d = workspace()
        account(d, 100)
        for changes in [dict(cutoff='2026-11-30'), dict(book_id='b'), dict(tb_ending=tb()['tb_ending']*2),
                        dict(tb_ending=[dict(code='1101', cents=True)])]:
            self.lock(d, tb() | changes, 422)
        self.lock(d, {}, 422)

    def test_banks_from_different_entities_cannot_net(self):
        d = workspace()
        account(d, 105)
        account(d, -5, bank=dict(BANK, entity='QA-other'))
        self.lock(d, tb(), 422)

    def test_ambiguous_mapping_and_missing_tb(self):
        d = workspace()
        account(d, 100)
        self.lock(d, tb() | dict(tb_ending=[]), 422)
        d['stores']['bank_accounts'].append(dict(BANK, id=201, cash_code='9999'))
        self.lock(d, tb(), 422)


if __name__ == '__main__':
    unittest.main()
