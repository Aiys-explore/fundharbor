"""C07-04..06. Isolated HTTP workflows, synthetic CNY only, no Office or bank adapter."""
import json
import os
import secrets
import sys
import tempfile
import unittest
from decimal import Decimal
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import test_http
import test_roles_c as roles

DAY, START = roles.DAY, roles.START
QA = test_http.ROOT / '.qa' / 'carryqa'
ACCRUE, RELEASE = 'carry_accrual', 'carry_release'
# Yuan, in LP A / LP B order. Independent of the application's waterfall.
# (9m - 6m - 480k) * 20% and (5.7m - 3.8m - 228k) * 15%.
ZERO, FULL = (0, 0), (504_000, 250_800)
# A 1m noncash expense cuts gross allocations by 600k / 380k / 20k.
LOW = (384_000, 193_800)
NET = (8_496_000, 5_449_200, 300_000)
LOW_NET = (8_016_000, 5_126_200, 280_000)
POOL = 15_000_000


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='run-', dir=QA))
    print('carryqa:', evidence.relative_to(test_http.ROOT), file=sys.stderr)


class TestCarryCycle07(roles.Checks):
    # Reuse the public HTTP fixture, without discovering the other suite's tests
    # or writing to its module-level evidence directory.
    start = roles.TestRolesC.start
    stop = staticmethod(roles.TestRolesC.stop)
    setup_org = roles.TestRolesC.setup_org
    team = roles.TestRolesC.team
    approved = roles.TestRolesC.approved
    funded = roles.TestRolesC.funded
    terms = roles.TestRolesC.terms
    data = roles.TestRolesC.data
    preview = roles.TestRolesC.preview
    review = roles.TestRolesC.review
    post = roles.TestRolesC.post
    op = roles.TestRolesC.op
    ops = roles.TestRolesC.ops
    dist = roles.TestRolesC.dist
    payout = roles.TestRolesC.payout
    by_id = roles.TestRolesC.by_id

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(dir=evidence))
        self.enterContext(patch.dict(os.environ, TMP=tmp, TEMP=tmp, TMPDIR=tmp))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        self.root = Path(tmp) / 'Carry 合成样本'
        self.start()
        self.team()

    def record(self, label, **fields):
        with (evidence / (self._testMethodName + '.jsonl')).open('a', encoding='utf8') as out:
            print(json.dumps(dict(check=label, **fields), ensure_ascii=False), file=out)

    def command(self, item):
        return dict(fund=self.f, id=item['id'], version=item['version'])

    def ledger(self, day=DAY):
        book = self.rev.post('ledger', fund=self.f, month=day[:7])
        self.assertEqual(book['debit'], book['credit'])
        return book

    def balances(self, day=DAY):
        return {r['name']: r['closing'] for r in self.ledger(day)['accounts']}

    def assert_cash(self, s, *, cash=POOL, fees=0, reserved=0):
        for key, want in [('cash', cash), ('feesDue', fees), ('reserved', reserved),
                          ('available', cash - fees - reserved)]:
            self.amount(s['asof'] + ' ' + key, s[key], want)

    def assert_nav(self, s, expected):
        for key, want in zip(('fund', self.a, self.b, self.gp), (sum(expected), *expected)):
            m = self.by_id(s, 'metrics', key)
            self.amount(m['scope'] + ' NAV', m['nav'], want)

    def assert_balance(self, s, expected):
        self.assertIn('carryBalance', s, 'ops missing carryBalance')
        self.amount(s['asof'] + ' accrued Carry', s['carryBalance'], expected)
        bridge = s['navBridge']
        self.assertTrue(bridge['complete'], bridge)
        self.amount('bridge Carry', bridge['carryBalance'], expected)
        for key in ('diff', 'provisionDiff'):
            self.amount(key, bridge[key], 0)
        self.assertEqual(bridge['gross'], bridge['bookNet'] + roles.fen(expected))
        self.record('navBridge', asof=s['asof'], value=bridge)

    def assert_calc(self, calc, prior, target):
        self.assertCountEqual([r['interest'] for r in calc['rows']], [self.a, self.b])
        for key, old, new in zip((self.a, self.b, None), (*prior, sum(prior)), (*target, sum(target))):
            row = calc if key is None else next(r for r in calc['rows'] if r['interest'] == key)
            if key is not None:
                self.assertEqual(row['gp'], self.gp)
            for field, want in [('prior', old), ('target', new), ('delta', new - old)]:
                self.amount(f'{key or "fund"} {field}', row[field], want)

    def entry(self, item, change, turnover=None):
        entries = [r for r in self.ledger(item['payload']['day'])['entries'] if r['item'] == item['id']]
        self.assertEqual(len(entries), 1)
        entry, = entries
        self.assertNotEqual(entry['maker'], entry['reviewer'])
        self.assertEqual(entry['lines'], item['payload']['lines'])
        lines = entry['lines']
        self.assertNotIn('银行存款', {r['account'] for r in lines})
        # A correct total cannot hide a swapped beneficiary or a misposted LP adjustment.
        expected = []
        for row in item['payload']['rows']:
            if not row['delta']:
                continue
            self.assertTrue(row['terms'])
            for account, sign in [('业绩报酬费用', 1), ('预提业绩报酬', -1)]:
                expected.append((row['interest'], row['gp'], row['terms'], account, sign * row['delta']))
        actual = [(line['interest'], line['gp'], line['terms'], line['account'],
                   line['amount_cents'] * (1 if line['dr_cr'] == 'D' else -1)) for line in lines]
        self.assertCountEqual(actual, expected)
        self.record('journal attribution', source=entry['source'], signed_lines_fen=actual)
        for side in ('D', 'C'):
            self.amount(entry['source'] + ' ' + side,
                        sum(r['amount_cents'] for r in lines if r['dr_cr'] == side),
                        abs(change) if turnover is None else turnover)
        for side, name in [('D', '业绩报酬费用'), ('C', '预提业绩报酬')]:
            actual = sum(r['amount_cents'] * (1 if r['dr_cr'] == side else -1)
                         for r in lines if r['account'] == name)
            self.amount(name + ' movement', actual, change)
        return entry

    def book_carry(self, number='C07-FIRST', prior=ZERO, target=FULL, *, day=DAY, kind=ACCRUE):
        data = self.data(kind, number, day)
        preview = self.preview(data)
        self.assert_calc(preview, prior, target)
        item = self.review(data, preview)
        self.assert_calc(item['payload'], prior, target)
        self.post(item)
        self.entry(item, sum(target) - sum(prior))
        return item

    def charge(self):
        plan = self.op('plan', 'PLAN-07', DAY, name='Synthetic fee', vendor='QA', start=DAY,
                       end=DAY, frequency='month', method='fixed', amount='1000000')
        self.op('accrue', 'FEE-07', DAY, plan=plan, period=DAY)
        return plan

    def blocked(self, action, pattern, statuses=(409, 422)):
        """Accept a business block at the first protected step, never 'unknown event'."""
        with self.assertRaises(AssertionError, msg='operation unexpectedly succeeded') as caught:
            action()
        detail = caught.exception.args[0]
        self.assertIsInstance(detail, tuple, detail)
        path, expected, status, reason = detail
        self.record('blocked', endpoint=path, status=status, response=reason)
        self.assertEqual(expected, 200)
        self.assertIn(status, statuses, detail)
        self.assertNotRegex(reason, '事项或日期错误|输入格式错误|Invalid event')
        self.assertRegex(reason, pattern)

    def test_04_control_existing_waterfall(self):
        """Independent control: the existing 15m sample must work before testing new events."""
        self.funded()
        self.allocation(self.preview(self.dist())['rows'], roles.BASE, POOL, 'control')
        s = self.ops()
        self.assert_cash(s)
        self.assert_nav(s, NET)
        self.assertEqual(s['distributions'], [])
        self.assertEqual(self.ledger()['entries'], [])

    def test_04_preview_review_post_and_exports(self):
        self.funded()
        data = self.data(ACCRUE, 'PROVISION', DAY)
        before = self.ops()
        preview = self.preview(data)
        self.assert_calc(preview, ZERO, FULL)
        self.assert_balance(before, 0)
        self.amount('pre-posting estimate', before['navBridge']['estimatedCarry'], 754_800)
        self.amount('pre-posting adjustment', before['navBridge']['adjustment'], 754_800)
        pending = self.prep.post('op_submit', fund=self.f, data=data, signature=preview['signature'])
        self.assertEqual(pending['status'], 'pending')
        cmd = self.command(pending)
        self.prep.post('op_review', 403, accept=True, **cmd)
        self.assert_balance(self.ops(), 0)
        approved = self.rev.post('op_review', accept=True, **cmd)
        self.assertEqual(approved['status'], 'approved')
        self.assert_calc(approved['payload'], ZERO, FULL)
        self.assertEqual(approved['payload']['signature'], preview['signature'])
        self.prep.post('post', 403, **self.command(approved))
        waiting = self.ops()
        self.assert_balance(waiting, 0)
        self.assert_cash(waiting)
        self.assert_nav(waiting, NET)
        self.assertEqual(self.ledger()['entries'], [])
        self.post(approved)
        self.rev.post('post', 409, **self.command(approved))
        entry = self.entry(approved, 754_800)
        after = self.ops()
        self.assert_balance(after, 754_800)
        self.amount('before Carry', after['navBridge']['gross'], POOL)
        self.amount('no second accrual', after['navBridge']['adjustment'], 0)
        self.amount('after Carry', after['navBridge']['bookNet'], 14_245_200)
        self.assert_cash(after)
        self.assert_nav(after, NET)
        self.assertEqual(after['distributions'], [])
        self.assertEqual([p['flows'] for p in before['people']], [p['flows'] for p in after['people']])
        self.assertTrue(self.by_id(after, 'records', approved['id'])['posted'])
        self.assert_balance(self.ops('2025-12-31'), 0)

        # Read the actual HTTP downloads in memory. No installed spreadsheet app.
        from openpyxl import load_workbook
        raw = self.rev.post('book', fund=self.f, month=DAY[:7])
        (evidence / 'provision-ledger.xlsx').write_bytes(raw)
        wb = load_workbook(BytesIO(raw), data_only=True)
        try:
            self.record('ledger export', headers={sh.title: next(sh.values) for sh in wb})
            rows = [r for r in wb['凭证明细'].values if r[2] == data['number']]
            self.assertCountEqual([(r[4], r[5], r[6]) for r in rows],
                                  [(r['account'], r['amount_cents']/100 if r['dr_cr'] == 'D' else 0,
                                    r['amount_cents']/100 if r['dr_cr'] == 'C' else 0) for r in entry['lines']])
            self.assertEqual(sum(r[5] for r in rows), 754_800)
            self.assertEqual(sum(r[6] for r in rows), 754_800)
        finally:
            wb.close()
        raw = self.rev.post('op_report', fund=self.f, asof=DAY)
        (evidence / 'provision-ops.xlsx').write_bytes(raw)
        wb = load_workbook(BytesIO(raw), data_only=True)
        try:
            self.record('ops export', headers={sh.title: next(sh.values) for sh in wb})
            events = [r for r in wb['Events'].values if r[0] == data['number']]
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0][1:3], (DAY, ACCRUE))
            self.assertEqual(events[0][3], 754_800)
            self.assertEqual(events[0][4], data['ref'])
            performance = iter(wb['Performance'].values)
            headers = next(performance)
            nav = {r[headers.index('ID')]: r[headers.index('NAV')] for r in performance}
            self.assertEqual([nav[i] for i in ('fund', self.a, self.b, self.gp)], [14_245_200, *NET])
        finally:
            wb.close()

    def test_04_two_independent_previews_cannot_double_book(self):
        self.funded()
        a = self.data(ACCRUE, 'FIRST', DAY)
        b = self.data(ACCRUE, 'SECOND', DAY)
        first, second = self.preview(a), self.preview(b)
        self.assert_calc(first, ZERO, FULL)
        self.assert_calc(second, ZERO, FULL)
        original = self.review(a, first)
        # The second may be refused on submission, review or the final current-data check.
        def submit_both():
            try:
                competing = self.review(b, second)
            finally:
                self.post(original)
            self.post(competing)

        reason = '计提|重复|无差|相同|余额|变更|已变|试算|送审|处理中|[Cc]arry|[Ss]tale'
        self.blocked(submit_both, reason)
        self.blocked(lambda: self.preview(self.data(ACCRUE, 'FRESH-NUMBER', DAY)), reason)
        self.assertEqual([r['source'] for r in self.ledger()['entries']], ['FIRST'])
        self.assert_balance(self.ops(), 754_800)
        self.assert_cash(self.ops())

    def test_05_downward_adjustment_and_recovery_only_post_deltas(self):
        self.funded()
        first = self.book_carry()
        plan = self.charge()
        before = self.ops()
        self.assert_balance(before, 754_800)
        self.assert_cash(before, fees=1_000_000)
        self.assert_nav(before, LOW_NET)
        self.book_carry('DOWN', FULL, LOW)
        reduced = self.ops()
        self.assert_balance(reduced, 577_800)
        self.amount('adjusted gross', reduced['navBridge']['gross'], 14_000_000)
        self.amount('adjusted book', reduced['navBridge']['bookNet'], 13_422_200)
        self.assert_cash(reduced, fees=1_000_000)
        self.assert_nav(reduced, LOW_NET)
        (evidence / 'adjustment-ops.xlsx').write_bytes(self.rev.post('op_report', fund=self.f, asof=DAY))
        # The original accrual's debits and credits must now both reflect the lower target.
        def check_accounts(expected):
            balances = self.balances()
            for side, sign in [('D', 1), ('C', -1)]:
                names = {r['account'] for r in first['payload']['lines'] if r['dr_cr'] == side}
                self.amount(side + ' cumulative', sum(balances[k] for k in names), sign * expected)

        check_accounts(577_800)
        self.op('release', 'FEE-UNDO', DAY, plan=plan, amount='1000000')
        self.book_carry('UP', LOW, FULL)
        check_accounts(754_800)
        after = self.ops()
        self.assert_balance(after, 754_800)
        self.assert_cash(after)
        self.assert_nav(after, NET)

    def test_05_close_and_next_period_full_release(self):
        self.funded()
        first = self.book_carry()
        locked = '2026-01-31'
        release = self.data(RELEASE, 'LATE', locked)
        old = self.preview(release)
        self.assert_calc(old, FULL, ZERO)
        close = dict(fund=self.f, month=DAY[:7], signature=self.ledger()['signature'])
        self.prep.post('close', 403, **close)
        self.rev.close_period(accept_warnings=True, **close)
        self.assertEqual(self.ledger()['cutoff'], locked)
        for data in (release, self.data(ACCRUE, 'CLOSED', locked)):
            with self.subTest(kind=data['type']):
                self.blocked(lambda: self.preview(data), '锁|[Ll]ock', (409,))
        self.blocked(lambda: self.prep.post('op_submit', fund=self.f, data=release,
                                           signature=old['signature']), '锁|[Ll]ock', (409,))
        day = '2026-02-01'
        before = self.ops(day)
        self.book_carry('UNDO', FULL, ZERO, day=day, kind=RELEASE)
        after = self.ops(day)
        self.assert_balance(after, 0)
        self.assert_balance(self.ops(locked), 754_800)
        self.assertEqual(self.ledger()['signature'], close['signature'])
        self.assert_cash(after)
        self.assertEqual(self.by_id(after, 'metrics', 'fund')['nav'],
                         self.by_id(before, 'metrics', 'fund')['nav'])
        accounts = self.balances(day)
        for line in first['payload']['lines']:
            self.amount(line['account'], accounts[line['account']], 0)
        self.blocked(lambda: self.preview(self.data(RELEASE, 'UNDO-AGAIN', day)),
                     '计提|冲回|余额|[Cc]arry|[Rr]elease')

    def test_05_stale_at_submit_review_and_post(self):
        self.funded()
        data = self.data(ACCRUE, 'STALE-SUBMIT', DAY)
        stale = self.preview(data)
        plan = self.charge()
        self.prep.post('op_submit', 409, fund=self.f, data=data, signature=stale['signature'])
        data = self.data(ACCRUE, 'STALE-REVIEW', DAY)
        preview = self.preview(data)
        self.assert_calc(preview, ZERO, LOW)
        pending = self.prep.post('op_submit', fund=self.f, data=data, signature=preview['signature'])
        self.op('release', 'FEE-HALF', DAY, plan=plan, amount='500000')
        self.rev.post('op_review', 409, accept=True, **self.command(pending))
        self.prep.post('op_void', note='Recalculate', **self.command(pending))
        approved = self.review(self.data(ACCRUE, 'STALE-POST', DAY))
        self.assert_calc(approved['payload'], ZERO, (444_000, 222_300))
        self.op('release', 'FEE-REST', DAY, plan=plan, amount='500000')
        self.rev.post('post', 409, **self.command(approved))
        after = self.ops()
        self.assertFalse(self.by_id(after, 'records', approved['id'])['posted'])
        self.assert_balance(after, 0)
        self.assert_cash(after)
        self.assert_nav(after, NET)
        self.assertFalse(any(r['source'].startswith('STALE-') for r in self.ledger()['entries']))

    def test_05_full_distribution_reclassifies_then_simulated_payouts(self):
        self.funded()
        first = self.book_carry()
        data = self.dist()
        draft = self.preview(data)
        self.amount('releaseCarry', draft['releaseCarry'], 754_800)
        self.amount('declared carry', draft['carry'], 754_800)
        self.allocation(draft['rows'], roles.BASE, POOL, 'draft')
        item = self.review(data, draft)
        self.assert_balance(self.ops(), 754_800)
        self.assert_cash(self.ops())
        self.post(item)
        s = self.ops()
        posted = self.by_id(s, 'records', item['id'])
        self.amount('posted releaseCarry', posted['payload']['releaseCarry'], 754_800)
        self.assert_balance(s, 0)
        self.amount('book net of all payables', s['navBridge']['bookNet'], 0)
        self.assert_cash(s, reserved=POOL)
        self.assert_nav(s, NET)
        batch = self.by_id(s, 'distributions', item['id'])
        self.allocation(batch['rows'], roles.BASE, POOL, 'declared')
        accounts = self.balances()
        self.amount('net payable', accounts['应付投资人分配'], -14_245_200)
        self.amount('carry payable', accounts['应付业绩报酬'], -754_800)
        for line in first['payload']['lines']:
            self.amount(line['account'] + ' cleared', accounts[line['account']], 0)

        # Local journal events only. GP receives 300k as investor and 754.8k as beneficiary.
        pay_day = '2026-01-02'
        self.payout(item['id'], self.gp, 'QA-GP', pay_day, '1054800')
        gp_paid = self.ops(pay_day)
        self.assert_balance(gp_paid, 0)
        self.assert_cash(gp_paid, cash=13_945_200, reserved=13_945_200)
        self.assert_nav(gp_paid, (NET[0], NET[1], 0))
        self.amount('GP carry paid', self.by_id(gp_paid, 'people', self.gp)['carryPaid'], 754_800)
        self.amount('fund distributions received', self.by_id(gp_paid, 'metrics', 'fund')['received'], 300_000)
        self.amount('GP carry payable', self.balances()['应付业绩报酬'], 0)
        self.payout(item['id'], self.a, 'QA-A', pay_day, '8496000')
        self.payout(item['id'], self.b, 'QA-B', pay_day, '5449200')
        final = self.ops(pay_day)
        self.assert_cash(final, cash=0)
        self.assert_nav(final, (0, 0, 0))
        self.assert_balance(final, 0)
        self.amount('received excl. GP carry', self.by_id(final, 'metrics', 'fund')['received'], 14_245_200)
        balances = self.balances()
        for name in ('银行存款', '应付业绩报酬', '应付投资人分配'):
            self.amount(name, balances[name], 0)
        self.assert_cash(self.ops(), reserved=POOL)

    def test_06_role_change_does_not_make_author_independent(self):
        self.funded()
        data = self.data(ACCRUE, 'AUTH', DAY)
        reader = self.make('只读测试', 'read')
        ir = self.make('分发测试', 'ir')
        for who in (self.admin, self.rev, reader, ir):
            who.post('op_preview', 403, fund=self.f, data=data)
        self.prep.post('op_preview', 403, fund=self.other, data=data)
        credentials = dict(user='原经办测试', password=secrets.token_hex(16))
        uid = self.admin.post('user', **credentials)['id']
        self.admin.post('grant', fund=self.f, uid=uid, role='prepare')
        maker = test_http.Client(self.url)
        maker.post('login', **credentials)
        calc = maker.post('op_preview', fund=self.f, data=data)
        req = dict(fund=self.f, data=data, signature=calc['signature'])
        for who in (reader, ir, self.rev):
            who.post('op_submit', 403, **req)
        pending = maker.post('op_submit', **req)
        cmd = self.command(pending)
        maker.post('op_review', 403, accept=True, **cmd)
        self.admin.post('grant', fund=self.f, uid=uid, role='review')
        maker.post('op_review', 401, accept=True, **cmd)
        maker.post('login', **credentials)
        maker.post('op_review', 403, accept=True, **cmd)
        approved = self.rev.post('op_review', accept=True, **cmd)
        for who in (maker, reader, ir):
            who.post('post', 403, **self.command(approved))
        self.assert_balance(self.ops(), 0)
        self.post(approved)
        self.assert_balance(reader.post('ops', fund=self.f, asof=DAY), 754_800)
        reader.post('op_report', 403, fund=self.f, asof=DAY)
        ir.post('ops', 403, fund=self.f, asof=DAY)

    def test_06_backdated_receipt_and_reversal(self):
        # Double commitments only, keeping the same weights and 10m actually paid.
        approve = self.approved

        def extra_capacity(path, **fields):
            if path == 'interest':
                fields['commit'] = str(int(fields['commit']) * 2)
            return approve(path, **fields)

        with patch.object(self, 'approved', extra_capacity):
            self.funded()
        call = dict(number='EXTRA', investment='100', fee=False, quarter='2025-Q4', due='2025-12-01')
        quote = self.prep.post('preview', fund=self.f, **call)
        capital = self.approved('capital', signature=quote['signature'], **call)
        state = self.prep.post('state', fund=self.f)
        self.amount('LP A open call', state['balances'][capital][self.a]['remaining'], 60)
        original, = [r for r in state['items'] if r['kind'] == 'journal' and r['payload']['interest'] == self.a]
        self.book_carry()
        receipt = dict(capital=capital, interest=self.a, amount='1')
        self.blocked(lambda: self.prep.post('journal', fund=self.f, **receipt,
                                           source='BACK', day='2025-12-31'),
                     '倒签|计提|[Cc]arry|[Aa]llocation|[Bb]ackdat', (409,))
        self.blocked(lambda: self.prep.post('reverse', fund=self.f, original=original['id'],
                                           number='UNDO-IN', day='2025-12-31', memo='Synthetic reversal'),
                     '倒签|计提|[Cc]arry|实缴|[Aa]llocation|[Bb]ackdat', (409,))
        self.assert_balance(self.ops(), 754_800)
        self.assert_cash(self.ops())
        self.assert_nav(self.ops(), NET)

        # Same-day changes are not backdating. One extra yuan paid by A earns no preference
        # yet. Largest remainders allocate +1.20 / -0.19 / -0.01 to A / B / GP.
        same_day = self.approved('journal', **receipt, source='SAME-DAY', day=DAY)
        self.rev.post('post', fund=self.f, id=same_day, version=2)
        changed = self.ops()
        self.assert_cash(changed, cash=15_000_001)
        self.assert_balance(changed, 754_800)
        self.amount('outstanding adjustment', changed['navBridge']['adjustment'], '0.01')
        self.assert_nav(changed, (Decimal('8496001.16'), Decimal('5449199.84'), Decimal('299999.99')))
        data = self.data(ACCRUE, 'PENNY', DAY)
        preview = self.preview(data)
        self.assert_calc(preview, FULL, (Decimal('504000.04'), Decimal('250799.97')))
        updated = self.review(data, preview)
        self.post(updated)
        # Opposite LP movements produce 7 cents on each side of the JE and 1 cent net.
        self.entry(updated, Decimal('0.01'), turnover=Decimal('0.07'))
        result = self.ops()
        self.assert_balance(result, '754800.01')
        self.assert_cash(result, cash=15_000_001)
        self.amount('no further adjustment', result['navBridge']['adjustment'], 0)

    def test_06_missing_terms_cannot_be_zero_carry(self):
        self.funded(catchup=None)
        data = self.data(ACCRUE, 'NO-TERMS', DAY)
        s = self.ops()
        self.assertIsNone(self.by_id(s, 'metrics', 'fund')['nav'])
        self.blocked(lambda: self.preview(data), '条款|合同|[Tt]erms')
        self.terms('0')
        self.assert_calc(self.preview(data), ZERO, FULL)

    def test_06_missing_mark_then_fair_value_not_only_cash(self):
        self.funded()
        project = self.op('project', 'PROJ', START, name='QA project', instrument='Equity',
                          approval='QA-approval', contract='QA-contract', conditions='Met', limit='5000000')
        self.op('buy', 'LOT', START, project=project, trade=START,
                units='100', amount='5000000', bank='QA-LOT')
        data = self.data(ACCRUE, 'NO-MARK', DAY)
        s = self.ops()
        self.assertIsNone(self.by_id(s, 'projects', project)['value'])
        self.assertIsNone(self.by_id(s, 'metrics', 'fund')['nav'])
        self.blocked(lambda: self.preview(data), '估值|公允|[Vv]alu|[Mm]ark')
        self.op('mark', 'FV', DAY, project=project, amount='5000000')
        self.book_carry('WITH-MARK')
        s = self.ops()
        self.assert_balance(s, 754_800)
        self.assert_cash(s, cash=10_000_000)
        self.assert_nav(s, NET)

    def test_06_unknown_manual_account_not_silently_ignored(self):
        self.funded()
        unknown = 'QA合成科目甲'
        key = self.approved('manual', day=DAY, number='UNKNOWN', memo='Synthetic noncash income',
                            lines=[dict(account=unknown, side='D', amount='1234.56'),
                                   dict(account='投资收益', side='C', amount='1234.56')])
        self.rev.post('post', fund=self.f, id=key, version=2)
        self.amount('unmapped ledger balance', self.balances()[unknown], '1234.56')
        s = self.ops()
        self.assert_cash(s)
        self.blocked(lambda: self.preview(self.data(ACCRUE, 'UNMAPPED', DAY)),
                     '科目|未映射|未分类|[Uu]nmapped|[Aa]ccount')
        bridge = s['navBridge']
        self.assertIn(unknown, bridge['unmapped'])
        self.assertFalse(bridge['complete'])
        self.assertIsNone(bridge['gross'])
        self.assertIsNone(self.by_id(s, 'metrics', 'fund')['nav'])
        self.op('account_rule', 'MAP', DAY, name=unknown, code='QA001', category='asset', cash='no')
        mapped = self.ops()
        self.assert_balance(mapped, 0)
        self.assert_cash(mapped)
        self.amount('mapped gross', mapped['navBridge']['gross'], '15001234.56')

    def test_04_legacy_terms_include_fees_in_principal_and_preference(self):
        # Old request format: no returnFees or prefFees. 3m investment, 300k fee,
        # 365 days and 4m gross assets (3.3m cash plus accrued income).
        ids = []
        for kind, commit, rate in [('LP', '3000000', '40'), ('GP', '1', '0')]:
            key = self.approved('interest', name='QA ' + kind, code='OLD-' + kind, kind=kind,
                                commit=commit, rate=rate, clause='QA agreement', effective=START)
            ids.append(key)
            self.op('kyc', 'K-' + kind, START, interest=key, category='entity', owners='QA owner',
                    signer='QA signer', identity='ID-' + kind, suitability='Qualified',
                    clearance='passed', screening='Cleared', signed=START, expires='2028-12-31')
        lp, gp = ids
        self.op('terms', 'OLD-T', START, interest=lp, gp=gp, hurdle='8', carry='20', catchup='0')
        call = dict(number='OLD-CALL', investment='3000001', fee=True, quarter='2025-Q1', due=START)
        calc = self.prep.post('preview', fund=self.f, **call)
        line, = [r for r in calc['rows'] if r['interest'] == lp]
        self.amount('fee', line['fee'], 300_000)
        capital = self.approved('capital', signature=calc['signature'], **call)
        receipt = self.approved('journal', capital=capital, interest=lp, source='OLD-IN',
                                amount='3300000', day=START)
        self.rev.post('post', fund=self.f, id=receipt, version=2)
        income = self.approved('manual', day=DAY, number='NONCASH', memo='Synthetic accrued income',
                               lines=[dict(account='应收利息', side='D', amount='700000'),
                                      dict(account='利息收入', side='C', amount='700000')])
        self.rev.post('post', fund=self.f, id=income, version=2)
        data = self.data(ACCRUE, 'LEGACY', DAY)
        calc = self.preview(data)
        row, = calc['rows']
        self.assertEqual((row['interest'], row['gp']), (lp, gp))
        self.amount('principal including fee', row['principal'], 3_300_000)
        self.amount('8% preference including fee', row['preferred'], 264_000)
        self.amount('legacy Carry', calc['target'], 87_200)
        item = self.review(data, calc)
        self.post(item)
        self.entry(item, 87_200)
        s = self.ops()
        self.assert_cash(s, cash=3_300_000)
        self.assert_balance(s, 87_200)
        self.amount('noncash gross', s['navBridge']['gross'], 4_000_000)
        self.amount('legacy net', self.by_id(s, 'metrics', 'fund')['nav'], 3_912_800)
        from openpyxl import load_workbook
        raw = self.rev.post('op_report', fund=self.f, asof=DAY)
        (evidence / 'legacy-noncash-ops.xlsx').write_bytes(raw)
        wb = load_workbook(BytesIO(raw), data_only=True)
        try:
            perf = iter(wb['Performance'].values)
            headers = next(perf)
            fund, = [row for row in perf if row[headers.index('ID')] == 'fund']
            self.assertEqual(fund[headers.index('NAV')], 3_912_800)
            self.record('noncash export', nav=fund[headers.index('NAV')], notes=dict(wb['Notes'].values))
        finally:
            wb.close()

    def test_05_full_distribution_releases_old_balance_even_when_gain_falls(self):
        self.funded()
        self.book_carry()
        self.charge()
        # The fee reduces distributable net assets before any Carry true-up is booked.
        data = self.dist('14000000', 'LOWER')
        draft = self.preview(data)
        self.amount('original provision', draft['releaseCarry'], 754_800)
        self.amount('actual carry', draft['carry'], 577_800)
        self.post(self.review(data, draft))
        s = self.ops()
        self.assert_balance(s, 0)
        self.assert_cash(s, fees=1_000_000, reserved=14_000_000)
        self.assert_nav(s, LOW_NET)
        balances = self.balances()
        for account, expected in [('预提业绩报酬', 0), ('业绩报酬费用', 0),
                                  ('应付业绩报酬', -577_800), ('应付投资人分配', -13_422_200)]:
            self.amount(account, balances[account], expected)

    def test_06_no_input_amount_or_manual_override(self):
        self.funded()
        for kind in (ACCRUE, RELEASE):
            if kind == RELEASE:
                self.book_carry()
            for field in ('amount', 'target', 'prior', 'delta', 'pool'):
                with self.subTest(kind=kind, field=field):
                    injected = self.data(kind, 'OVERRIDE-' + field, DAY, **{field: '1'})
                    self.blocked(lambda: self.preview(injected), '系统计算|[Cc]alculated|指定金额')
        self.blocked(lambda: self.prep.post('manual', fund=self.f, number='MANUAL-BYPASS', day=DAY,
                                           memo='Synthetic override', lines=[
                                               dict(account='业绩报酬费用', side='D', amount='1'),
                                               dict(account='预提业绩报酬', side='C', amount='1')]),
                     '计提|[Cc]arry', (409,))
        self.assert_balance(self.ops(), 754_800)
        self.assert_cash(self.ops())
        self.assertEqual(len(self.ledger()['entries']), 1)
