r"""P07 · 分户补偿利息代收代付。仅回环 HTTP，每例独立合成账。

.\runtime\python.exe -B -m unittest discover -s tests -p test_premium07.py -v
请求金额用元，预期金额均为整数分，不调用应用的计息、余额或净值函数。
"""
from pathlib import Path
import tempfile
import unittest

import test_contract_rules07 as rules
import test_http


START = '2026-07-08'
END = '2026-10-16'  # 含首不含尾，共 100 天。100,000 元 × 3.65% × 100/365 = 1,000 元。
MONTH_END = '2026-10-31'
ACCOUNT = '代收补偿利息'
RECEIPT = 'premium_receipt'
PAYOUT = 'premium_payout'


class Premium07(unittest.TestCase):
    def setUp(self):
        folder = test_http.ROOT / '.qa' / 'premium7'
        folder.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=folder, prefix='http-')
        self.addCleanup(tmp.cleanup)
        c = self.c = rules.ContractRules07()
        t = self.t = c.t = test_http.TestLocal()
        self.addCleanup(t.doCleanups)
        t.root = Path(tmp.name) / '合成代收代付'
        t.start()
        t.seeded()
        self.f, self.prep, self.rev = c.f, c.prep, c.rev = t.f, t.prep, t.rev
        self.payer, self.recipient, self.gp = c.lp, c.other, c.gp = t.lpids

    def terms(self, **changes):
        data = self.c.terms('P07-T', START, premium='3.65', base='100000', start=START,
                            end=END, purpose='合成补偿', premiumMode='agency',
                            beneficiaryId=self.recipient)
        return dict(data, **changes)

    def agency(self, **changes):
        return self.c.approve(self.terms(**changes))['id']

    @staticmethod
    def transfer(key, number, amount, day=END, kind=RECEIPT, **changes):
        data = dict(type=kind, number=number, day=day, ref='合成收付单 ' + number,
                    bank='BANK-' + number, termsId=key, amount=amount)
        return dict(data, **changes)

    def ops(self, day=MONTH_END, client=None):
        return (client or self.rev).post('ops', fund=self.f, asof=day)

    def ledger(self, month='2026-10'):
        return self.rev.post('ledger', fund=self.f, month=month)

    def reject(self, data, status=409):
        self.prep.post('op_preview', status, fund=self.f, data=data)

    def post(self, item):
        return self.rev.post('post', fund=self.f, id=item['id'], version=item['version'])

    def book(self, data):
        item = self.c.approve(data)
        self.post(item)
        return item

    def test_quote_and_pending_terms_leave_no_agency_balance(self):
        quote = self.terms(beneficiary='合成试算受益人')
        del quote['premiumMode'], quote['beneficiaryId']
        approved = self.c.approve(quote)
        self.assertEqual((approved['payload']['premium'], approved['payload']['lines']),
                         (100_000, []))
        self.reject(self.transfer(approved['id'], 'QUOTE', '1'), 404)
        item = self.c.submit(self.terms(day='2026-07-09', number='T-NEW'))
        self.reject(self.transfer(item['id'], 'PENDING', '1'), 404)
        before = self.ops()
        self.assertEqual((before['premiums'], before['premiumHeld'], before['cash']), ([], 0, 0))
        agency = self.c.review(item)
        self.assertEqual(agency['payload']['lines'], [])
        self.rev.post('post', 422, fund=self.f, id=agency['id'], version=agency['version'])
        self.assertEqual(self.ops('2026-07-08')['premiums'], [])
        row, = self.ops()['premiums']
        self.assertEqual((row['id'], row['amount'], row['outstanding'], row['held']),
                         (agency['id'], 100_000, 100_000, 0))
        self.assertEqual(self.ops()['navBridge']['net'], before['navBridge']['net'])
        self.assertEqual(self.ledger()['postedCount'], 0)

    def test_missing_and_invalid_inputs_return_client_errors(self):
        self.c.preview(self.terms())
        for field, value in [('start', ''), ('end', '2026-02-30'), ('end', START),
                             ('end', '2026-07-07'), ('base', '0'), ('premium', '100.01'),
                             ('premium', '0'), ('premium', ''), ('purpose', ' '),
                             ('premiumDays', 'ACT366'), ('premiumMode', 'other')]:
            with self.subTest(field=field, value=value):
                self.reject(self.terms(**{field: value}), 422)
        key = self.agency()
        self.c.preview(self.transfer(key, 'VALID', '0.01'))
        for invalid in ('', self.payer, 'INACTIVE-TERMS'):
            with self.subTest(termsId=invalid):
                self.reject(self.transfer(invalid, 'NO-TERMS', '1'), 404)
        for field, value in [('amount', ''), ('amount', '0'), ('amount', '-1'),
                             ('amount', '0.001'), ('amount', 'NaN'), ('bank', ' '),
                             ('ref', ''), ('day', '2026-10-32')]:
            with self.subTest(field=field, value=value):
                data = self.transfer(key, 'BAD', '1')
                data[field] = value
                self.reject(data, 422)
        self.assertEqual(self.ledger()['postedCount'], 0)

    def test_year_fractions_rounding_and_signed_terms(self):
        # 跨年 ACT/ACT 取 78/365 + 288/366，合计后才舍入到分。
        for options, expected in [
                ({}, 100_000), (dict(premiumDays='ACT365'), 100_000),
                (dict(premiumDays='ACT360'), 101_389),
                (dict(start='2027-10-15', end='2028-10-15', premiumDays='ACTACT'), 365_213),
                (dict(start='2027-10-15', end='2028-10-15', premiumDays='ACT365'), 366_000),
                (dict(base='50', end='2026-07-09'), 1)]:
            with self.subTest(options=options):
                result = self.c.preview(self.terms(**options))
                self.assertEqual((result['premium'], result['lines']), (expected, []))
        self.reject(self.terms(base='49.99', end='2026-07-09'), 422)
        signed = self.c.preview(self.terms())['signature']
        self.prep.post('op_submit', 409, fund=self.f, signature=signed,
                       data=self.terms(premiumDays='ACT360'))
        self.assertEqual(self.ops()['premiums'], [])

    def test_eligibility_and_effective_dates(self):
        future = self.t.approved('interest', name='合成待生效', code='P07-LATE', kind='LP',
                                 commit='1000', rate='0', clause='合成', effective='2026-11-01')
        for fields, status in [
                (dict(interest=self.gp), 422), (dict(beneficiaryId=self.payer), 422),
                (dict(beneficiaryId=self.gp), 422), (dict(beneficiaryId=future), 422),
                (dict(beneficiaryId=''), 404), (dict(beneficiaryId='NO-SUCH-LP'), 404),
                (dict(beneficiary='改用手填收款人'), 422)]:
            with self.subTest(fields=fields):
                self.reject(self.terms(**fields), status)
        key = self.agency(day='2026-10-20')
        self.reject(self.transfer(key, 'EARLY', '1', '2026-10-19'), 404)
        self.book(self.transfer(key, 'DUE', '1', '2026-10-20'))
        self.assertEqual(self.ops('2026-10-19')['premiums'], [])
        self.assert_single(key, 100, 0, '2026-10-20', inactive=(future,))

    def assert_single(self, key, received, paid, day=MONTH_END, inactive=()):
        s = self.ops(day)
        row, = s['premiums']
        held = received - paid
        self.assertEqual((row['id'], row['payer'], row['beneficiary'], row['amount'],
                          row['received'], row['paid'], row['outstanding'], row['held']),
                         (key, self.payer, self.recipient, 100_000,
                          received, paid, 100_000 - received, held), day)
        self.assertEqual((s['premiumHeld'], s['cash'], s['available']), (held, held, 0), day)
        expected = {self.payer: (received, 0), self.recipient: (0, paid), self.gp: (0, 0)}
        self.assertEqual({a['id'] for a in s['people'] if a['status'] == 'future'}, set(inactive))
        expected.update({i: (0, 0) for i in inactive})
        self.assertEqual({a['id']: (a['premiumOut'], a['premiumIn']) for a in s['people']}, expected)
        self.assertTrue(all(a['paid'] == a['paidOut'] == 0 for a in s['people']))
        self.assertEqual((s['navBridge']['gross'], s['navBridge']['net']), (0, 0))

    def test_split_receipts_payouts_and_ledger_details(self):
        key = self.agency()
        self.reject(self.transfer(key, 'EARLY', '1', '2026-10-15'))
        self.reject(self.transfer(key, 'BEFORE', '0.01', kind=PAYOUT))
        self.reject(self.transfer(key, 'OVER', '1000.01'))
        movements = [
            ('R1', END, RECEIPT, '333.33', 33_333, 0),
            ('P1', '2026-10-17', PAYOUT, '133.32', 33_333, 13_332),
            ('R2', '2026-10-18', RECEIPT, '666.67', 100_000, 13_332),
            ('P2', '2026-10-19', PAYOUT, '866.67', 100_000, 99_999),
            ('P3', '2026-10-20', PAYOUT, '0.01', 100_000, 100_000)]
        last_in = last_out = 0
        for seq, (number, day, kind, amount, received, paid) in enumerate(movements, 1):
            data = self.transfer(key, number, amount, day, kind)
            approved = self.c.approve(data)
            self.assert_single(key, last_in, last_out, day)
            self.assertEqual(self.post(approved)['seq'], seq)
            self.assert_single(key, received, paid, day)
            entry = self.ledger()['entries'][-1]
            n = received - last_in + paid - last_out
            self.assertEqual((entry['item'], entry['day'], entry['source'], entry['amount']),
                             (approved['id'], day, number, n))
            self.assertNotEqual(entry['maker'], entry['reviewer'])
            self.assertEqual(entry['lines'], approved['payload']['lines'])
            debit, credit = ('银行存款', ACCOUNT) if kind == RECEIPT else (ACCOUNT, '银行存款')
            self.assertCountEqual([(l['account'], l['dr_cr'], l['amount_cents'], l['currency'],
                                    l['terms'], l['payer'], l['beneficiary']) for l in entry['lines']],
                                  [(a, dc, n, 'CNY', key, self.payer, self.recipient)
                                   for a, dc in [(debit, 'D'), (credit, 'C')]])
            if seq == 1:
                self.reject(self.transfer(key, 'EXCESS-R', '666.68'))
                self.reject(self.transfer(key, 'EXCESS-P', '333.34', kind=PAYOUT))
            last_in, last_out = received, paid
        self.reject(self.transfer(key, 'EXTRA-R', '0.01', MONTH_END))
        self.reject(self.transfer(key, 'EXTRA-P', '0.01', MONTH_END, PAYOUT))
        self.assert_single(key, 0, 0, '2026-10-15')
        for _, day, _, _, received, paid in movements:
            self.assert_single(key, received, paid, day)
        gl = self.ledger()
        self.assertEqual((gl['postedCount'], gl['debit'], gl['credit']), (5, 200_000, 200_000))
        self.assertEqual({r['name']: r['closing'] for r in gl['accounts']},
                         {'银行存款': 0, ACCOUNT: 0})

    def test_no_backdating_or_replacement_until_settled(self):
        key = self.agency()
        new = self.terms(number='P07-NEXT', day=MONTH_END, start=END, end=MONTH_END)
        self.reject(new)
        self.book(self.transfer(key, 'R1', '500', '2026-10-18'))
        self.reject(self.transfer(key, 'BACK-R', '1', '2026-10-17'))
        self.book(self.transfer(key, 'P1', '100', '2026-10-20', PAYOUT))
        # 两笔倒签在当日均有余额，单纯额度校验无法拒绝。
        self.reject(self.transfer(key, 'BACK-R2', '1', '2026-10-19'))
        self.reject(self.transfer(key, 'BACK-P', '1', '2026-10-19', PAYOUT))
        self.book(self.transfer(key, 'R2', '500', '2026-10-21'))
        self.reject(new)
        self.book(self.transfer(key, 'P2', '900', '2026-10-21', PAYOUT))
        self.reject(dict(new, start='2026-10-15'))
        next_key = self.c.approve(new)['id']
        self.assertEqual({r['id']: (r['outstanding'], r['held']) for r in self.ops()['premiums']},
                         {key: (0, 0), next_key: (15_000, 0)})

    def test_kyc_rechecked_for_both_parties_at_each_stage(self):
        key = self.agency()
        self.book(self.transfer(key, 'R0', '300'))
        pending = self.c.submit(self.transfer(key, 'R1', '100', '2026-10-18'))
        approved = self.c.approve(self.transfer(key, 'P1', '100', '2026-10-18', PAYOUT))
        self.c.approve(dict(type='freeze', number='FREEZE-A', interest=self.payer,
                            day='2026-10-17', ref='合成暂停准入'))
        self.rev.post('op_review', 409, fund=self.f, id=pending['id'],
                      version=pending['version'], accept=True)
        self.rev.post('post', 409, fund=self.f, id=approved['id'], version=approved['version'])
        for kind in (RECEIPT, PAYOUT):
            self.reject(self.transfer(key, 'FROZEN', '1', '2026-10-18', kind))
        self.c.approve(dict(type='kyc', interest=self.payer, number='RENEW-A', day='2026-10-19',
                            ref='合成更新', category='person', identity='sample', signer='sample',
                            suitability='checked', clearance='passed', screening='checked',
                            signed='2026-10-19', expires='2026-10-21'))
        self.book(self.transfer(key, 'P2', '100', '2026-10-21', PAYOUT))
        self.reject(self.transfer(key, 'EXPIRED', '1', '2026-10-22'))
        self.c.approve(dict(type='kyc', interest=self.payer, number='RENEW-B', day='2026-10-23',
                            ref='合成更新', category='person', identity='sample', signer='sample',
                            suitability='checked', clearance='passed', screening='checked',
                            signed='2026-10-23', expires='2027-01-01'))
        self.c.approve(dict(type='freeze', number='FREEZE-B', interest=self.recipient,
                            day='2026-10-23', ref='合成暂停准入'))
        for kind in (RECEIPT, PAYOUT):
            self.reject(self.transfer(key, 'FROZEN-B', '1', MONTH_END, kind))
        self.assert_single(key, 30_000, 10_000)
        self.assertEqual(self.ledger()['postedCount'], 2)

    def test_separate_payers_and_bank_references(self):
        first = self.agency()
        second = self.agency(number='T-OTHER', interest=self.recipient, beneficiaryId=self.payer)
        call = self.c.capital()
        self.c.receive(call, '100', 'CAPITAL-01')
        self.reject(self.transfer(first, 'DUP-CAP', '1', bank=' capital-01 '))
        pending = self.c.submit(self.transfer(first, 'R1', '200'))
        self.reject(self.transfer(second, 'DUP-PENDING', '1', bank='bank-r1'))
        self.post(self.c.review(pending))
        self.prep.post('journal', 409, fund=self.f, capital=call['id'], interest=self.payer,
                       source='bank-r1', amount='1', day=END)
        self.reject(self.transfer(first, 'DUP', '1', kind=PAYOUT, bank=' BANK-r1 '))
        self.reject(self.transfer(second, 'WRONG', '0.01', kind=PAYOUT))
        self.book(self.transfer(second, 'R2', '80'))
        self.reject(self.transfer(second, 'POOL', '80.01', kind=PAYOUT))
        self.book(self.transfer(second, 'P2', '50', kind=PAYOUT))
        self.book(self.transfer(first, 'P1', '100', kind=PAYOUT))
        s = self.ops()
        self.assertEqual({r['id']: (r['received'], r['paid'], r['outstanding'], r['held'])
                          for r in s['premiums']},
                         {first: (20_000, 10_000, 80_000, 10_000), second: (8_000, 5_000, 92_000, 3_000)})
        self.assertEqual((s['cash'], s['premiumHeld'], s['available']), (23_000, 13_000, 10_000))
        self.assertEqual({a['id']: (a['premiumIn'], a['premiumOut']) for a in s['people']},
                         {self.payer: (5_000, 20_000), self.recipient: (10_000, 8_000), self.gp: (0, 0)})
        self.assertEqual(self.ledger()['postedCount'], 5)

    def test_cross_fund_real_ids_and_authorized_foreign_clients(self):
        key = self.agency()
        other = rules.ContractRules07()
        other.f = self.t.other
        # TestLocal.make 仅在调用时按 t.f 授权。新建另一基金两名用户后立即恢复。
        self.t.f = other.f
        try:
            other.prep = self.t.make('乙基金经办', 'prepare')
            other.rev = self.t.make('乙基金复核', 'review')
        finally:
            self.t.f = self.f
        foreign = other.review(other.prep.post(
            'interest', fund=other.f, name='另一基金合成LP', code='LP1', kind='LP',
            commit='2000', rate='0', clause='合成协议', effective='2026-01-01'), 'decision')
        self.reject(self.terms(number='T-X', interest=self.recipient, beneficiaryId=foreign['id']), 404)
        data = self.transfer(key, 'X', '1')
        self.prep.post('op_preview', 403, fund=other.f, data=data)
        other.prep.post('op_preview', 404, fund=other.f, data=data)
        other.rev.post('ops', 403, fund=self.f, asof=MONTH_END)
        pending = self.c.submit(data)
        other.rev.post('op_review', 404, fund=other.f, id=pending['id'],
                       version=pending['version'], accept=True)
        approved = self.c.review(pending)
        other.rev.post('post', 404, fund=other.f, id=approved['id'], version=approved['version'])
        self.post(approved)
        self.assert_single(key, 100, 0)
        self.assertEqual(other.rev.post('ops', fund=other.f, asof=MONTH_END)['premiums'], [])
        self.assertEqual(other.rev.post('ledger', fund=other.f, month='2026-10')['postedCount'], 0)

    def test_five_roles_review_post_return_and_redaction(self):
        reader, ir = self.t.make('代收只读', 'read'), self.t.make('代收分发', 'ir')
        restricted = (reader, ir, self.t.admin)
        key = self.agency()
        for kind, number in [(RECEIPT, 'R1'), (PAYOUT, 'P1')]:
            data = self.transfer(key, number, '123.45', kind=kind)
            sig = self.c.preview(data)['signature']
            for user in (*restricted, self.rev):
                user.post('op_preview', 403, fund=self.f, data=data)
                user.post('op_submit', 403, fund=self.f, data=data, signature=sig)
            self.prep.post('op_submit', 409, fund=self.f, data=dict(data, amount='123.44'),
                           signature=sig)
            pending = self.c.submit(data)
            action = dict(fund=self.f, id=pending['id'], version=pending['version'])
            self.rev.post('post', 409, **action)
            for user in restricted:
                user.post('op_review', 403, **action, accept=True)
            approved = self.c.review(pending)
            self.rev.post('op_review', 409, **action, accept=True)
            self.rev.post('post', 409, **action)
            action['version'] = approved['version']
            for user in (*restricted, self.prep):
                user.post('post', 403, **action)
            self.post(approved)
            self.rev.post('post', 409, **action)
            self.rev.post('op_return', 409, **action, note='不得撤销已过账事项')
        rejected = self.c.submit(self.transfer(key, 'RETURN', '1'))
        self.rev.post('op_review', fund=self.f, id=rejected['id'], version=rejected['version'],
                      accept=False, note='未附完整合成依据')
        view = self.ops(client=reader)
        self.assertEqual(view['premiums'], self.ops()['premiums'])
        names = {a['id']: a['name'] for a in view['people']}
        row, = view['premiums']
        self.assertEqual((names[row['payer']], names[row['beneficiary']]), ('样例甲', '样例乙'))
        self.assertNotIn(rejected['id'], [r['id'] for r in view['records']])
        for record in view['records']:
            self.assertNotIn('bank', record['payload'])
            self.assertNotIn('data', record['payload'])
        for user in (ir, self.t.admin):
            user.post('ops', 403, fund=self.f, asof=MONTH_END)
        self.assert_single(key, 12_345, 12_345)
        self.assertEqual(self.ledger()['postedCount'], 2)

    def test_two_reviewers_same_version_and_stale_balance(self):
        # 仅同一临时账的两条 HTTP 请求并发，不并行启动服务或测试组。
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        key = self.agency()
        other = self.t.make('代收复核乙', 'review')
        first = self.c.submit(self.transfer(key, 'R-FIRST', '700'))
        competing = self.c.approve(self.transfer(key, 'R-SECOND', '300.01'))
        stale = self.transfer(key, 'R-THIRD', '1')
        signature = self.c.preview(stale)['signature']

        def race(path, ids, version, **params):
            gate = Barrier(2, timeout=10)

            def send(client, item_id):
                gate.wait()
                try:
                    client.post(path, fund=self.f, id=item_id, version=version, **params)
                except AssertionError as exc:
                    error = exc.args[0]
                    if not isinstance(error, tuple) or error[:3] != (path, 200, 409):
                        raise
                    return 409
                return 200

            with ThreadPoolExecutor(max_workers=2) as pool:
                self.assertCountEqual(list(pool.map(send, [self.rev, other], ids)), [200, 409])

        same_item = [first['id'], first['id']]
        race('op_review', same_item, first['version'], accept=True)
        self.assert_single(key, 0, 0)
        race('post', same_item, first['version'] + 1)
        self.rev.post('post', 409, fund=self.f, id=competing['id'], version=competing['version'])
        self.prep.post('op_submit', 409, fund=self.f, data=stale, signature=signature)
        self.assert_single(key, 70_000, 0)
        self.assertEqual([e['item'] for e in self.ledger()['entries']], [first['id']])

        # 两个不同流水各付 400.01 元，共用 700 元代收余额，只可有一笔过账。
        payments = [self.c.approve(self.transfer(key, n, '400.01', kind=PAYOUT)) for n in ('P-A', 'P-B')]
        self.assertEqual(payments[0]['version'], payments[1]['version'])
        ids = [p['id'] for p in payments]
        race('post', ids, payments[0]['version'])
        self.assert_single(key, 70_000, 40_001)
        entries = self.ledger()['entries']
        self.assertEqual(len(entries), 2)
        self.assertIn(entries[-1]['item'], ids)

    def test_closed_period_and_next_month_opening(self):
        key = self.agency()
        item = self.book(self.transfer(key, 'R', '250'))
        self.prep.post('reverse', 409, fund=self.f, original=item['id'], number='REV',
                       day=MONTH_END, memo='禁止普通冲销更改代收款')
        self.prep.post('manual', 409, fund=self.f, number='BYPASS', day=MONTH_END,
                       memo='代收款另行手工挂账', lines=[
                           dict(side='D', account='银行存款', amount='1'),
                           dict(side='C', account=ACCOUNT, amount='1')])
        payout = self.transfer(key, 'P', '100', MONTH_END, PAYOUT)
        approved = self.c.approve(payout)
        gl = self.ledger()
        self.assertIn('P', gl['blocked'])
        self.rev.post('close', 409, fund=self.f, month='2026-10', signature=gl['signature'])
        self.post(approved)
        before = self.ledger()
        in_october = self.transfer(key, 'IN-OCT', '0.01', MONTH_END)
        sig = self.c.preview(in_october)['signature']
        self.rev.close_period(accept_warnings=True, fund=self.f, month='2026-10', signature=before['signature'])
        self.reject(in_october)
        self.prep.post('op_submit', 409, fund=self.f, data=in_october, signature=sig)
        self.reject(self.transfer(key, 'OUT-OCT', '0.01', MONTH_END, PAYOUT))
        self.book(self.transfer(key, 'OUT-NOV', '150', '2026-11-01', PAYOUT))
        self.assertEqual(self.ledger()['signature'], before['signature'])
        self.assert_single(key, 25_000, 10_000)
        self.assert_single(key, 25_000, 25_000, '2026-11-01')
        gl = self.ledger('2026-11')
        self.assertEqual(gl['cutoff'], MONTH_END)
        self.assertEqual({a['name']: (a['opening'], a['closing']) for a in gl['accounts']},
                         {'银行存款': (15_000, 0), ACCOUNT: (-15_000, 0)})

    def test_cash_restricted_alongside_fees_and_declared_distribution(self):
        key = self.agency()
        self.c.receive(self.c.capital(), '1000')
        plan = self.c.approve(dict(type='plan', number='PLAN', ref='合成服务费', day=START,
                                   name='服务费', vendor='合成供应商', start=START, end='2026-07-31',
                                   method='fixed', frequency='month', amount='100'))
        self.book(dict(type='accrue', number='FEE', day='2026-10-15', ref='合成计提',
                       plan=plan['id'], period='2026-07-31'))
        dist = dict(type='distribution', number='D1', day=END, ref='合成分配', amount='200')
        self.book(dist)
        self.book(self.transfer(key, 'R', '400'))
        s = self.ops()
        self.assertEqual((s['cash'], s['premiumHeld'], s['feesDue'], s['reserved'], s['available']),
                         (140_000, 40_000, 10_000, 20_000, 70_000))
        self.reject(dict(dist, number='D-OVER', amount='700.01'))
        self.book(dict(dist, number='D2', amount='700'))
        self.assertEqual(self.ops()['available'], 0)
        self.book(self.transfer(key, 'P', '400', kind=PAYOUT))
        s = self.ops()
        self.assertEqual((s['cash'], s['premiumHeld'], s['feesDue'], s['reserved'], s['available']),
                         (100_000, 0, 10_000, 90_000, 0))

    def test_funded_nav_carry_portfolio_and_equity_unchanged(self):
        key = self.agency(hurdle='0')
        self.c.receive(self.c.capital(), '10000')
        project = self.c.approve(dict(type='project', number='PRJ', ref='合成投决', day=START,
                                      name='合成标的', instrument='股权', approval='通过',
                                      contract='合成协议', conditions='齐备', limit='4000'))['id']
        common = dict(project=project, ref='合成标的', day=END)
        self.book(dict(common, type='buy', number='BUY', trade=END, units='10',
                       amount='4000', bank='PROJECT-BUY'))
        mark = self.c.approve(dict(common, type='mark', number='FV', amount='9000'))
        self.assertEqual(mark['payload']['lines'], [])
        self.book(dict(common, type='dividend', number='DIV', amount='1000', bank='PROJECT-DIV'))
        # 10,000 实缴 + 5,000 未实现收益 + 1,000 分红。20% Carry 计提 1,200 元。
        accrual = self.book(dict(type='carry_accrual', number='CARRY', day=END, ref='合成计提'))
        self.assertEqual((accrual['payload']['pool'], accrual['payload']['target']),
                         (1_600_000, 120_000))
        before = self.ops()
        report = self.rev.post('financials', fund=self.f, month='2026-10')
        self.assertEqual(before['projects'][0]['realized'], 100_000)
        self.assertEqual(sum(r['net'] for r in report['capital']), 1_480_000)
        self.assertEqual(next(r['nav'] for r in before['metrics'] if r['scope'] == 'fund'), 1_480_000)
        fields = ('commit', 'paid', 'paidInvestment', 'paidFees', 'basis', 'flows',
                  'returned', 'paidOut', 'unpaid', 'carryAccrued')

        def equity(s):
            return {p['id']: tuple(p[k] for k in fields) for p in s['people']}

        for kind, number, amount, held in [(RECEIPT, 'R', '200.01', 20_001),
                                            (PAYOUT, 'P', '25.02', 17_499)]:
            self.book(self.transfer(key, number, amount, '2026-10-17', kind))
            s = self.ops()
            b = s['navBridge']
            self.assertTrue(b['complete'])
            self.assertEqual((s['cash'], s['premiumHeld'], s['available']), (700_000 + held, held, 700_000))
            self.assertEqual((b['gross'], b['bookNet'], b['net'], b['estimatedCarry'], b['carryBalance'],
                              b['adjustment'], b['diff'], b['provisionDiff']),
                             (1_600_000, 1_480_000, 1_480_000, 120_000, 120_000, 0, 0, 0))
            self.assertEqual((b['assets'], b['liabilities']), (1_100_000 + held, 120_000 + held))
            row, = [a for a in b['accounts'] if a['name'] == ACCOUNT]
            self.assertEqual((row['category'], row['balance']), ('liability', -held))
            self.assertEqual(equity(s), equity(before))
            self.assertEqual(s['projects'], before['projects'])
            self.assertEqual(s['metrics'], before['metrics'])
        self.rev.close_period(accept_warnings=True, fund=self.f, month='2026-10', signature=self.ledger()['signature'])
        after = self.rev.post('financials', fund=self.f, month='2026-10')
        self.assertEqual(after['blockers'], [])
        for section in ('income', 'portfolio', 'performance'):
            self.assertEqual(after[section], report[section], section)
        self.assertEqual({r['id']: (r['commit'], r['paid'], r['gross'], r['net'], r['carry'])
                          for r in after['capital']},
                         {r['id']: (r['commit'], r['paid'], r['gross'], r['net'], r['carry'])
                          for r in report['capital']})
        flows = after['cash']
        self.assertEqual((flows['groups'][RECEIPT], flows['groups'][PAYOUT], flows['closing'],
                          flows['diff'], after['income']['diff']), (20_001, -2_502, 717_499, 0, 0))
