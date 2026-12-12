r"""J07 · synthetic JE 0092 workflow over the loopback service, no Office or browser.

From the repository root: runtime\python.exe -B -m unittest discover -s tests
-p test_je_workflow07.py -v. All databases and extracted files live under .qa.
"""
import base64
import hashlib
import io
import os
import secrets
import subprocess
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from threading import Barrier

import test_http

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'je-workflow7'
DAY, NEXT = '2026-09-02', '2026-09-03'
MONTH, END = '2026-09', '2026-09-30'
MAPPING = {'1101': '银行存款', '6101': '利息收入', '5101': '银行手续费'}
CHECKS = ('bank_flows', 'bank_balances', 'bank_vouchers', 'bank_reports', 'quality',
          'investment_flows', 'investment_vouchers', 'investment_reports')


def line(side, code, native, usd, currency='HKD'):
    return dict(dr_cr=side, code=code, currency=currency, amount_cents=native, usd_cents=usd)


def voucher(ident=11, day=DAY, lines=None):
    # check_manual_voucher requires exactly these fields, a separate reason and no flow IDs.
    return dict(id=ident, book_id='b1', entity='QA', date=day, period=day[:7],
                no=f'MJ-{day[:7]}-{ident:05}', source_ids=[], entry_mode='manual',
                description=f'合成手工凭证 {ident}', manual_reason=f'QA 原始依据 {ident}',
                lines=lines if lines is not None else [
                    line('D', '1101', 7800, 1000), line('C', '6101', 7800, 1000)])


def rate(day=DAY, value='7.12500000'):
    return dict(day=day, rate=value, source='合成收盘汇率 ' + day)


def records(items, delta=0):
    return [dict(id=i['id'], version=i['version'] + delta) for i in items]


def candidate(data):
    clean = deepcopy(data)
    clean.pop('_book_locks')
    return clean


class TestJEWorkflow07(unittest.TestCase):
    # Borrow the real team without inheriting unrelated (including Office) test methods.
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team
    stop = staticmethod(test_http.TestLocal.stop)

    def setUp(self):
        QA.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=QA, prefix='独立 验收-')
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.root = self.work / '全新 合成库'
        self.start()
        self.team()

    def start(self, package=ROOT):
        env = dict(os.environ, TEMP=str(self.work), TMP=str(self.work), NO_PROXY='127.0.0.1')
        env.pop('CX_QA_PDF', None)
        env.pop('CX_ENGINE', None)
        proc = subprocess.Popen(
            [str(package / 'runtime/python.exe'), '-I', '-S', '-B', str(package / 'app/launch.py'),
             '--data', str(self.root), '--headless'],
            cwd=package, env=env, stdout=subprocess.PIPE, encoding='utf-8')
        self.proc = proc
        self.addCleanup(self.stop, proc)
        address = proc.stdout.readline().strip()
        self.assertTrue(address.startswith('http://127.0.0.1:'), '本机合成服务未启动')
        self.url, _, self.key = address.partition('#')
        self.url = self.url.rstrip('/')
        self.admin = test_http.Client(self.url)

    def api(self, path, client=None, expected=200, fund=None, **params):
        return (client or self.prep).post(path, expected, fund=self.f if fund is None else fund, **params)

    def workspace(self, action='read', **params):
        return self.api('je_workspace', action=action, **params)

    def write(self, data, operation='', **params):
        return self.workspace('write', candidate=candidate(data), operation=operation, **params)

    def create_book(self, **options):
        data = self.workspace()
        self.assertEqual((data['_ver'], data['_rev'], data['_book_locks']), (4, 0, {}))
        stores = data['stores']
        self.assertEqual(stores['books'], [])
        stores['books'].append(dict(id='b1', name='QA', created_at='2026-01-01T00:00:00Z', **options))
        stores['coa'].extend(dict(id=i, book_id='b1', entity='QA', code=k, name=v)
                             for i, (k, v) in enumerate(MAPPING.items(), 1))
        self.assertEqual(self.write(data)['revision'], 1)
        return self.workspace()

    def add(self, *vouchers):
        data = self.workspace()
        for v in vouchers:
            data['stores']['vouchers'].append(v)
            self.assertEqual(self.write(data, 'manual_voucher')['revision'], data['_rev'] + 1)
            data = self.workspace()
            self.assertIn(v, data['stores']['vouchers'])
        return data

    def test_manual_guard_and_revision(self):
        base = self.create_book()
        self.assertEqual(self.workspace(client=self.rev), base)
        for reason, invalid in [
            ('两张同存', [voucher(), voucher(12)]),
            ('无依据', [dict(voucher(), manual_reason='   ')]),
            ('编号错误', [dict(voucher(), no='MJ-2026-09-99')]),
            ('不存在科目', [voucher(lines=[line('D', '9999', 10, 1), line('C', '6101', 10, 1)])]),
            ('单原币不平', [voucher(lines=[line('D', '1101', 10, 1), line('C', '6101', 11, 1)])]),
            ('USD 不平', [voucher(lines=[line('D', '1101', 10, 1), line('C', '6101', 10, 2)])]),
            ('美元原币不符', [voucher(lines=[line('D', '1101', 10, 1, 'USD'), line('C', '6101', 10, 1)])]),
            ('零美元各币种不平', [voucher(lines=[line('D', '1101', 1, 0), line('C', '6101', 1, 0, 'EUR')])]),
            ('布尔值冒充整数分', [voucher(lines=[line('D', '1101', True, 1), line('C', '6101', 1, 1)])]),
        ]:
            with self.subTest(reason=reason):
                attempt = deepcopy(base)
                attempt['stores']['vouchers'] = invalid
                self.write(attempt, 'manual_voucher', expected=422)
                self.assertEqual(self.workspace(), base)
        for op in ('restore', 'clear_book'):
            self.write(base, op, expected=403)
        self.write(base, client=self.rev, expected=403)
        data = self.add(voucher(), voucher(12, lines=[
            line('D', '1101', 7800, 1000), line('C', '6101', 1000, 1000, 'USD')]))
        self.write(base, expected=409)
        self.assertEqual(self.workspace(), data)
        edited = deepcopy(data)
        edited['stores']['vouchers'][0]['description'] = '受控修订'
        self.write(edited, expected=409)
        self.assertEqual(self.write(edited, 'manual_voucher')['revision'], 4)
        self.assertEqual(self.workspace(revision=3), data)
        self.assertEqual(self.workspace()['stores']['vouchers'], edited['stores']['vouchers'])

    def test_replay_rejects_balanced_fabrication(self):
        before = self.create_book()
        forged = voucher()
        for field in ('entry_mode', 'manual_reason'):
            del forged[field]
        forged['no'] = 'JE-2026-09-00011'
        attempt = deepcopy(before)
        attempt['stores']['vouchers'] = [forged]
        error = self.write(attempt, expected=422)
        self.assertIn('复算不一致', error['error'])
        self.assertIn(forged['no'], error['error'])
        self.assertEqual(self.workspace(), before)
        self.assertEqual(self.api('ledger', month=MONTH)['postedCount'], 0)

    def test_overview_and_fund_access(self):
        self.create_book()
        data = self.add(voucher())
        overview = self.api('je_overview')
        self.assertEqual(overview['revision'], data['_rev'])
        self.assertTrue({'books', 'chart', 'vouchers'} <= overview.keys())
        self.assertEqual(len(overview['vouchers']), 1)
        v = overview['vouchers'][0]
        self.assertTrue({'key', 'book', 'number', 'day', 'lines', 'posted', 'status'} <= v.keys())
        self.assertEqual((v['number'], v['day'], v['book']), (voucher()['no'], DAY, 'b1'))
        self.assertFalse(v['posted'])
        viewer, ir = self.make('摘要查阅', 'read'), self.make('分发测试', 'ir')
        self.assertEqual(self.api('je_overview', viewer)['revision'], data['_rev'])
        for actor in (viewer, ir, self.admin):
            for action in ('read', 'write', 'workspace', 'audit'):
                with self.subTest(action=action, uid=getattr(actor, 'uid', 'admin')):
                    self.workspace(action, client=actor, expected=403, candidate=candidate(data))
            self.api('je_book', actor, 403, month=MONTH)
        self.api('je_overview', ir, 403)
        for path in ('je_workspace', 'je_overview', 'je_preview', 'je_submit', 'je_review', 'je_post', 'je_book'):
            self.api(path, expected=403, fund=self.other, action='read', month=MONTH)
        self.assertEqual(self.workspace(), data)

    def new_actor(self, name, role, fund=None):
        password = secrets.token_urlsafe(24)
        uid = self.admin.post('user', user=name, password=password)['id']
        self.admin.post('grant', fund=fund or self.f, uid=uid, role=role)

        def login():
            client = test_http.Client(self.url)
            client.post('login', user=name, password=password)
            client.uid = uid
            return client

        return login

    def request_for(self, *numbers, rates=None):
        view = self.api('je_overview')
        by_number = {v['number']: v for v in view['vouchers']}
        rows = [by_number[k] for k in numbers] if numbers else list(by_number.values())
        if rates is None:
            rates = [rate(d) for d in sorted({v['day'] for v in rows})]
        return dict(revision=view['revision'], keys=[r['key'] for r in rows], rates=rates,
                    mapping=MAPPING.copy())

    def submit(self, request):
        preview = self.api('je_preview', **request)
        result = self.api('je_submit', **request, signature=preview['signature'])
        items = result['items']
        self.assertEqual(len(items), len(request['keys']))
        self.assertEqual([r['payload'] for r in items], preview['rows'])
        self.assertEqual([r['payload']['je']['key'] for r in items], request['keys'])
        for item in items:
            self.assertEqual((item['kind'], item['status'], item['version']), ('manual', 'pending', 1))
            self.assertEqual(item['creator'], self.prep.uid)
        return items

    def status(self, items, expected, version, posted=False):
        index = {r['id']: r for r in self.api('state')['items']}
        source = {v['item']: v for v in self.api('je_overview')['vouchers'] if v['item']}
        for item in items:
            row = index[item['id']]
            self.assertEqual((row['status'], row['version'], bool(row['posted'])), (expected, version, posted))
            if expected != 'void':
                v = source[item['id']]
                self.assertEqual((v['status'], v['version'], v['posted']), (expected, version, row['posted']))
                self.assertEqual(v['evidence'], row['payload']['je']['evidence'])
            else:
                self.assertNotIn(item['id'], source)

    def test_scoped_sources_and_same_number_two_funds(self):
        a = self.create_book()
        raw = b'QA fixture only,HKD,78.00\r\n'
        sha = hashlib.sha256(raw).hexdigest()
        src = dict(id=sha, name='QA-only.csv', sha256=sha, size=len(raw),
                   content_b64=base64.b64encode(raw).decode())
        a['stores']['sources'].append(src)
        wrong = deepcopy(a)
        wrong['stores']['sources'][0]['content_b64'] = base64.b64encode(raw[::-1]).decode()
        self.write(wrong, expected=422)
        self.workspace('source', id=sha, expected=404)
        self.write(a)
        self.assertEqual(self.workspace('source', id=sha, client=self.rev)['content_b64'], src['content_b64'])
        for role in ('ir', 'read'):
            self.workspace('source', id=sha, client=self.make('受限' + role, role), expected=403)
        a = self.add(voucher())
        view = self.api('je_overview')
        q = self.request_for()
        signed = self.api('je_preview', **q)
        maker_b = self.new_actor('乙经办', 'prepare', self.other)()
        review_b = self.new_actor('乙复核', 'review', self.other)()
        b = dict(client=maker_b, fund=self.other)
        self.assertEqual(self.workspace(**b)['_rev'], 0)
        self.workspace('source', id=sha, expected=404, **b)
        self.workspace('read', client=maker_b, expected=403)
        self.workspace('write', client=maker_b, expected=403, candidate=candidate(a))
        # Independent B has the same book, COA, voucher and revision but no A source bytes.
        b_data = self.workspace(**b)
        for table in ('books', 'coa'):
            b_data['stores'][table] = deepcopy(a['stores'][table])
        self.write(b_data, **b)
        self.write(self.workspace(**b), **b)
        b_data = self.workspace(**b)
        b_data['stores']['vouchers'].append(voucher())
        self.write(b_data, 'manual_voucher', **b)
        v_b = self.api('je_overview', **b)
        self.assertEqual(v_b['revision'], view['revision'])
        self.assertEqual(v_b['sources'], 0)
        q_b = dict(q, keys=[v_b['vouchers'][0]['key']])
        signed_b = self.api('je_preview', **q_b, **b)
        self.assertNotEqual(signed_b['signature'], signed['signature'])
        self.api('je_submit', expected=409, signature=signed['signature'], **q_b, **b)
        items = self.submit(q)
        self.api('je_review', review_b, 404, self.other, records=records(items), accept=True)
        self.api('je_post', review_b, 404, self.other, records=records(items))
        self.status(items, 'pending', 1)
        self.assertEqual(self.api('state', **b)['items'], [])
        self.assertEqual(self.api('je_overview', **b), v_b)
        self.assertEqual(self.workspace(), a)

    def test_currency_evidence_and_rounding_per_voucher(self):
        self.create_book()
        # 4 US cents * 7.125 = 28.5 fen twice. Per-voucher half-up gives 58, batch rounding 57.
        first = voucher(lines=[line('D', '1101', 8, 1), line('D', '1101', 23, 3),
                               line('C', '6101', 31, 4)])
        second = voucher(12, lines=[line('D', '1101', 31, 4), line('C', '6101', 1, 1, 'USD'),
                                    line('C', '6101', 3, 3, 'USD')])
        third = voucher(13, NEXT)
        self.add(first, second, third)
        q = self.request_for(first['no'], second['no'], third['no'], rates=[rate(), rate(NEXT, '7.26543219')])
        preview = self.api('je_preview', **q)
        self.assertEqual((preview['debit'], preview['credit']), (7323, 7323))
        self.assertEqual([r['amount'] for r in preview['rows']], [29, 29, 7265])
        for v, row, expected in zip((first, second, third), preview['rows'], ([7, 22, 29], [29, 7, 22], [7265, 7265])):
            with self.subTest(number=v['no']):
                self.assertEqual([x['amount_cents'] for x in row['lines']], expected)
                self.assertEqual(row['je']['number'], v['no'])
                self.assertEqual(row['je']['source'], rate(v['date'])['source'])
                for raw, out in zip(v['lines'], row['lines']):
                    self.assertEqual((out['native_code'], out['native_currency'], out['native_cents'], out['usd_cents']),
                                     (raw['code'], raw['currency'], raw['amount_cents'], raw['usd_cents']))
                    self.assertEqual((out['currency'], out['dr_cr'], out['account']),
                                     ('CNY', raw['dr_cr'], MAPPING[raw['code']]))
        self.assertEqual(self.api('je_preview', **q), preview)
        items = self.submit(q)
        self.api('je_review', self.rev, records=records(items), accept=True)
        self.api('je_post', self.rev, records=records(items, 1))
        self.status(items, 'approved', 2, True)
        ledger = self.api('ledger', month=MONTH)
        self.assertEqual((ledger['debit'], ledger['credit']), (7323, 7323))
        self.assertCountEqual([x['lines'] for x in ledger['entries']], [x['lines'] for x in preview['rows']])

    def test_preview_rejects_bad_inputs_and_stale_signature(self):
        self.create_book()
        self.add(voucher(), voucher(12, NEXT))
        q = self.request_for()
        k = q['keys'][0]
        for field, bad in [
            ('keys', []), ('keys', [k, k]), ('keys', [str(i) for i in range(501)]),
            ('rates', []), ('rates', [rate()]), ('rates', [rate(), rate(), rate(NEXT)]),
            ('rates', [dict(rate(), source=' '), rate(NEXT)]),
            ('mapping', {'1101': '银行存款'}), ('mapping', dict(MAPPING, **{'6101': '虚构科目'})),
            *(('rates', [rate(DAY, x), rate(NEXT)]) for x in ('0', '-1', '7.123456789', 7.1, '1e1')),
        ]:
            with self.subTest(field=field, bad=str(bad)[:80]):
                self.api('je_preview', expected=422, **{**q, field: bad})
        sig = self.api('je_preview', **q)['signature']
        for change in (dict(keys=[k]), dict(rates=[rate(DAY, '7.2'), rate(NEXT)]),
                       dict(rates=[dict(rate(), source='换依据'), rate(NEXT)]),
                       dict(mapping={**MAPPING, '6101': '投资收益'})):
            with self.subTest(change=change):
                self.api('je_submit', expected=409, signature=sig, **dict(q, **change))
        self.api('je_submit', expected=409, signature='stale', **q)
        self.add(voucher(13))
        self.api('je_preview', expected=409, **q)
        self.api('je_submit', expected=409, signature=sig, **q)
        self.assertEqual(self.api('state')['items'], [])
        fresh = self.request_for(voucher()['no'])
        self.submit(fresh)
        self.api('je_preview', expected=409, **fresh)
        conflicting = self.request_for(voucher(13)['no'], rates=[rate(DAY, '7.2')])
        self.api('je_preview', expected=409, **conflicting)
        self.assertEqual(len(self.api('state')['items']), 1)

    def assert_protected(self, original):
        edit = deepcopy(original)
        edit['stores']['vouchers'][0]['manual_reason'] = '替换送审依据'
        self.write(edit, 'manual_voucher', expected=409)
        delete = deepcopy(original)
        delete['stores']['vouchers'].pop(0)
        self.write(delete, expected=409)
        self.assertEqual(self.workspace(), original)

    def test_return_whole_batch_and_void_by_creator_only(self):
        self.create_book()
        data = self.add(voucher(), voucher(12))
        q = self.request_for()
        items = self.submit(q)
        other = self.make('经办乙', 'prepare')
        batch = records(items)
        self.assert_protected(data)
        self.api('je_review', self.rev, 422, records=batch, accept=False, note=' ')
        self.api('je_review', self.rev, 409, records=[batch[0], dict(batch[1], version=2)],
                 accept=False, note='整批退回')
        self.status(items, 'pending', 1)
        self.api('je_review', self.rev, records=batch, accept=False, note='复核汇率依据')
        self.status(items, 'returned', 2)
        self.assertEqual({r['note'] for r in self.api('state')['items']}, {'复核汇率依据'})
        self.api('je_post', self.rev, 409, records=records(items, 1))
        self.api('je_preview', expected=409, **q)
        self.assert_protected(data)
        for r in records(items, 1):
            self.api('void', other, 403, note='拒绝代撤', **r)
            self.api('void', self.rev, 403, note='复核不可撤', **r)
            self.api('void', note='已退回重制', **r)
        self.status(items, 'void', 3)
        self.assertEqual(self.api('ledger', month=MONTH)['entries'], [])
        data['stores']['vouchers'][0]['description'] = '撤销后修订'
        self.write(data, 'manual_voucher')
        replacement = self.submit(self.request_for())
        self.assertTrue({a['id'] for a in items}.isdisjoint(a['id'] for a in replacement))
        self.api('void', other, 403, note='仅限原经办', **records(replacement)[0])
        self.api('void', note='经办主动撤回', **records(replacement)[0])
        self.status(replacement[:1], 'void', 2)
        self.status(replacement[1:], 'pending', 1)

    def test_mapping_belongs_to_selected_book(self):
        data = self.create_book()
        s = data['stores']
        s['books'].append(dict(id='b2', name='QA Second', created_at='2026-01-01T00:00:00Z'))
        s['coa'].extend(dict(id=i, book_id='b2', entity='QA Second', code=k, name=v)
                        for i, (k,v) in enumerate(dict(MAPPING, **{'6101':'投资收益'}).items(), 21))
        self.write(data)
        first = voucher()
        second = dict(voucher(12), book_id='b2', entity='QA Second')
        self.add(first, second)
        self.submit(self.request_for(first['no']))
        result = self.api('je_overview')
        self.assertEqual(result['mapping'], {})
        self.assertEqual(result['mappings']['b1']['6101'], '利息收入')
        self.assertNotIn('6101',result['mappings'].get('b2',{}))
        q = self.request_for(second['no'])
        q['mapping']['6101'] = '投资收益'
        self.submit(q)
        again = self.api('je_overview')
        self.assertEqual([again['mappings'][k]['6101'] for k in ('b1','b2')], ['利息收入','投资收益'])
        self.assertEqual(again['mapping'], {})

    def test_atomic_approval_and_post_rollback(self):
        self.create_book()
        data = self.add(voucher(), voucher(12))
        q = self.request_for()
        sig = self.api('je_preview', **q)['signature']
        items = self.submit(q)
        self.api('je_submit', expected=409, **q, signature=sig)
        self.api('je_post', self.rev, 409, records=records(items))
        for path, version, state, extra in (
            ('je_review', 1, 'pending', dict(accept=True)),
            ('je_post', 2, 'approved', {}),
        ):
            batch = records(items, version - 1)
            prior = self.api('state')['history']
            self.api(path, self.prep, 403, records=batch, **extra)
            self.api(path, self.rev, 422, records=[batch[0], batch[0]], **extra)
            self.api(path, self.rev, 409, records=[batch[0], dict(batch[1], version=version + 1)], **extra)
            self.status(items, state, version)
            self.assertEqual(self.api('state')['history'], prior)
            self.assertEqual(self.api('ledger', month=MONTH)['entries'], [])
            self.assertEqual(self.api('ops', asof=END)['navBridge']['bookNet'], 0)
            ok = self.api(path, self.rev, records=batch, **extra)
            self.assertEqual(len(ok['items']), 2)
            self.api(path, self.rev, 409, records=batch, **extra)
        self.status(items, 'approved', 2, True)
        self.assert_protected(data)
        self.api('je_review', self.rev, 409, records=records(items, 1), accept=True)
        for r in records(items, 1):
            self.api('void', expected=409, note='已过账不可撤', **r)
            self.api('post', self.rev, 409, **r)
        self.assertEqual([r['seq'] for r in self.api('ledger', month=MONTH)['entries']], [1, 2])
        self.assertEqual(len(self.api('state')['items']), 2)

    def test_competing_reviewers_only_one_commit(self):
        self.create_book()
        self.add(voucher(), voucher(12))
        items = self.submit(self.request_for())
        alternate = self.make('独立复核乙', 'review')
        for path, batch, extra in (('je_review', records(items), dict(accept=True)),
                                   ('je_post', records(items, 1), {})):
            barrier = Barrier(2, timeout=10)

            def compete(actor):
                barrier.wait()
                try:
                    self.api(path, actor, records=batch, **extra)
                    return 200
                except AssertionError as exc:
                    if exc.args[0][:3] == (path, 200, 409):
                        return 409
                    raise

            with ThreadPoolExecutor(2) as pool:
                self.assertCountEqual(list(pool.map(compete, [alternate, self.rev])), [200, 409])
        self.status(items, 'approved', 2, True)
        ledger = self.api('ledger', month=MONTH)
        self.assertEqual((ledger['postedCount'], ledger['debit'], ledger['credit']), (2, 14250, 14250))
        self.assertEqual(len({e['operator'] for e in ledger['entries']}), 1)

    def test_grants_revoke_session_and_block_self_review(self):
        self.create_book()
        self.add(voucher())
        login = self.new_actor('换岗经办', 'prepare')
        self.prep = login()
        q = self.request_for()
        for actor in (self.rev, self.make('只读岗', 'read'), self.make('分发岗', 'ir')):
            self.api('je_preview', actor, 403, **q)
            self.api('je_submit', actor, 403, **q, signature='invalid')
        items = self.submit(q)
        self.admin.post('grant', uid=self.prep.uid, fund=self.f, role='review')
        self.workspace(expected=401)
        self.prep = login()
        self.api('je_review', expected=403, records=records(items), accept=True)
        self.api('decision', expected=403, accept=True, **records(items)[0])
        self.status(items, 'pending', 1)
        self.api('decision', self.rev, accept=True, **records(items)[0])
        self.api('je_post', expected=403, records=records(items, 1))
        self.api('post', expected=403, **records(items, 1)[0])
        self.api('post', self.rev, **records(items, 1)[0])
        self.status(items, 'approved', 2, True)

    def test_readonly_summary_after_posting(self):
        self.create_book()
        self.add(voucher())
        viewer = self.make('只读核对', 'read')
        ir = self.make('投关核对', 'ir')
        items = self.submit(self.request_for())
        for client in (viewer, ir):
            self.api('je_review', client, 403, records=records(items), accept=True)
            self.api('je_post', client, 403, records=records(items, 1))
        self.api('je_review', self.rev, records=records(items), accept=True)
        self.api('je_post', self.rev, records=records(items, 1))
        self.api('ledger', ir, 403, month=MONTH)
        self.assertFalse(self.api('state', ir)['items'])
        evidence = items[0]['payload']['je']
        for path, args in (('je_overview', {}), ('state', {}), ('ledger', dict(month=MONTH))):
            summary = self.api(path, viewer, **args)
            for field in ('reason', 'evidence', 'source'):
                with self.subTest(path=path, field=field):
                    self.assertTrue(evidence[field] not in str(summary), f'{path} 向只读岗返回 JE 字段 {field}')

    def test_je_lock_evidence_and_unlock(self):
        # Legacy non-period book: two matching checkpoints, no flows or bank vouchers.
        # A manual voucher alone cannot supply the bank source links required by close_core.
        data = self.create_book()
        data['stores']['checkpoints'] = [
            dict(id=i, book_id='b1', entity='QA', bank='QA Bank', acct='0007', currency='HKD',
                 date=d, checkpoint_type=kind, balance=100)
            for i, d, kind in ((21, '2026-09-01', 'opening'), (22, END, 'ending'))]
        revision = self.write(data)['revision']
        checks = {k: dict(status='na', count=0) for k in CHECKS}
        checks.update(bank_balances=dict(status='pass', count=2), bank_reports=dict(status='pass', count=1))
        payload = dict(book_id='b1', expected_rev=revision, cutoff=END, checks=checks)
        self.workspace('lock', expected=403, value=payload)
        self.workspace('lock', client=self.rev, expected=409, value=dict(payload, expected_rev=revision - 1))
        self.workspace('lock', client=self.rev, expected=422, value=dict(payload, checks={}))
        self.assertEqual(self.workspace()['_book_locks'], {})
        seal = self.workspace('lock', client=self.rev, value=payload)['seal']
        self.assertEqual((seal['cutoff'], seal['checked_revision'], seal['actor']['login']),
                         (END, revision, self.rev.uid))
        self.assertRegex(seal['sha256'], r'^[0-9a-f]{64}$')
        locked = self.workspace()
        self.assertEqual(locked['_book_locks']['b1'], seal)
        tampered = deepcopy(locked)
        tampered['stores']['checkpoints'][1]['balance'] += 1
        self.write(tampered, expected=423)
        backdated = deepcopy(locked)
        backdated['stores']['vouchers'].append(voucher(13, END))
        self.write(backdated, 'manual_voucher', expected=423)
        self.assertEqual(self.workspace(), locked)
        advanced = self.add(voucher(14, '2026-10-01'))
        self.assertEqual(advanced['_book_locks'], locked['_book_locks'])
        unlock = dict(book_id='b1', expected_rev=advanced['_rev'], reason='合成期末更正核验')
        self.workspace('unlock', expected=403, value=unlock)
        self.workspace('unlock', client=self.rev, expected=422, value=dict(unlock, reason='  '))
        self.workspace('unlock', client=self.rev, value=unlock)
        self.assertEqual(self.workspace()['_book_locks'], {})
        events = self.workspace('audit', query='book=b1', client=self.rev)['rows']
        self.assertEqual(sum(e['action'] == 'book_lock' for e in events), 1)
        self.assertEqual(events[0]['action'], 'book_unlock')
        self.assertEqual(events[0]['changes'][0]['after']['reason'], unlock['reason'])
        self.add(voucher(13, END))

    def test_fund_close_and_next_month(self):
        self.create_book()
        self.add(voucher(), voucher(12, END))
        first = self.submit(self.request_for(voucher()['no']))
        self.api('decision', self.rev, accept=True, **records(first)[0])
        self.api('post', self.rev, **records(first, 1)[0])
        before = self.api('ledger', month=MONTH)
        self.assertIn(voucher(12, END)['no'], str(before['blocked']))
        self.api('close', self.rev, 409, month=MONTH, signature=before['signature'])
        last = self.submit(self.request_for(voucher(12, END)['no']))
        self.api('je_review', self.rev, records=records(last), accept=True)
        pending = self.api('ledger', month=MONTH)
        self.assertIn(last[0]['number'], pending['blocked'])
        self.api('close', self.rev, 409, month=MONTH, signature=pending['signature'])
        self.api('je_post', self.rev, records=records(last, 1))
        month = self.api('ledger', month=MONTH)
        self.assertEqual(month['blocked'], [])
        self.api('close', self.rev, 409, month=MONTH, signature=before['signature'])
        self.api('close', self.prep, 403, month=MONTH, signature=month['signature'])
        self.rev.close_period(fund=self.f, accept_warnings=True, month=MONTH, signature=month['signature'])
        self.api('close', self.rev, 409, month=MONTH, signature=month['signature'])
        self.assertEqual(self.api('je_overview')['cutoff'], END)
        data = self.workspace()
        data['stores']['vouchers'].append(voucher(13, END))
        self.write(data, 'manual_voucher', expected=409)
        self.api('reverse', expected=409, original=first[0]['id'], day=END, number='R01', memo='截止日冲销')
        self.add(voucher(13, '2026-10-01'))
        october = self.submit(self.request_for(voucher(13, '2026-10-01')['no']))
        self.api('je_review', self.rev, records=records(october), accept=True)
        self.api('je_post', self.rev, records=records(october, 1))
        self.assertEqual(self.api('ledger', month=MONTH)['signature'], month['signature'])
        later = self.api('ledger', month='2026-10')
        self.assertEqual((later['debit'], later['credit'], len(later['entries'])), (7125, 7125, 1))
        self.assertEqual({r['name']: (r['opening'], r['closing']) for r in later['accounts']},
                         {'银行存款': (14250, 21375), '利息收入': (-14250, -21375)})

    def approve_operation(self, **data):
        data['ref'] = '合成费用依据'
        signature = self.api('op_preview', data=data)['signature']
        item = self.api('op_submit', data=data, signature=signature)
        return self.api('op_review', self.rev, accept=True, **records([item])[0])

    def workbook(self, path, client):
        from openpyxl import load_workbook
        raw = self.api(path, client, month=MONTH)
        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        try:
            return {s.title: list(s.values) for s in wb}
        finally:
            wb.close()

    def test_je_operations_trial_balance_and_nav(self):
        self.create_book()
        data = self.add(voucher())
        items = self.submit(self.request_for())
        self.api('decision', self.rev, accept=True, **records(items)[0])
        self.assertEqual(self.api('ops', asof=END)['navBridge']['bookNet'], 0)
        self.assertEqual(len(self.workbook('je_book', self.rev)['原币与本位币']), 1)
        self.api('post', self.rev, **records(items, 1)[0])
        plan = self.approve_operation(type='plan', number='QA-PLAN', day=DAY, name='托管测试',
                                      vendor='QA', frequency='month', start=DAY, end=END,
                                      method='fixed', amount='12.34')
        accrual = self.approve_operation(type='accrue', number='QA-ACCRUE', day=END, period=END,
                                        plan=plan['id'])
        self.assertEqual(self.api('ops', asof=END)['navBridge']['bookNet'], 7125)
        self.api('post', self.rev, **records([accrual])[0])
        ledger = self.api('ledger', self.rev, month=MONTH)
        self.assertEqual((ledger['postedCount'], ledger['debit'], ledger['credit']), (2, 8359, 8359))
        self.assertEqual([e['kind'] for e in ledger['entries']], ['manual', 'op'])
        self.assertEqual(ledger['entries'][0]['je'], items[0]['payload']['je'])
        self.assertEqual(self.api('ops', asof=NEXT)['navBridge']['bookNet'], 7125)
        nav = self.api('ops', asof=END)['navBridge']
        self.assertTrue(nav['complete'])
        fields = ('cash', 'assets', 'liabilities', 'income', 'expenses', 'result', 'bookNet', 'diff')
        self.assertEqual([nav[k] for k in fields], [7125, 7125, 1234, 7125, 1234, 5891, 5891, 0])
        expected = {'银行存款': (0, 7125, 0, 7125), '利息收入': (0, 0, 7125, -7125),
                    '费用 · 托管测试': (0, 1234, 0, 1234), '预提费用': (0, 0, 1234, -1234)}
        self.assertEqual({a['name']: tuple(a[k] for k in ('opening', 'debit', 'credit', 'closing'))
                          for a in ledger['accounts']}, expected)
        self.assertEqual({a['name']: a['balance'] for a in nav['accounts']},
                         {k: v[-1] for k, v in expected.items()})
        je = self.workbook('je_book', self.rev)
        operating = self.workbook('book', self.prep)
        self.assertEqual(dict(je['核对'])['取数指纹'], ledger['signature'])
        self.assertEqual(dict(operating['口径'])['取数摘要'], ledger['signature'])
        for sheet in (je['试算平衡'], operating['科目试算']):
            self.assertEqual(len(sheet), 6)
            self.assertEqual({r[0]: tuple(Decimal(str(n)) * 100 for n in r[1:]) for r in sheet[1:]},
                             {**expected, '合计': (0, 8359, 8359, 0)})
        rows = je['原币与本位币'][1:]
        self.assertEqual(len(rows), 4)
        for i, r in enumerate(rows[:2]):
            self.assertEqual(r[:5], ('JE-000001', 'QA', voucher()['no'], DAY, i + 1))
            self.assertEqual(r[5:8], [('1101', '银行存款', 'D'), ('6101', '利息收入', 'C')][i])
            self.assertEqual(r[8:16], ('HKD', 78, 10, 7.125, 71.25, rate()['source'], data['_rev'],
                                        items[0]['payload']['je']['evidence']))
            self.assertEqual(r[17:20], ('经办01', '复核02', '复核02'))
        for r in rows[2:]:
            self.assertEqual(r[8:14], ('CNY', 12.34, None, None, 12.34, None))
        self.assertCountEqual(je['币种发生额'][1:], [
            ('银行存款', 'HKD', 78, 0, 10, 0, 71.25, 0), ('利息收入', 'HKD', 0, 78, 0, 10, 0, 71.25),
            ('费用 · 托管测试', 'CNY', 12.34, 0, 0, 0, 12.34, 0), ('预提费用', 'CNY', 0, 12.34, 0, 0, 0, 12.34)])
        self.assertEqual([(r[0], r[4], r[5], r[6]) for r in operating['凭证明细'][1:]],
                         [(r[0], r[6], r[12] if r[7] == 'D' else 0, r[12] if r[7] == 'C' else 0) for r in rows])

    def test_extracted_program_restarts_with_locked_snapshot(self):
        # Only these program trees are packed. No other workspace, demo or delivery package is read.
        login = self.new_actor('重启复核', 'review')
        initial = self.create_book()
        blob = b'QA-only,synthetic JE fixture,2026-09-02'
        sha = hashlib.sha256(blob).hexdigest()
        initial['stores']['sources'].append(dict(id=sha, sha256=sha, name='fixture.csv', size=len(blob),
                                                  content_b64=base64.b64encode(blob).decode()))
        self.write(initial)
        data = self.add(voucher())
        items = self.submit(self.request_for())
        self.api('je_review', self.rev, records=records(items), accept=True)
        self.api('je_post', self.rev, records=records(items, 1))
        s = self.api('ledger', month=MONTH)
        self.rev.close_period(fund=self.f, accept_warnings=True, month=MONTH, signature=s['signature'])
        ledger = self.api('ledger', month=MONTH)
        overview = self.api('je_overview')
        audit = self.workspace('audit')
        self.stop(self.proc)
        archive = self.work / '独立程序.zip'
        package = self.work / '异目录 解压副本'
        with zipfile.ZipFile(archive, 'x', compression=zipfile.ZIP_STORED) as z:
            z.write(ROOT / 'je-lock.json', 'je-lock.json')
            for folder in ('app', 'runtime'):
                for file in (ROOT / folder).rglob('*'):
                    if not file.is_file() or '__pycache__' in file.parts:
                        continue
                    self.assertTrue(file.resolve().is_relative_to(ROOT / folder))
                    self.assertNotIn(file.suffix.lower(), ('.sqlite', '.db', '.log', '.eml'))
                    z.write(file, file.relative_to(ROOT))
        with zipfile.ZipFile(archive) as z:
            self.assertIn('runtime/je-node.exe', z.namelist())
            self.assertIn('app/engines/je_guard.py', z.namelist())
            z.extractall(package)
        self.start(package)
        reader = login()
        self.assertEqual(self.workspace(client=reader), data)
        self.assertEqual(self.workspace('audit', client=reader), audit)
        self.assertEqual(self.api('je_overview', reader), overview)
        self.assertEqual(self.api('ledger', reader, month=MONTH), ledger)
        self.assertEqual(ledger['cutoff'], END)
        self.assertEqual(base64.b64decode(self.workspace('source', client=reader, id=sha)['content_b64']), blob)
        self.api('je_post', reader, 409, records=records(items, 1))
        self.assertEqual(self.api('ops', reader, asof=END)['navBridge']['bookNet'], 7125)
        self.assertEqual(dict(self.workbook('je_book', reader)['核对'])['取数指纹'], ledger['signature'])
        self.assertFalse((package / 'data').exists())
        self.assertFalse((package / 'demo-data').exists())

    def test_replay_bank_interest_one_cent_and_original_row(self):
        from je_guard import replay_accounting
        from openpyxl import Workbook

        data = self.create_book()
        stores = data['stores']
        book = Workbook()
        book.active.title = 'Cash report'
        book.active.append(['合成利息流水'])
        book.active.append(['Date', 'Amount', 'Currency', 'Bank', 'Account', 'Transaction Type'])
        book.active.append([DAY, 10, 'USD', 'QA Bank', '0007', 'Bank Interest Income'])
        stream = io.BytesIO()
        book.save(stream)
        book.close()
        blob = stream.getvalue()
        sha = hashlib.sha256(blob).hexdigest()
        name = 'QA-Interest.xlsx'
        stores['sources'].append(dict(id=sha, sha256=sha, name=name, size=len(blob),
                                       content_b64=base64.b64encode(blob).decode()))
        expr = dict(amount_expr='ROUND(ABS(amount_usd),2)', amount_orig_expr='ROUND(ABS(amount_rounded),2)',
                    currency_expr='currency', desc_expr='description', project_expr='project')
        stores['rules'].append(dict(id=4, book_id='b1', code='BANK_INTEREST', name='QA Interest',
                                    priority=10, enabled=True, action='voucher', direction='sign_flip',
                                    match_expr='account_name="Bank Interest Income"', tiny_policy='skip',
                                    pairing=dict(mode='none'), lines=[
                                        dict(expr, side='debit', account_expr='"1101"'),
                                        dict(expr, side='credit', account_expr='"6101"')]))
        bank = dict(book_id='b1', entity='QA', bank='QA Bank', acct='0007', currency='USD')
        stores['bank_accounts'].append(dict(bank, id=6, cash_code='1101', cash_name='银行存款'))
        stores['flows'].append(dict(bank, id=5, date=DAY, row=3, source_row=3, source_sheet='Cash report',
                                    source_id=sha, file_name=name, amount=10, amount_rounded=10, amount_usd=10,
                                    description='Synthetic Interest', account_name='Bank Interest Income', project=''))
        stores['checkpoints'] = [dict(bank, id=7, date='2026-09-01', checkpoint_type='opening', balance=100),
                                 dict(bank, id=8, date=END, checkpoint_type='ending', balance=110)]
        self.write(data)
        before = self.workspace()
        # Use the isolated 0092 calculation only to prepare a valid request. The service
        # must independently reject the balanced +1 cent change and accept the original.
        generated = replay_accounting(before, {}, dict(type='posting', scope=None, books=['b1']))
        self.assertEqual(len(generated['bank']), 1)
        original = generated['bank'][0]
        self.assertEqual(original['source_ids'], [5])
        self.assertEqual(original['source_rows'], [3])
        self.assertEqual([(x['dr_cr'], x['code'], x['amount_cents'], x['usd_cents']) for x in original['lines']],
                         [('D', '1101', 1000, 1000), ('C', '6101', 1000, 1000)])
        valid = deepcopy(before)
        valid['stores'].update(vouchers=generated['bank'], flows=generated['flows'])
        forged = deepcopy(valid)
        for entry in forged['stores']['vouchers'][0]['lines']:
            entry['amount_cents'] += 1
            entry['usd_cents'] += 1
        self.assertIn('复算不一致', self.write(forged, expected=422)['error'])
        self.assertEqual(self.workspace(), before)
        self.write(valid)
        saved = self.workspace()
        self.assertEqual(saved['stores']['flows'][0]['voucher_id'], original['id'])
        items = self.submit(self.request_for())
        ref = items[0]['payload']['je']
        self.assertEqual([(x['source_id'], x['source_row']) for x in ref['sourceRows']], [(sha, 3)])
        self.api('je_review', self.rev, records=records(items), accept=True)
        self.api('je_post', self.rev, records=records(items, 1))
        entry = self.api('ledger', self.rev, month=MONTH)['entries'][0]
        self.assertEqual(entry['je']['sourceRows'], ref['sourceRows'])
        self.assertEqual(entry['amount'], 7125)
        # A posted voucher alone cannot prove that the underlying bank period is reconciled.
        unsealed = self.api('ledger', self.rev, month=MONTH)
        self.assertTrue(any('0092' in v and 'QA' in v for v in unsealed['blocked']))
        self.api('close', self.rev, 409, month=MONTH, signature=unsealed['signature'])
        checks = {k: dict(status='na', count=0) for k in CHECKS}
        for field in ('bank_flows', 'bank_balances', 'bank_vouchers', 'bank_reports', 'quality'):
            checks[field] = dict(status='pass', count=2 if field == 'bank_balances' else 1)
        lock = dict(book_id='b1', cutoff=END, checks=checks, expected_rev=saved['_rev'])
        self.workspace('lock', client=self.rev, value=lock)
        self.rev.close_period(fund=self.f, accept_warnings=True, month=MONTH, signature=self.api('ledger', month=MONTH)['signature'])
        self.workspace('unlock', client=self.rev, expected=409,
                       value=dict(book_id='b1', expected_rev=self.workspace()['_rev'], reason='已锁总账'))
        detail = self.workbook('je_book', self.rev)['原币与本位币']
        self.assertEqual(len(detail), 3)
        for row in detail[1:]:
            cells = dict(zip(detail[0], row))
            self.assertEqual(str(cells['原件行']), '3')
            self.assertEqual(str(cells['流水内部 ID']), '5')
            self.assertEqual(cells['原表'], 'Cash report')
            self.assertEqual(cells['原文件 SHA-256'], sha)
        archived = self.workspace('source', id=sha, client=self.rev)
        self.assertEqual(base64.b64decode(archived['content_b64']), blob)
        viewer = self.make('只读原件复核', 'read')
        for path, params in (('je_overview', {}), ('ledger', dict(month=MONTH)), ('state', {})):
            self.assertNotIn(sha, str(self.api(path, viewer, **params)))

    def test_zero_usd_keeps_native_fen_without_changing_nav(self):
        self.create_book()
        self.add(voucher(lines=[line('D', '5101', 1, 0), line('C', '1101', 1, 0)]))
        items = self.submit(self.request_for())
        self.assertEqual(items[0]['payload']['amount'], 0)
        self.api('je_review', self.rev, records=records(items), accept=True)
        self.api('je_post', self.rev, records=records(items, 1))
        ledger = self.api('ledger', month=MONTH)
        self.assertEqual((ledger['postedCount'], ledger['debit'], ledger['credit']), (1, 0, 0))
        self.assertEqual([(x['native_currency'], x['native_cents'], x['usd_cents'], x['amount_cents'])
                          for x in ledger['entries'][0]['lines']], [('HKD', 1, 0, 0)] * 2)
        self.assertEqual(self.api('ops', asof=END)['navBridge']['bookNet'], 0)
        rows = self.workbook('je_book', self.rev)['原币与本位币'][1:]
        self.assertEqual([(r[8], r[9], r[10], r[12]) for r in rows], [('HKD', 0.01, 0, 0)] * 2)

    def test_configured_period_rejects_fabricated_checks(self):
        base = self.create_book(period_kind='month')
        attempt = deepcopy(base)
        # guard_history_reference forbids setting adoption dates via a normal business write.
        attempt['stores']['books'][0].update(operating_start='2026-09-01', review_through=END,
                                              history_reference=dict(start='2026-01-01', end='2026-08-31'))
        self.assertIn('启用日', self.write(attempt, expected=423)['error'])
        scope = dict(book_id='b1', kind='month', mode='generate', start='2026-09-01', end=END, categories=['bank'])
        self.write(base, scope=dict(scope, start=DAY), expected=422)
        self.write(base, scope=dict(scope, kind='quarter', start='2026-07-01'), expected=409)
        self.assertEqual(self.workspace(), base)
        data = self.add(voucher())
        checks = {name: dict(status='pass', count=1) for name in (*CHECKS, 'full_tb')}
        payload = dict(expected_rev=data['_rev'], book_id='b1', checks=checks, cutoff=END)
        self.workspace('lock', client=self.rev, value=dict(payload, cutoff='2026-09-29'), expected=422)
        refusal = self.workspace('lock', client=self.rev, value=payload, expected=422)
        self.assertIn('关账复算未通过', refusal['error'])
        self.assertEqual(self.workspace(), data)
        self.assertEqual(self.api('je_overview')['books'][0]['locked'], '')


if __name__ == '__main__':
    unittest.main()
