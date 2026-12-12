"""C07-01..03. Run with -B -m unittest discover -s tests -p test_contract_rules07.py -v.

HTTP only, one disposable synthetic organisation per test. Requests use yuan.
All monetary expectations below are integer fen, independent of the app's math.
"""
from pathlib import Path
import tempfile
import unittest

import test_http  # Import the module to keep discovery local to this file.


RECEIVED = '2026-10-15'
YEAR_ONE = '2027-10-15'
YEAR_TWO = '2028-10-14'  # 365 days after YEAR_ONE, including leap day.
ALL_FEES = dict(returnFees='yes', prefFees='yes', repayOrder='pro_rata', dayCount='ACT365')


class ContractRules07(unittest.TestCase):
    def setUp(self):
        folder = test_http.ROOT / '.qa' / 'contractqa'
        folder.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=folder, prefix='http-')
        self.addCleanup(tmp.cleanup)
        t = self.t = test_http.TestLocal()
        self.addCleanup(t.doCleanups)  # Stop HTTP before removing the test's own database.
        t.root = Path(tmp.name) / '合同样例'
        t.start()
        t.seeded()
        self.f, self.prep, self.rev = t.f, t.prep, t.rev
        self.lp, self.other, self.gp = t.lpids

    def state(self):
        return self.rev.post('state', fund=self.f)

    def person(self, day):
        people = self.rev.post('ops', fund=self.f, asof=day)['people']
        return next(p for p in people if p['id'] == self.lp)

    def row(self, payload, owner=None):
        matches = [r for r in payload['rows'] if r['interest'] == (owner or self.lp)]
        self.assertEqual(len(matches), 1, '应逐户唯一列示')
        return matches[0]

    def terms(self, number='T-01', day=RECEIVED, **options):
        return dict(type='terms', number=number, day=day, ref='合成协议第 7 条',
                    interest=self.lp, gp=self.gp, hurdle='8', carry='20', catchup='0', **options)

    def rule(self, number='F-01', day='2026-07-01', **options):
        rule = dict(type='fee_rule', number=number, day=day, ref='合成补充协议 ' + number,
                    interest=self.lp, rate='1.25', dayCount='QUARTER',
                    base='commitment', paymentOrder='pro_rata')
        return dict(rule, **options)

    def preview(self, data):
        return self.prep.post('op_preview', fund=self.f, data=data)

    def submit(self, data):
        preview = self.preview(data)
        item = self.prep.post('op_submit', fund=self.f, data=data, signature=preview['signature'])
        self.assertEqual((item['status'], item['creator'], item['payload']),
                         ('pending', self.prep.uid, preview))
        return item

    def review(self, item, path='op_review'):
        args = dict(fund=self.f, id=item['id'], version=item['version'], accept=True)
        self.prep.post(path, 403, **args)
        result = self.rev.post(path, **args)
        self.assertEqual((result['status'], result['reviewer'], result['version']),
                         ('approved', self.rev.uid, item['version'] + 1))
        self.assertEqual(result['payload'], item['payload'])
        return result

    def approve(self, data):
        return self.review(self.submit(data))

    def call_preview(self, **changes):
        args = dict(self.t.input, **changes)
        result = self.prep.post('preview', **args)
        rows = result['rows']
        self.assertEqual(len(rows), len({r['interest'] for r in rows}))
        self.assertEqual(sum(r['investment'] for r in rows), result['investment'])
        for r in rows:
            self.assertEqual(r['investment'] + r['fee'], r['due'])
        self.assertEqual(sum(r['due'] for r in rows), result['total'])
        return result

    def capital(self, **changes):
        preview = self.call_preview(**changes)
        item = self.prep.post('capital', **dict(self.t.input, **changes), signature=preview['signature'])
        self.assertEqual(item['payload'], preview)
        return self.review(item, 'decision')

    def post_entry(self, path, **fields):
        key = self.t.approved(path, **fields)
        self.rev.post('post', fund=self.f, id=key, version=2)
        return key

    def receive(self, call, amount='3300000', source='B-01', day=RECEIVED):
        return self.post_entry('journal', capital=call['id'], interest=self.lp,
                               amount=amount, source=source, day=day)

    def gain(self, amount='700000', day='2027-10-14'):
        self.post_entry('manual', number='SYN-GAIN', memo='合成收益', day=day,
                        lines=[dict(side='D', account='银行存款', amount=amount),
                               dict(side='C', account='投资收益', amount=amount)])

    def distribute(self, terms_id, amount='4000000', day=YEAR_ONE, number='D-01'):
        item = self.approve(dict(type='distribution', day=day, number=number,
                                 amount=amount, ref='合成分配决议'))
        self.rev.post('post', fund=self.f, id=item['id'], version=item['version'])
        batch = next(x for x in self.state()['distributions'] if x['id'] == item['id'])
        self.assertEqual(batch['rows'], item['payload']['rows'])
        gross = int(amount) * 100
        lp = self.row(batch)
        self.assertEqual((lp['gross'], lp['terms'], lp['net'], lp['catchup']),
                         (gross, terms_id, gross - lp['carry'], 0))
        self.assertEqual(sum(r['due'] for r in batch['rows']), gross)
        self.assertEqual(lp['due'], gross - lp['carry'])
        if lp['carry']:
            gp = self.row(batch, self.gp)
            self.assertEqual((gp['carryIn'], gp['due']), (lp['carry'], lp['carry']))
        return lp

    def mixed_call(self):
        call = self.capital()
        row = self.row(call['payload'])
        self.assertEqual((row['investment'], row['fee'], row['due']),
                         (300_000_000, 30_000_000, 330_000_000))
        self.receive(call)
        self.gain()

    def assert_layers(self, row, principal, preferred, carry, basis):
        self.assertEqual((row['principal'], row['preferred'], row['carry']),
                         (principal, preferred, carry))
        self.assertEqual(row.get('prefBase'), basis, '本次分配前优先基数（分）')

    def test_c07_01_legacy_defaults(self):
        self.mixed_call()
        terms = self.approve(self.terms())
        row = self.distribute(terms['id'])
        self.assertEqual((row['principal'], row['preferred'], row['carry']),
                         (330_000_000, 26_400_000, 8_720_000))

    def test_c07_01_all_fees_and_pending_amendment(self):
        self.mixed_call()
        first = self.approve(self.terms(**ALL_FEES))
        self.submit(self.terms('T-PENDING', '2026-11-01', prefFees='no'))
        row = self.distribute(first['id'])
        self.assert_layers(row, 330_000_000, 26_400_000, 8_720_000, 330_000_000)
        p = self.person(YEAR_ONE)
        self.assertEqual((p['paidInvestment'], p['paidFees']), (300_000_000, 30_000_000))

    def test_c07_01_only_investment_earns_preference(self):
        self.mixed_call()
        first = self.approve(self.terms())
        amended = self.approve(self.terms('T-02', '2026-11-01', returnFees='yes', prefFees='no'))
        self.assertEqual(self.person(RECEIVED)['termsId'], first['id'])
        self.assertEqual(self.person(YEAR_ONE)['termsId'], amended['id'])
        row = self.distribute(amended['id'])
        self.assert_layers(row, 330_000_000, 24_000_000, 9_200_000, 300_000_000)

    def test_c07_01_nonreturnable_fees(self):
        self.mixed_call()
        terms = self.approve(self.terms(returnFees='no', prefFees='no'))
        row = self.distribute(terms['id'])
        self.assert_layers(row, 300_000_000, 24_000_000, 15_200_000, 300_000_000)

    def test_c07_01_nonreturnable_fees_still_earn_preference(self):
        self.mixed_call()
        key = self.approve(self.terms(returnFees='no', prefFees='yes'))['id']
        row = self.distribute(key)
        self.assert_layers(row, 300_000_000, 26_400_000, 14_720_000, 330_000_000)

    def test_c07_01_act360(self):
        self.mixed_call()
        term = self.approve(self.terms(dayCount='ACT360'))
        row = self.distribute(term['id'])
        # 3,300,000 x 8% x 365 / 360, rounded once to fen.
        self.assert_layers(row, 330_000_000, 26_766_667, 8_646_667, 330_000_000)

    def test_c07_01_actact_crosses_leap_year(self):
        self.receive(self.capital(), day=YEAR_ONE)
        self.gain(day='2028-10-14')
        term = self.approve(self.terms(day=YEAR_ONE, dayCount='ACTACT'))
        row = self.distribute(term['id'], day='2028-10-15')
        # 2027-10-15 to 2028-10-15 comprises 78/365 + 288/366 years.
        self.assert_layers(row, 330_000_000, 26_415_414, 8_716_917, 330_000_000)

    def test_c07_01_bad_options_and_stale_terms(self):
        for field, value in [('returnFees', 'true'), ('prefFees', 'off'),
                             ('repayOrder', 'random'), ('dayCount', 'QUARTER')]:
            with self.subTest(field=field):
                self.prep.post('op_preview', 422, fund=self.f, data=self.terms(**{field: value}))
        signature = self.preview(self.terms(prefFees='yes'))['signature']
        self.prep.post('op_submit', 409, fund=self.f, data=self.terms(prefFees='no'),
                       signature=signature)
        self.assertNotIn('termsId', self.person(RECEIVED))

    def assert_paid(self, day, investment, fees):
        p = self.person(day)
        self.assertEqual((p.get('paidInvestment'), p.get('paidFees'), p['paid']),
                         (investment, fees, investment + fees), day)
        self.assertGreaterEqual(min(p['paidInvestment'], p['paidFees']), 0)
        return p

    def test_c07_02_pro_rata_two_receipts_reverse_and_replace(self):
        call = self.capital()
        first = self.receive(call, '1250000.01')
        # 125,000,001 fen x 10/11, then fees get the remaining fen.
        self.assert_paid(RECEIVED, 113_636_365, 11_363_636)
        self.receive(call, '2049999.99', 'B-02', '2026-10-16')
        self.assert_paid('2026-10-16', 300_000_000, 30_000_000)
        self.prep.post('journal', 422, fund=self.f, capital=call['id'], interest=self.lp,
                       source='B-OVER', day='2026-10-16', amount='0.01')
        reverse = self.t.approved('reverse', original=first, number='REV-01',
                                  memo='合成冲销', day='2026-10-17')
        self.assert_paid('2026-10-17', 300_000_000, 30_000_000)
        self.rev.post('post', fund=self.f, id=reverse, version=2)
        self.assert_paid('2026-10-16', 300_000_000, 30_000_000)
        self.assert_paid('2026-10-17', 186_363_635, 18_636_364)
        balance = self.state()['balances'][call['id']][self.lp]
        self.assertEqual((balance['cleared'], balance['remaining']), (204_999_999, 125_000_001))
        self.receive(call, '1250000.01', 'B-03', '2026-10-18')
        self.assert_paid('2026-10-18', 300_000_000, 30_000_000)
        self.assertEqual(self.state()['balances'][call['id']][self.lp]['remaining'], 0)

    def test_c07_02_split_pennies_and_final_residual(self):
        call = self.capital()
        self.receive(call, '0.05')
        self.assert_paid(RECEIVED, 5, 0)
        self.receive(call, '0.05', 'B-02', '2026-10-16')
        # Independent rounding of each five-fen receipt would leave fees at zero.
        self.assert_paid('2026-10-16', 9, 1)
        self.receive(call, '3299999.90', 'B-03', '2026-10-17')
        self.assert_paid('2026-10-17', 300_000_000, 30_000_000)

    def test_c07_02_two_value_dates_weight_investment_only(self):
        call = self.capital()
        self.receive(call, '1100000')
        self.receive(call, '2200000', 'B-02', '2027-01-23')
        self.assert_paid(RECEIVED, 100_000_000, 10_000_000)
        self.assert_paid('2027-01-23', 300_000_000, 30_000_000)
        self.gain()
        key = self.approve(self.terms(prefFees='no'))['id']
        row = self.distribute(key)
        # 8% x (1M x 365 days + 2M x 265 days) / 365.
        self.assert_layers(row, 330_000_000, 19_616_438, 10_076_712, 300_000_000)

    def test_c07_02_replacement_must_not_overfund_before_reversal(self):
        # The replacement would put 6.6M against a 3.3M call on Oct 16-19.
        self.check_historical_limit(RECEIVED, '3300000')

    def test_c07_02_backdate_must_respect_later_balance_by_one_fen(self):
        # A cent fits on the 16th, but would exceed the cap on the 18th and 19th.
        self.check_historical_limit('2026-10-18', '0.01')

    def test_c07_02_backdate_within_limit_is_valid(self):
        call = self.capital()
        original = self.receive(call, '1100000', day='2026-10-18')
        self.post_entry('reverse', original=original, number='REV-01',
                        memo='冲销第一笔', day='2026-10-20')
        self.receive(call, '2200000', 'B-02', '2026-10-16')
        self.assert_paid('2026-10-16', 200_000_000, 20_000_000)
        self.assert_paid('2026-10-18', 300_000_000, 30_000_000)
        self.assert_paid('2026-10-20', 200_000_000, 20_000_000)

    def check_historical_limit(self, original_day, replacement):
        call = self.capital()
        original = self.receive(call, day=original_day)
        self.post_entry('reverse', original=original, number='REV-01',
                        memo='第 20 日冲销', day='2026-10-20')
        self.assert_paid('2026-10-19', 300_000_000, 30_000_000)
        self.assert_paid('2026-10-20', 0, 0)
        # Reject on entry, review or posting. Never retry the same write.
        before = self.rev.post('ledger', fund=self.f, month='2026-10')
        rejected = False
        try:
            self.receive(call, replacement, 'B-TOO-EARLY', '2026-10-16')
        except AssertionError as exc:
            detail = exc.args[0]
            if (not isinstance(detail, tuple) or len(detail) != 4
                    or detail[0] not in ('journal', 'decision', 'post')
                    or detail[1] != 200 or detail[2] not in (409, 422)):
                raise
            rejected = True
        after = self.rev.post('ledger', fund=self.f, month='2026-10')
        with self.subTest(check='禁止超额过账'):
            self.assertEqual(after['postedCount'], before['postedCount'],
                             '冲销前倒签的替代收款不应过账')
            self.assertEqual(after['signature'], before['signature'])
            self.assertTrue(rejected, '超额应被明确拒绝')
        with self.subTest(check='冲销前原实缴可读'):
            self.assert_paid('2026-10-19', 300_000_000, 30_000_000)
        with self.subTest(check='冲销后实缴清零且可读'):
            self.assert_paid('2026-10-20', 0, 0)

    def frozen_order(self, order, later, paid_first, paid_remaining):
        rule = self.approve(self.rule(rate='2', paymentOrder=order))
        call = self.capital(feeMode='contract')
        row = self.row(call['payload'])
        self.assertEqual((row['paymentOrder'], row['paymentRule']), (order, rule['id']))
        self.approve(self.rule('F-02', '2026-10-16', rate='2', paymentOrder=later))
        first = self.receive(call, '3100000', day='2026-10-17')
        self.assert_paid('2026-10-17', *paid_first)
        self.receive(call, '200000', 'B-02', '2026-10-18')
        self.assert_paid('2026-10-18', 300_000_000, 30_000_000)
        self.post_entry('reverse', original=first, number='REV-01',
                        memo='冲销首笔后仅剩第二笔', day='2026-10-19')
        self.assert_paid('2026-10-19', *paid_remaining)
        saved = next(x for x in self.state()['items'] if x['id'] == call['id'])
        self.assertEqual(saved['payload'], call['payload'])

    def test_c07_02_frozen_fee_first(self):
        self.frozen_order('fee_first', 'investment_first',
                          (280_000_000, 30_000_000), (0, 20_000_000))

    def test_c07_02_frozen_investment_first(self):
        self.frozen_order('investment_first', 'fee_first',
                          (300_000_000, 10_000_000), (20_000_000, 0))

    def partial_return(self, order, remaining_investment, preferred, carry):
        self.mixed_call()
        key = self.approve(self.terms(returnFees='yes', prefFees='no', repayOrder=order))['id']
        first = self.distribute(key, '1100000')
        self.assert_layers(first, 110_000_000, 0, 0, 300_000_000)
        self.assertEqual((first['principalInvestment'], first['principalFees']),
                         (300_000_000 - remaining_investment, remaining_investment - 190_000_000))
        # Year one accrues 240,000 yuan. Year two accrues only on unreturned investment.
        second = self.distribute(key, '2700000', YEAR_TWO, 'D-02')
        self.assert_layers(second, 220_000_000, preferred, carry, remaining_investment)
        self.assertEqual(second['priorReturned'], 110_000_000)
        final = self.distribute(key, '200000', '2029-10-14', 'D-03')
        self.assert_layers(final, 0, 0, 4_000_000, 0)
        p = self.person('2029-10-14')
        self.assertEqual((p['returned'], p['pref'], p['carry']),
                         (330_000_000, preferred, carry + 4_000_000))
        self.assertEqual(p['paid'] - p['returned'], 0)

    def test_c07_02_partial_return_pro_rata(self):
        self.partial_return('pro_rata', 200_000_000, 40_000_000, 2_000_000)

    def test_c07_02_partial_return_fee_first(self):
        self.partial_return('fee_first', 220_000_000, 41_600_000, 1_680_000)

    def test_c07_02_partial_return_investment_first(self):
        self.partial_return('investment_first', 190_000_000, 39_200_000, 2_160_000)

    def test_c07_02_unpaid_preference_only(self):
        self.mixed_call()
        key = self.approve(self.terms())['id']
        first = self.distribute(key, '3400000')
        self.assert_layers(first, 330_000_000, 10_000_000, 0, 330_000_000)
        second = self.distribute(key, '600000', YEAR_TWO, 'D-02')
        self.assert_layers(second, 0, 16_400_000, 8_720_000, 0)
        self.assertEqual(second['priorPref'], 10_000_000)
        self.assertEqual(self.person(YEAR_TWO)['pref'], 26_400_000)

    def assert_segments(self, row, expected):
        fields = ('start', 'end', 'days', 'base', 'principal', 'rate', 'dayCount', 'amount', 'rule')
        self.assertIn('feeSegments', row)
        segments = row['feeSegments']
        self.assertEqual([tuple(s[k] for k in fields) for s in segments], expected)
        self.assertEqual(row['fee'], sum(part['amount'] for part in segments))
        for part in segments:
            self.assertTrue(part['ref'].strip())
            self.assertTrue(part['number'].strip())

    def test_c07_03_legacy_quarter_and_waiver(self):
        original = self.call_preview()
        self.assertEqual(original['total'], 544_250_000)
        self.assertEqual([self.row(original, owner)['fee'] for owner in self.t.lpids],
                         [30_000_000, 14_250_000, 0])
        first = self.approve(self.rule())
        waived = self.approve(self.rule('F-WAIVE', interest=self.other, rate='0'))
        posted = self.capital(feeMode='contract')['payload']
        self.assertEqual(posted['total'], 518_750_000)
        self.assert_segments(self.row(posted), [
            ('2026-07-01', '2026-09-30', 92, 'commitment', 6_000_000_000, 125,
             'QUARTER', 18_750_000, first['id'])])
        self.assert_segments(self.row(posted, self.other), [
            ('2026-07-01', '2026-09-30', 92, 'commitment', 3_800_000_000, 0,
             'QUARTER', 0, waived['id'])])
        self.assertEqual(self.row(posted, self.other)['due'], 190_000_000)
        self.assertEqual(self.row(posted, self.gp)['fee'], 0)

    def test_c07_03_rate_change_signed_preview_and_billed_period(self):
        first = self.approve(self.rule(rate='2', dayCount='ACT365'))
        before = self.call_preview(feeMode='contract')
        self.assertEqual(self.row(before)['fee'], 30_246_575)
        edit = self.submit(self.rule('F-02', '2026-08-01', dayCount='ACT365'))
        self.assertEqual(self.call_preview(feeMode='contract'), before)
        self.review(edit)
        self.prep.post('capital', 409, **self.t.input, feeMode='contract', signature=before['signature'])
        call = self.capital(feeMode='contract')
        row = self.row(call['payload'])
        # Round each rate segment to cents: the combined unrounded figure differs by a cent.
        self.assert_segments(row, [
            ('2026-07-01', '2026-07-31', 31, 'commitment', 6_000_000_000, 200,
             'ACT365', 10_191_781, first['id']),
            ('2026-08-01', '2026-09-30', 61, 'commitment', 6_000_000_000, 125,
             'ACT365', 12_534_247, edit['id'])])
        self.assertEqual([(s['number'], s['ref']) for s in row['feeSegments']],
                         [('F-01', '合成补充协议 F-01'), ('F-02', '合成补充协议 F-02')])
        self.assertEqual((row['fee'], call['payload']['total']), (22_726_028, 536_976_028))
        self.prep.post('op_preview', 409, fund=self.f, data=self.rule('F-LATE', '2026-09-01'))
        self.submit(self.rule('F-03', '2026-10-01', rate='0'))
        saved = next(x for x in self.state()['items'] if x['id'] == call['id'])
        self.assertEqual(saved['payload'], call['payload'])
        self.prep.post('preview', 409, **dict(self.t.input, number='CC-DUP', feeMode='contract'))

    def test_c07_03_pending_call_stale_on_approved_change(self):
        self.approve(self.rule())
        args = dict(self.t.input, feeMode='contract')
        before = self.call_preview(feeMode='contract')
        pending = self.prep.post('capital', **args, signature=before['signature'])
        self.approve(self.rule('F-02', '2026-08-01', rate='0'))
        self.rev.post('decision', 409, fund=self.f, id=pending['id'], version=1, accept=True)
        record = next(x for x in self.state()['items'] if x['id'] == pending['id'])
        self.assertEqual((record['status'], record['payload']), ('pending', before))

    def test_c07_03_mid_quarter_admission(self):
        day = '2026-08-15'
        late = self.t.approved('interest', name='合成新入伙人', code='LP-LATE', kind='LP',
                               commit='10000000', rate='2', clause='期中入伙', effective=day)
        self.approve(dict(type='kyc', interest=late, day=day, number='K-LATE', ref='合成准入',
                          category='person', identity='sample', signer='sample',
                          suitability='checked', clearance='passed', screening='checked',
                          signed=day, expires='2029-12-31'))
        self.prep.post('op_preview', 409, fund=self.f, data=self.rule(day='2026-08-14', interest=late))
        # 47 of the 92 days in Q3. An ordinary 2% quarter would be 50,000 yuan.
        preview = self.call_preview(feeMode='contract', investment='0')
        self.assert_segments(self.row(preview, late), [
            (day, '2026-09-30', 47, 'commitment', 1_000_000_000, 200,
             'QUARTER', 2_554_348, late)])
        rule = self.approve(self.rule(day=day, interest=late, rate='3.65', dayCount='ACT365'))
        call = self.capital(feeMode='contract', investment='0')['payload']
        self.assert_segments(self.row(call, late), [
            (day, '2026-09-30', 47, 'commitment', 1_000_000_000, 365,
             'ACT365', 4_700_000, rule['id'])])
        self.assertEqual(call['total'], 48_950_000)

    def test_c07_03_act360_and_leap_year_actact(self):
        first = self.approve(self.rule(dayCount='ACT360'))
        second = self.approve(self.rule('F-02', '2028-01-01', dayCount='ACTACT'))
        q3 = self.capital(feeMode='contract')['payload']
        self.assert_segments(self.row(q3), [
            ('2026-07-01', '2026-09-30', 92, 'commitment', 6_000_000_000, 125,
             'ACT360', 19_166_667, first['id'])])
        q1 = self.capital(feeMode='contract', number='CC-LEAP', quarter='2028-Q1',
                          due='2028-04-15', investment='0')['payload']
        self.assert_segments(self.row(q1), [
            ('2028-01-01', '2028-03-31', 91, 'commitment', 6_000_000_000, 125,
             'ACTACT', 18_647_541, second['id'])])

    def test_c07_03_invested_and_unfunded_exclude_fee_receipts(self):
        self.receive(self.capital())
        # LP0 received 3.3M on October 15. Only 3M is investment.
        first = self.approve(self.rule('F-INV', '2026-10-01', base='invested',
                                      rate='3.65', dayCount='ACT365'))
        args = dict(number='CC-Q4', quarter='2026-Q4', due='2027-01-15',
                    investment='0', feeMode='contract')
        invested = self.call_preview(**args)
        self.assert_segments(self.row(invested), [
            ('2026-10-01', '2026-10-14', 14, 'invested', 0, 365, 'ACT365', 0, first['id']),
            ('2026-10-15', '2026-12-31', 78, 'invested', 300_000_000, 365,
             'ACT365', 2_340_000, first['id'])])
        second = self.approve(self.rule('F-UNF', '2026-11-01', base='unfunded',
                                       rate='3.65', dayCount='ACT365'))
        changed = self.capital(**args)['payload']
        self.assert_segments(self.row(changed), [
            ('2026-10-01', '2026-10-14', 14, 'invested', 0, 365, 'ACT365', 0, first['id']),
            ('2026-10-15', '2026-10-31', 17, 'invested', 300_000_000, 365,
             'ACT365', 510_000, first['id']),
            ('2026-11-01', '2026-12-31', 61, 'unfunded', 5_700_000_000, 365,
             'ACT365', 34_770_000, second['id'])])
        self.assertEqual(self.row(changed)['fee'], 35_280_000)

    def test_c07_03_exclusion_reallocates_and_binds_reason(self):
        changes = dict(feeMode='contract', excluded=[self.other], exclusionReason='合成协议第 8 条')
        preview = self.call_preview(**changes)
        self.assertEqual({r['interest'] for r in preview['rows']}, {self.lp, self.gp})
        # Reweight investment 60:2 using largest remainder. No fee for excluded LP1.
        self.assertEqual((self.row(preview)['investment'], self.row(preview, self.gp)['investment']),
                         (483_870_968, 16_129_032))
        self.assertEqual((self.row(preview)['fee'], preview['total']), (30_000_000, 530_000_000))
        args = dict(self.t.input, **changes)
        self.prep.post('capital', 409, **dict(args, exclusionReason='更改依据'),
                       signature=preview['signature'])
        call = self.capital(**changes)
        self.assertEqual((call['payload']['excluded'], call['payload']['exclusionReason']),
                         ([self.other], '合成协议第 8 条'))
        self.assertNotIn(self.other, self.state()['balances'][call['id']])
        self.prep.post('journal', 422, fund=self.f, capital=call['id'], interest=self.other,
                       source='B-EXCLUDED', amount='1', day=RECEIVED)
        # The excluded interest can still be billed once on a disjoint call.
        separate = self.capital(number='CC-09', investment='0', feeMode='contract',
                                excluded=[self.lp, self.gp], exclusionReason='仅剩 LP1')['payload']
        self.assertEqual((len(separate['rows']), self.row(separate, self.other)['due']),
                         (1, 14_250_000))

    def test_c07_03_invalid_exclusions_and_fee_mode(self):
        for label, fields in [
                ('missing reason', dict(excluded=[self.other])),
                ('blank reason', dict(excluded=[self.other], exclusionReason='   ')),
                ('wrong type', dict(excluded=self.other, exclusionReason='依据')),
                ('duplicate', dict(excluded=[self.other, self.other], exclusionReason='依据')),
                ('unknown', dict(excluded=['NO-SUCH-INTEREST'], exclusionReason='依据')),
                ('none left', dict(excluded=self.t.lpids, exclusionReason='依据')),
                ('unknown mode', dict(feeMode='unsupported'))]:
            with self.subTest(case=label):
                self.prep.post('preview', 422, **dict(self.t.input, **fields))
        self.assertFalse(any(x['kind'] == 'capital' for x in self.state()['items']))

    def test_c07_03_invalid_rule_and_rejected_amendment(self):
        rule = self.rule()
        self.preview(rule)  # Unknown event must not masquerade as successful validation.
        for field, value in [('rate', '-1'), ('rate', '100.01'), ('rate', '1.255'),
                             ('base', 'nav'), ('dayCount', 'ACT366'),
                             ('paymentOrder', 'other'), ('ref', '   ')]:
            with self.subTest(field=field, value=value):
                self.prep.post('op_preview', 422, fund=self.f, data=dict(rule, **{field: value}))
        self.prep.post('op_preview', 404, fund=self.f, data=dict(rule, interest='unknown'))
        self.prep.post('op_submit', 409, fund=self.f, data=dict(rule, rate='0'),
                       signature=self.preview(rule)['signature'])
        before = self.call_preview(feeMode='contract')
        pending = self.submit(rule)
        self.assertEqual(self.call_preview(feeMode='contract'), before)
        result = self.rev.post('op_review', fund=self.f, id=pending['id'], version=1,
                               accept=False, note='缺补充协议签字')
        self.assertEqual(result['status'], 'returned')
        self.rev.post('op_review', 409, fund=self.f, id=pending['id'], version=1, accept=True)
        self.assertEqual(self.call_preview(feeMode='contract'), before)

    def test_c07_03_five_roles_and_fund_boundary(self):
        reader = self.t.make('合同只读', 'read')
        ir = self.t.make('合同分发', 'ir')
        denied = (reader, ir, self.t.admin)
        for data in (self.terms(), self.rule()):
            with self.subTest(event=data['type']):
                sig = self.preview(data)['signature']
                self.prep.post('op_preview', 403, fund=self.t.other, data=data)
                for client in (*denied, self.rev):
                    client.post('op_preview', 403, fund=self.f, data=data)
                    client.post('op_submit', 403, fund=self.f, data=data, signature=sig)
                item = self.submit(data)
                for client in denied:
                    client.post('op_review', 403, fund=self.f, id=item['id'], version=1, accept=True)
                self.review(item)
                self.rev.post('op_review', 409, fund=self.f, id=item['id'], version=1, accept=True)
        args = dict(self.t.input, feeMode='contract')
        sig = self.call_preview(feeMode='contract')['signature']
        for client in (*denied, self.rev):
            client.post('preview', 403, **args)
            client.post('capital', 403, **args, signature=sig)
        call = self.prep.post('capital', **args, signature=sig)
        for client in denied:
            client.post('decision', 403, fund=self.f, id=call['id'], version=1, accept=True)
        self.review(call, 'decision')
        self.assertEqual(reader.post('ops', fund=self.f, asof=RECEIVED)['people'],
                         self.rev.post('ops', fund=self.f, asof=RECEIVED)['people'])
        ir.post('ops', 403, fund=self.f, asof=RECEIVED)
        self.t.admin.post('ops', 403, fund=self.f, asof=RECEIVED)
