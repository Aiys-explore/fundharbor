"""C07 supplemental regression tests. Run with -B -m unittest discover -s tests
-p test_contract_addenda07.py -v. Real loopback HTTP, synthetic data only.
Requests use yuan. Expected balances and fees are integer fen.
"""
from pathlib import Path
import tempfile
import unittest

import test_contract_rules07 as rules
import test_http


class ContractAddenda07(unittest.TestCase):
    def setUp(self):
        folder = test_http.ROOT / '.qa' / 'contract-check7'
        folder.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=folder, prefix='http-')
        self.addCleanup(tmp.cleanup)
        # Reuse the original HTTP helpers without inheriting its test methods.
        c = self.c = rules.ContractRules07()
        t = c.t = test_http.TestLocal()
        self.addCleanup(t.doCleanups)
        t.root = Path(tmp.name) / '合成合同'
        t.start()
        t.seeded()
        c.f, c.prep, c.rev = t.f, t.prep, t.rev
        c.lp, c.other, c.gp = t.lpids

    def ledger(self):
        return self.c.rev.post('ledger', fund=self.c.f, month='2026-10')

    def reverse(self, original, day, number='REV-A'):
        return self.c.post_entry('reverse', original=original, number=number,
                                 day=day, memo='合成收款冲销')

    def check_people(self, day, first, second):
        c = self.c
        snapshot = c.rev.post('ops', fund=c.f, asof=day)
        expected = {c.lp: first, c.other: second, c.gp: (0, 0)}
        self.assertEqual({p['id']: (p['paidInvestment'], p['paidFees'], p['paid'])
                          for p in snapshot['people']},
                         {key: (i, f, i + f) for key, (i, f) in expected.items()}, day)
        self.assertEqual(snapshot['cash'], sum(i + f for i, f in expected.values()), day)

    def test_c07_01_two_lp_terms_versions_and_one_gp(self):
        c = self.c
        call = c.capital()
        c.receive(call)
        c.post_entry('journal', capital=call['id'], interest=c.other, amount='2042500',
                     source='B-OTHER', day=rules.RECEIVED)
        first = c.approve(c.terms('TA-1', prefFees='yes'))
        second = c.approve(dict(c.terms('TB-1', prefFees='yes'), interest=c.other))
        changed = c.approve(c.terms('TA-2', '2026-11-01', prefFees='no'))
        c.submit(dict(c.terms('TB-2', '2026-11-01', prefFees='no'), interest=c.other))
        for at, active in [('2026-10-31', first), ('2026-11-01', changed)]:
            people = c.rev.post('ops', fund=c.f, asof=at)['people']
            self.assertEqual({p['id']: p['termsId'] for p in people if p['kind'] == 'LP'},
                             {c.lp: active['id'], c.other: second['id']})
        # Pool = 120% of both funded amounts. Only LP0's fees stop earning preference.
        c.gain('1068500')
        dist = c.approve(dict(type='distribution', day=rules.YEAR_ONE, number='D-BOTH',
                              amount='6411000', ref='合成两户分配'))
        c.rev.post('post', fund=c.f, id=dist['id'], version=dist['version'])
        batch = next(d for d in c.state()['distributions'] if d['id'] == dist['id'])
        self.assertEqual(batch['rows'], dist['payload']['rows'])
        a, b, gp = (c.row(batch, owner) for owner in c.t.lpids)
        c.assert_layers(a, 330_000_000, 24_000_000, 8_400_000, 300_000_000)
        c.assert_layers(b, 204_250_000, 16_340_000, 4_902_000, 204_250_000)
        self.assertEqual((a['terms'], b['terms']), (changed['id'], second['id']))
        self.assertEqual((a['due'], b['due'], gp['carryIn'], gp['due']),
                         (387_600_000, 240_198_000, 13_302_000, 13_302_000))
        self.assertEqual(sum(r['due'] for r in batch['rows']), 641_100_000)

    def test_c07_02_same_day_replacement_only_after_post_five_roles(self):
        c = self.c
        reader, ir = c.t.make('合同查询', 'read'), c.t.make('合同分发', 'ir')
        denied = (reader, ir, c.t.admin)
        call = c.capital()
        old = c.receive(call)
        day = '2026-10-20'
        reversal = dict(fund=c.f, original=old, number='REV-A', day=day, memo='合成冲销')
        receipt = dict(fund=c.f, capital=call['id'], interest=c.lp, amount='3300000',
                       day=day, source='SAME-DAY')
        for user in (*denied, c.rev):
            user.post('reverse', 403, **reversal)
        rev = c.review(c.prep.post('reverse', **reversal), 'decision')
        c.prep.post('journal', 422, **receipt)
        c.assert_paid(day, 300_000_000, 30_000_000)
        c.rev.post('post', fund=c.f, id=rev['id'], version=rev['version'])
        c.assert_paid(day, 0, 0)
        for user in (*denied, c.rev):
            user.post('journal', 403, **receipt)
        new = c.prep.post('journal', **receipt)
        for user in denied:
            user.post('decision', 403, fund=c.f, id=new['id'], version=1, accept=True)
        approved = c.review(new, 'decision')
        posting = dict(fund=c.f, id=approved['id'], version=approved['version'])
        for user in (*denied, c.prep):
            user.post('post', 403, **posting)
        c.assert_paid(day, 0, 0)
        c.rev.post('post', **posting)
        c.rev.post('post', 409, **posting)
        c.assert_paid('2026-10-19', 300_000_000, 30_000_000)
        current = c.assert_paid(day, 300_000_000, 30_000_000)
        self.assertEqual([(m['number'], m['investment'], m['fee']) for m in current['funding']],
                         [('B-01', 300_000_000, 30_000_000), ('REV-A', -300_000_000, -30_000_000),
                          ('SAME-DAY', 300_000_000, 30_000_000)])
        people = reader.post('ops', fund=c.f, asof=day)['people']
        self.assertEqual(next(p for p in people if p['id'] == c.lp), current)
        self.assertEqual(self.ledger()['postedCount'], 3)
        self.assertEqual(c.state()['balances'][call['id']][c.lp],
                         dict(cleared=330_000_000, pending=0, remaining=0))

    def test_c07_02_visible_ir_balance_tracks_reversal_and_replacement(self):
        c = self.c
        ir = c.t.make('合成分发', 'ir')
        call = c.capital()
        original = c.receive(call)
        self.reverse(original, '2026-10-20')
        for stage, amount in [('reversed', 0), ('replaced', 330_000_000)]:
            if stage == 'replaced':
                c.receive(call, source='IR-REPLACE', day='2026-10-20')
            expected = dict(cleared=amount, pending=0, remaining=330_000_000 - amount)
            self.assertEqual(c.state()['balances'][call['id']][c.lp], expected)
            state = ir.post('state', fund=c.f)
            # IR may omit financial detail. Any disclosed amount or reversal
            # flag must reflect the posted reversal even if its journal is hidden.
            balance = state.get('balances', {}).get(call['id'], {}).get(c.lp)
            flags = [x['reversed'] for x in state.get('items', [])
                     if x['id'] == original and 'reversed' in x]
            with self.subTest(stage=stage):
                self.assertEqual((balance, flags), (expected if balance is not None else None,
                                                   [True] if flags else []))

    def test_c07_02_two_lp_independent_historical_limits(self):
        c = self.c
        call = c.capital()
        original_a = c.receive(call, day='2026-10-18')
        original_b = c.post_entry('journal', capital=call['id'], interest=c.other,
                                  amount='2042500', source='B-OTHER', day='2026-10-16')
        self.reverse(original_a, '2026-10-20')
        self.reverse(original_b, '2026-10-22', 'REV-B')
        # Both final balances are zero. Each LP still has a different full interval.
        before = self.ledger()
        for owner, day, conflict, source in [
                (c.lp, '2026-10-16', '2026-10-18', 'EXCESS-A'),
                (c.other, '2026-10-20', '2026-10-20', 'EXCESS-B')]:
            error = c.prep.post('journal', 409, fund=c.f, capital=call['id'], interest=owner,
                                amount='0.01', source=source, day=day)
            self.assertIn(conflict, error['error'])
        self.assertEqual(self.ledger(), before)
        a, b, zero = (300_000_000, 30_000_000), (190_000_000, 14_250_000), (0, 0)
        self.check_people('2026-10-16', zero, b)
        self.check_people('2026-10-19', a, b)
        self.check_people('2026-10-20', zero, b)
        self.check_people('2026-10-22', zero, zero)
        c.receive(call, source='FILL-A', day='2026-10-20')
        self.check_people('2026-10-21', a, b)
        self.check_people('2026-10-22', a, zero)
        c.post_entry('journal', capital=call['id'], interest=c.other, amount='2042500',
                     source='FILL-B', day='2026-10-22')
        self.check_people('2026-10-22', a, b)
        self.assertEqual(self.ledger()['postedCount'], 6)
        self.assertEqual(c.state()['balances'][call['id']], {
            c.lp: dict(cleared=330_000_000, pending=0, remaining=0),
            c.other: dict(cleared=204_250_000, pending=0, remaining=0),
            c.gp: dict(cleared=0, pending=0, remaining=10_000_000)})

    def test_c07_02_same_lp_overlapping_calls_have_separate_caps(self):
        c = self.c
        mixed = c.capital()
        other = c.capital(number='CC-OTHER', fee=False, investment='1000000')
        self.assertEqual(c.row(other['payload'])['due'], 60_000_000)
        self.reverse(c.receive(mixed, day='2026-10-18'), '2026-10-20')
        # The other call is entitled to a full 600,000 yuan on the very day
        # when the mixed call cannot accept even one additional cent.
        c.receive(other, amount='600000', source='B-OTHER', day='2026-10-19')
        c.prep.post('journal', 409, fund=c.f, capital=mixed['id'], interest=c.lp,
                    amount='0.01', source='EARLY-MIXED', day='2026-10-19')
        c.assert_paid('2026-10-18', 300_000_000, 30_000_000)
        c.assert_paid('2026-10-19', 360_000_000, 30_000_000)
        c.assert_paid('2026-10-20', 60_000_000, 0)
        balances = c.state()['balances']
        self.assertEqual(balances[mixed['id']][c.lp]['remaining'], 330_000_000)
        self.assertEqual(balances[other['id']][c.lp]['remaining'], 0)
        self.assertEqual(self.ledger()['postedCount'], 3)

    def test_c07_02_returned_correction_cannot_bypass_history(self):
        c = self.c
        call = c.capital()
        first = c.receive(call, day='2026-10-18')
        self.reverse(first, '2026-10-20')
        fields = dict(fund=c.f, capital=call['id'], interest=c.lp,
                      source='B-REVIEW', amount='1100000', day='2026-10-21')
        raw = c.prep.post('journal', **fields)
        returned = c.rev.post('decision', fund=c.f, id=raw['id'], version=1, accept=False,
                              note='合成更正收款日')
        before = c.state()
        self.assertEqual(before['balances'][call['id']][c.lp],
                         dict(cleared=0, pending=110_000_000, remaining=220_000_000))
        change = dict(fields, id=returned['id'], version=returned['version'],
                      note='按合成流水更正', amount='3300000', day='2026-10-16')
        error = c.prep.post('correct', 409, **change)
        self.assertIn('2026-10-18', error['error'])
        after = c.state()
        for key in ('items', 'balances', 'histories'):
            self.assertEqual(after[key], before[key], key)
        change['day'] = '2026-10-20'
        fixed = c.prep.post('correct', **change)
        self.assertEqual((fixed['id'], fixed['version'], fixed['status']), (raw['id'], 3, 'pending'))
        approved = c.review(fixed, 'decision')
        c.rev.post('post', fund=c.f, id=approved['id'], version=approved['version'])
        c.assert_paid('2026-10-17', 0, 0)
        c.assert_paid('2026-10-19', 300_000_000, 30_000_000)
        c.assert_paid('2026-10-20', 300_000_000, 30_000_000)
        self.assertEqual(self.ledger()['postedCount'], 3)

    def test_c07_02_same_day_roundtrip_then_earlier_replacement_remains_readable(self):
        c = self.c
        call = c.capital()
        day = '2026-10-18'
        self.reverse(c.receive(call, day=day), day)
        c.assert_paid(day, 0, 0)
        c.receive(call, source='EARLIER', day='2026-10-16')
        self.assertEqual(self.ledger()['postedCount'], 3)
        c.assert_paid('2026-10-15', 0, 0)
        c.assert_paid('2026-10-16', 300_000_000, 30_000_000)
        # The round-trip has zero exposure. Both original audit legs must survive.
        for at in (day, '2026-10-31'):
            with self.subTest(asof=at):
                person = c.assert_paid(at, 300_000_000, 30_000_000)
                self.assertCountEqual(
                    [(x['number'], x['day'], x['investment'], x['fee']) for x in person['funding']],
                    [('B-01', day, 300_000_000, 30_000_000),
                     ('REV-A', day, -300_000_000, -30_000_000),
                     ('EARLIER', '2026-10-16', 300_000_000, 30_000_000)])
        self.assertEqual(c.state()['balances'][call['id']][c.lp],
                         dict(cleared=330_000_000, pending=0, remaining=0))

    def test_c07_03_quarter_first_last_and_next_day(self):
        c = self.c
        first = c.approve(c.rule('F-OPEN', '2026-07-01', rate='3.65', dayCount='ACT365'))
        free = c.approve(c.rule('F-FREE', '2026-07-02', rate='0'))
        last = c.approve(c.rule('F-CLOSE', '2026-09-30', rate='3.6', dayCount='ACT360'))
        c.prep.post('op_preview', 409, fund=c.f, data=c.rule('F-DUP', '2026-09-30'))
        next_rule = c.approve(c.rule('F-NEXT', '2026-10-01', rate='2', paymentOrder='fee_first'))
        q3 = c.capital(feeMode='contract')['payload']
        row = c.row(q3)
        # Each chargeable day costs 60 million yuan x 0.01%. The new quarter
        # determines the October payment priority but contributes no Q3 fees.
        c.assert_segments(row, [
            ('2026-07-01', '2026-07-01', 1, 'commitment', 6_000_000_000, 365,
             'ACT365', 600_000, first['id']),
            ('2026-07-02', '2026-09-29', 90, 'commitment', 6_000_000_000, 0,
             'QUARTER', 0, free['id']),
            ('2026-09-30', '2026-09-30', 1, 'commitment', 6_000_000_000, 360,
             'ACT360', 600_000, last['id'])])
        self.assertEqual((row['paymentOrder'], row['paymentRule']), ('fee_first', next_rule['id']))
        self.assertEqual((row['fee'], c.row(q3, c.other)['fee'], q3['total']),
                         (1_200_000, 14_250_000, 515_450_000))
        q4 = c.capital(feeMode='contract', number='CC-NEXT', quarter='2026-Q4',
                       due='2027-01-15', investment='0')['payload']
        c.assert_segments(c.row(q4), [
            ('2026-10-01', '2026-12-31', 92, 'commitment', 6_000_000_000, 200,
             'QUARTER', 30_000_000, next_rule['id'])])
        self.assertEqual(q4['total'], 44_250_000)

    def test_c07_03_leap_day_single_day_and_quarter_proration(self):
        c = self.c
        jan = c.approve(c.rule('F-JAN', '2028-01-01', rate='3.66', dayCount='ACTACT'))
        leap = c.approve(c.rule('F-LEAP', '2028-02-29', rate='1.83', dayCount='ACTACT'))
        mar = c.approve(c.rule('F-MAR', '2028-03-01', rate='1.25', dayCount='QUARTER'))
        q1 = c.capital(feeMode='contract', number='CC-LEAP', quarter='2028-Q1',
                       due='2028-04-15', investment='0')['payload']
        # March = 18,750,000 fen x 31/91, rounded once.
        c.assert_segments(c.row(q1), [
            ('2028-01-01', '2028-02-28', 59, 'commitment', 6_000_000_000, 366,
             'ACTACT', 35_400_000, jan['id']),
            ('2028-02-29', '2028-02-29', 1, 'commitment', 6_000_000_000, 183,
             'ACTACT', 300_000, leap['id']),
            ('2028-03-01', '2028-03-31', 31, 'commitment', 6_000_000_000, 125,
             'QUARTER', 6_387_363, mar['id'])])
        self.assertEqual(q1['total'], 56_337_363)

    def test_c07_03_same_day_equal_replacement_preserves_invested_fee(self):
        c = self.c
        call = c.capital()
        old = c.receive(call)
        c.approve(c.rule('F-INV', '2026-10-01', rate='2', dayCount='ACT365', base='invested'))
        args = dict(feeMode='contract', number='CC-INV', quarter='2026-Q4',
                    due='2027-01-15', investment='0')
        before = c.row(c.call_preview(**args))
        # Same 3M investment, same 2% rate, same 78 days. A fictitious split
        # into 1 + 77 days loses a cent when each part is rounded separately.
        self.assertEqual(before['fee'], 1_282_192)
        self.assertEqual([(s['days'], s['principal']) for s in before['feeSegments']],
                         [(14, 0), (78, 300_000_000)])
        self.reverse(old, '2026-10-16')
        c.receive(call, source='SAME-AMOUNT', day='2026-10-16')
        for day in ('2026-10-15', '2026-10-16', '2026-12-31'):
            c.assert_paid(day, 300_000_000, 30_000_000)
        after = c.row(c.capital(**args)['payload'])
        self.assertEqual(after['fee'], before['fee'],
                         [(s['start'], s['days'], s['principal'], s['amount'])
                          for s in after['feeSegments']])
        self.assertEqual(after['feeSegments'], before['feeSegments'])

    def test_c07_03_changed_replacement_and_next_quarter_receipt(self):
        c = self.c
        call = c.capital()
        old = c.receive(call)
        rule = c.approve(c.rule('F-INV', '2026-10-01', rate='3.65', dayCount='ACT365',
                                base='invested'))
        args = dict(feeMode='contract', number='CC-INV', quarter='2026-Q4',
                    due='2027-01-15', investment='0')
        original = c.call_preview(**args)
        self.assertEqual(c.row(original)['fee'], 2_340_000)
        self.reverse(old, '2026-10-16')
        c.receive(call, '2200000', 'B-LESS', '2026-10-16')
        c.receive(call, '1100000', 'B-NEXT', '2027-01-01')
        c.prep.post('capital', 409, **dict(c.t.input, **args), signature=original['signature'])
        q4 = c.capital(**args)['payload']
        c.assert_segments(c.row(q4), [
            ('2026-10-01', '2026-10-14', 14, 'invested', 0, 365, 'ACT365', 0, rule['id']),
            ('2026-10-15', '2026-10-15', 1, 'invested', 300_000_000, 365,
             'ACT365', 30_000, rule['id']),
            ('2026-10-16', '2026-12-31', 77, 'invested', 200_000_000, 365,
             'ACT365', 1_540_000, rule['id'])])
        self.assertEqual(c.row(q4)['fee'], 1_570_000)
        q1 = c.capital(feeMode='contract', number='CC-NEW-YEAR', quarter='2027-Q1',
                       due='2027-04-15', investment='0')['payload']
        c.assert_segments(c.row(q1), [
            ('2027-01-01', '2027-03-31', 90, 'invested', 300_000_000, 365,
             'ACT365', 2_700_000, rule['id'])])
