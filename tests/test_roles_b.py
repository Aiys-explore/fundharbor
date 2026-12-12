"""FundHarbor 0.6 · CASES-06 B01–B05. All money assertions are in fen."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
from pathlib import Path
import secrets
import tempfile
from threading import Barrier
import unittest

import test_http  # Import the module so discovery cannot pick up TestLocal.


QA = Path(__file__).resolve().parents[1] / '.qa' / 'role-b'
TRACE = QA / (datetime.now().strftime('%Y%m%d-%H%M%S-%f') + '.jsonl')
JAN = '2026-01-31'
FEB = '2026-02-28'
MAR = '2026-03-31'


class TestRoleB(unittest.TestCase):
    start = test_http.TestLocal.start
    stop = staticmethod(test_http.TestLocal.stop)
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team
    approved = test_http.TestLocal.approved

    def setUp(self):
        QA.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=QA, prefix='临时 B-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / '独立测试库'
        self.start()
        self.team()

    def trace(self, label, actual, expected, **details):
        row = dict(case=self._testMethodName, check=label, actual=actual, expected=expected, **details)
        if type(actual) is int and type(expected) is int:
            row['delta'] = actual - expected
        with TRACE.open('a', encoding='utf-8') as out:
            print(json.dumps(row, ensure_ascii=False), file=out)

    def check(self, label, actual, expected):
        self.trace(label, actual, expected)
        if type(expected) is int:
            self.assertIs(type(actual), int, label)
        self.assertEqual(actual, expected, label)

    def ledger(self, month='2026-01'):
        return self.rev.post('ledger', fund=self.f, month=month)

    def ops(self, asof=MAR):
        return self.prep.post('ops', fund=self.f, asof=asof)

    def opening(self):
        item = self.approved('manual', number='B-OPEN', day='2026-01-01',
                             memo='虚构期初', lines=[
                                 dict(side='D', account='银行存款', amount='100000'),
                                 dict(side='C', account='测试期初', amount='100000')])
        self.rev.post('post', fund=self.f, id=item, version=2)
        return item

    def test_b01_manual_opening(self):
        item = self.opening()
        self.rev.post('post', 409, fund=self.f, id=item, version=2)
        book = self.ledger()
        self.check('期初凭证数', book['postedCount'], 1)
        self.check('期初余额', {r['name']: r['closing'] for r in book['accounts']},
                   {'银行存款': 10_000_000, '测试期初': -10_000_000})
        self.check('期初借方', book['debit'], 10_000_000)
        self.check('期初贷方', book['credit'], 10_000_000)

    def actor(self, name, role, *funds):
        """Create a disposable login that can be used again after a restart."""
        credentials = dict(user=name, password=secrets.token_urlsafe(24))
        uid = self.admin.post('user', **credentials)['id']
        for fund in funds:
            self.admin.post('grant', fund=fund, uid=uid, role=role)
        return credentials

    def login(self, credentials):
        client = test_http.Client(self.url)
        client.uid = client.post('login', **credentials)['id']
        return client

    @staticmethod
    def data(kind, number, day, **fields):
        return dict(type=kind, number=number, day=day, ref='样例依据-' + number, **fields)

    def preview(self, data):
        result = self.prep.post('op_preview', fund=self.f, data=data)
        self.assertTrue(result['signature'])
        return result

    def submit(self, data):
        preview = self.preview(data)
        item = self.prep.post('op_submit', fund=self.f, data=data, signature=preview['signature'])
        self.assertEqual(item['status'], 'pending')
        self.assertEqual(item['number'], data['number'])
        self.assertEqual(item['creator'], self.prep.uid)
        return item

    @staticmethod
    def revision(item):
        return dict(id=item['id'], version=item['version'])

    def approve(self, data):
        pending = self.submit(data)
        item = self.rev.post('op_review', fund=self.f, **self.revision(pending), accept=True, note='')
        self.assertEqual(item['id'], pending['id'])
        self.assertEqual(item['status'], 'approved')
        self.assertEqual(item['reviewer'], self.rev.uid)
        return item

    def post(self, item):
        lines = item['payload']['lines']
        self.assertTrue(lines)
        self.rev.post('post', fund=self.f, **self.revision(item))
        saved = self.by_id(self.ops()['records'], item['id'])
        self.assertTrue(saved['posted'])
        book = self.ledger(item['payload']['day'][:7])
        entries = [e for e in book['entries'] if e['item'] == item['id']]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['lines'], lines)
        self.assertEqual(entries[0]['day'], item['payload']['day'])
        self.assertEqual(entries[0]['maker'], '经办01')
        self.assertEqual(entries[0]['reviewer'], '复核02')
        return item

    def book(self, data):
        return self.post(self.approve(data))

    def denied(self, data=None, *, actor=None, fund=None, path='op_preview',
               statuses=(409, 422), **params):
        """Record the actual HTTP rejection. Never accept a missing route or a 500."""
        if data is not None:
            label = data['number']
            params['data'] = data
        else:
            label = f"{path} version={params['version']!r}"
        try:
            result = (actor or self.prep).post(path, fund=fund or self.f, **params)
        except AssertionError as exc:
            route, _, status, reason = exc.args[0]
            self.trace(label, status, statuses, route=route, reason=reason)
            self.assertEqual(route, path)
            self.assertNotIn('操作不存在', reason)
            self.assertNotIn('输入格式错误，请核对字段与金额', reason)
            self.assertIn(status, statuses, reason)
        else:
            self.trace(label, 200, statuses, route=path, amount=result.get('amount'))
            self.fail(f"{path} unexpectedly accepted {label}")

    def by_id(self, rows, uid):
        matches = [row for row in rows if row['id'] == uid]
        self.assertEqual(len(matches), 1, rows)
        return matches[0]

    def project(self, number='B-P1', limit='50000'):
        data = self.data('project', number, '2026-01-02', name='虚构项目' + number,
                         instrument='股权', approval='样例投委会决议', contract='样例投资合同',
                         conditions='交割条件已满足', limit=limit)
        return self.approve(data)['id']

    def buy(self, project, number='B-BUY', **fields):
        defaults = dict(trade='2026-01-03', units='100', amount='10000', bank='BANK-' + number)
        return self.data('buy', number, '2026-01-04', project=project, **(defaults | fields))

    def position(self, project, asof=MAR):
        return self.by_id(self.ops(asof)['projects'], project)

    def seed_buy(self):
        self.opening()
        project = self.project()
        return project, self.book(self.buy(project))['id']

    def test_b01_buy_posting_and_limits(self):
        self.opening()
        project = self.project()
        buy = self.approve(self.buy(project))
        args = dict(fund=self.f, **self.revision(buy))
        self.prep.post('post', 403, **args)
        self.rev.post('post', 409, **dict(args, version=buy['version'] - 1))
        before = self.ops()
        self.assertFalse(self.by_id(before['records'], buy['id'])['posted'])
        pos = self.by_id(before['projects'], project)
        self.check('已批未过账数量', pos['units'], 0)
        self.check('已批未过账成本', pos['cost'], 0)
        self.check('已批未过账现金', before['cash'], 10_000_000)
        unposted = self.ledger()
        self.assertIn(buy['number'], unposted['blocked'])
        self.rev.post('close', 409, fund=self.f, month='2026-01', signature=unposted['signature'])
        self.post(buy)
        self.rev.post('post', 409, **args)
        pos = self.position(project)
        self.check('买入数量（百分之一单位）', pos['units'], 10_000)
        self.check('买入成本', pos['cost'], 1_000_000)
        self.check('交收前现金', self.ops('2026-01-03')['cash'], 10_000_000)
        self.check('交收后现金', self.ops()['cash'], 9_000_000)

        # A second, high-limit project isolates cash from the project limit.
        large = self.project('B-P2', '200000')
        self.preview(self.buy(project, 'B-EXACT-LIMIT', amount='40000'))
        self.preview(self.buy(large, 'B-EXACT-CASH', amount='90000'))
        baseline = self.ops()
        for data in [
            self.buy(project, 'B-DUP', bank='BANK-B-BUY'),
            self.buy(project, 'B-DUP-CASE', bank=' bank-b-buy '),
            self.buy(project, 'B-DATE', trade='2026-01-05'),
            self.buy(project, 'B-LIMIT', amount='40000.01'),
            self.buy(large, 'B-CASH', amount='90000.01'),
            self.buy(project, 'B-ZERO', units='0'),
            self.buy(project, 'B-SUBFEN', amount='1.001'),
        ]:
            with self.subTest(number=data['number']):
                self.denied(data)
        self.assertEqual(self.ops()['records'], baseline['records'])
        self.check('拒绝后总账笔数', self.ledger()['postedCount'], 2)

    def test_b01_backdated_cash_across_projects(self):
        # A later settlement has already consumed 10,000. Back-dating a second
        # settlement must not make the fund overdrawn on that later date.
        project, _ = self.seed_buy()
        second = self.project('B-OTHER', '200000')
        backdated = dict(self.buy(second, 'B-BACKDATED', amount='90000.01',
                                  trade='2026-01-02'), day='2026-01-03')
        self.check('倒签前一月四日现金', self.ops('2026-01-04')['cash'], 9_000_000)
        self.denied(backdated)
        self.check('倒签拒绝后次日现金', self.ops('2026-01-04')['cash'], 9_000_000)
        bank = next(a for a in self.ledger()['accounts'] if a['name'] == '银行存款')
        self.check('倒签拒绝后总账银行余额', bank['closing'], 9_000_000)
        # A later receipt makes the month-end balance positive, but does not
        # cure an overdraft at the January 4 settlement.
        self.book(self.data('dividend', 'B-RECOVER', '2026-01-05', project=project,
                            amount='300', bank='BANK-RECOVER'))
        self.denied(dict(backdated, number='B-INTERMEDIATE'))
        self.book(dict(backdated, number='B-EXACT', amount='90000'))
        self.check('倒签恰好用足后次日现金', self.ops('2026-01-04')['cash'], 0)
        self.check('再下一日收分红', self.ops('2026-01-05')['cash'], 30_000)

    def test_b01_post_rechecks_cash(self):
        self.opening()
        project = self.project('B-LARGE', '200000')
        first = self.approve(self.buy(project, 'B-FIRST', amount='60000'))
        second = self.approve(self.buy(project, 'B-SECOND', amount='40000.01'))
        self.post(first)
        self.rev.post('post', 409, fund=self.f, **self.revision(second))
        self.check('余额变化后拒绝过账', self.ops()['cash'], 4_000_000)
        self.assertFalse(self.by_id(self.ops()['records'], second['id'])['posted'])
        self.check('余额变化后总账笔数', self.ledger()['postedCount'], 2)

    def sell(self, project, lot, number='B-SELL', units='40'):
        return self.data('sell', number, '2026-01-06', project=project, lot=lot,
                         trade='2026-01-05', units=units, amount='6500', costs='500')

    def collect(self, sale, number='B-COLLECT', amount='4000'):
        return self.data('collect', number, '2026-01-07', sale=sale,
                         amount=amount, bank='BANK-' + number)

    def test_b02_lot_sale_and_partial_collection(self):
        project, lot = self.seed_buy()
        sale = self.book(self.sell(project, lot))
        pos = self.position(project)
        self.check('卖出后数量（百分之一单位）', pos['units'], 6_000)
        self.check('结转成本', 1_000_000 - pos['cost'], 400_000)
        self.check('剩余成本', pos['cost'], 600_000)
        self.check('已实现收益', pos['realized'], 200_000)
        self.check('应收净额', pos['receivable'], 600_000)
        self.check('卖出凭证成本', sale['payload']['cost'], 400_000)
        self.check('卖出凭证净额', sale['payload']['amount'], 600_000)
        self.check('剩余批次成本', self.by_id(self.ops()['lots'], lot)['cost'], 600_000)
        self.check('卖出未回款现金', self.ops()['cash'], 9_000_000)
        self.preview(self.sell(project, lot, 'B-EXACT-LOT', '60'))
        self.denied(self.sell(project, lot, 'B-OVERSELL', '61'))
        self.book(self.collect(sale['id']))
        self.check('部分回款后应收', self.position(project)['receivable'], 200_000)
        self.check('部分回款后现金', self.ops()['cash'], 9_400_000)
        self.denied(self.collect(sale['id'], 'B-OVERRECEIVE', '2000.01'))
        self.book(self.collect(sale['id'], 'B-FINAL', '2000'))
        self.denied(self.collect(sale['id'], 'B-PAID', '0.01'))
        self.check('全额收清后应收', self.position(project)['receivable'], 0)
        self.check('全额收清后现金', self.ops()['cash'], 9_600_000)

    def test_b02_specified_lot_not_project_average(self):
        project, first = self.seed_buy()
        second = self.book(self.buy(project, 'B-SECOND', amount='15000'))
        self.assertNotEqual(first, second['id'])
        self.denied(self.sell(project, second['id'], 'B-OVERLOT', '101'))
        self.book(self.sell(project, second['id']))
        pos = self.position(project)
        self.check('指定第二批的剩余成本', pos['cost'], 1_900_000)
        self.check('第二批成本 6000 等于净售价', pos['realized'], 0)

    def test_b03_same_day_partial_exit_then_mark(self):
        project, lot = self.seed_buy()
        sale = self.book(self.sell(project, lot))
        day = sale['payload']['day']
        mark = self.data('mark', 'B-CLOSING-MARK', day, project=project, amount='9000')
        self.approve(mark)
        state = self.ops(day)
        pos = self.by_id(state['projects'], project)
        self.check('同日退出后数量（百分之一单位）', pos['units'], 6_000)
        self.check('同日退出后成本', pos['cost'], 600_000)
        self.check('同日退出后估值', pos['value'], 900_000)
        self.check('同日退出估值日', pos['valuation'], day)
        self.check('同日退出应收', pos['receivable'], 600_000)
        self.check('同日项目估值加应收', self.by_id(state['metrics'], project)['nav'], 1_500_000)
        self.check('同日尚未收款', state['cash'], 9_000_000)
        self.book(self.collect(sale['id']))
        subsequent = self.ops(JAN)
        self.check('回款后估值保留', self.by_id(subsequent['projects'], project)['value'], 900_000)
        self.check('回款后估值加剩余应收', self.by_id(subsequent['metrics'], project)['nav'], 1_100_000)

    def test_b03_flows_trial_balance_and_lock(self):
        project, lot = self.seed_buy()
        sale = self.book(self.sell(project, lot))
        self.book(self.collect(sale['id']))
        mark = self.data('mark', 'B-MARK', '2026-01-08', project=project, amount='9000')
        self.assertFalse(self.approve(mark)['payload']['lines'])
        self.denied(dict(mark, number='B-MARK-AGAIN'))
        dividend = self.data('dividend', 'B-DIV', '2026-01-09', project=project,
                             amount='300', bank='BANK-DIV')
        self.book(dividend)
        pos = self.position(project, JAN)
        self.check('项目实收付', sorted([[d, n] for d, n, _ in pos['flows']]),
                   [['2026-01-04', -1_000_000], ['2026-01-07', 400_000], ['2026-01-09', 30_000]])
        self.check('项目应收', pos['receivable'], 200_000)
        self.check('剩余估值', pos['value'], 900_000)
        self.check('重估后历史成本', pos['cost'], 600_000)
        self.check('分红后现金', self.ops(JAN)['cash'], 9_430_000)
        self.check('分红前现金', self.ops('2026-01-08')['cash'], 9_400_000)
        book = self.ledger()
        self.check('总账凭证数', book['postedCount'], 5)
        self.check('总账借方合计', book['debit'], 12_030_000)
        self.check('总账贷方合计', book['credit'], 12_030_000)
        self.check('总账借贷差', book['debit'] - book['credit'], 0)
        self.check('独立汇总期末余额', sum(a['closing'] for a in book['accounts']), 0)
        bank = next(a for a in book['accounts'] if a['name'] == '银行存款')
        self.check('总账银行余额', bank['closing'], 9_430_000)
        self.assertEqual(book['blocked'], [])
        late = dict(dividend, number='B-LATE', day=JAN, bank='BANK-LATE')
        before_close = self.preview(late)
        self.rev.close_period(accept_warnings=True, fund=self.f, month='2026-01', signature=book['signature'])
        self.check('锁定截止日', self.ledger()['cutoff'], JAN)
        self.denied(late)
        self.denied(late, path='op_submit', signature=before_close['signature'])
        self.assertEqual(self.ledger()['signature'], book['signature'])
        self.book(dict(late, day='2026-02-01'))
        self.check('锁账次日入账后原期现金', self.ops(JAN)['cash'], 9_430_000)
        self.check('次月现金', self.ops(FEB)['cash'], 9_460_000)

    def plan(self, number='B-PLAN', amount='12000', **fields):
        args = dict(name='样例服务费', vendor='虚构服务商', start='2026-01-01',
                    end=MAR, frequency='month', method='fixed')
        args.update(fields)
        if args['method'] == 'fixed':
            args['amount'] = amount
        return self.data('plan', number, '2026-01-01', **args)

    def accrual(self, plan, period=JAN, number='B-ACCRUE'):
        return self.data('accrue', number, period, plan=plan, period=period)

    def test_b04_fixed_accrual_invoice_payment_restart(self):
        self.opening()
        plan = self.approve(self.plan())['id']
        state = self.ops(MAR)
        self.check('三月底到期提醒', [[r['period'], r['amount']] for r in state['reminders']],
                   [[JAN, 400_000], [FEB, 400_000], [MAR, 400_000]])
        self.assertTrue(all(r['ready'] and r['plan'] == plan for r in state['reminders']))
        self.denied(dict(self.accrual(plan), day='2026-01-30', number='B-EARLY'))
        accrual = self.approve(self.accrual(plan))
        self.denied(self.accrual(plan, number='B-DUP-UNPOSTED'))
        self.check('已批未过账预提', self.ops()['feesDue'], 0)
        self.post(accrual)
        self.denied(self.accrual(plan, number='B-DUP-POSTED'))
        jan = self.ops(JAN)
        self.check('一月未结预提', self.by_id(jan['plans'], plan)['unbilled'], 400_000)
        self.check('预提后可用', jan['available'], 9_600_000)
        project = self.project('B-FEE-PROJECT', '150000')
        available = dict(self.buy(project, 'B-FEE-CASH', amount='96000'), day=JAN)
        self.preview(available)
        self.denied(dict(available, amount='96000.01'))
        self.check('剩余提醒', [r['period'] for r in self.ops()['reminders']], [FEB, MAR])
        invoice = self.book(self.data('invoice', 'B-INV', '2026-02-01', plan=plan, amount='3900'))
        self.check('发票核差', invoice['payload']['variance'], -10_000)
        self.check('发票核差后未结预提', self.by_id(self.ops()['plans'], plan)['unbilled'], 0)
        self.check('发票核差后应付', self.ops()['feesDue'], 390_000)
        self.denied(self.data('invoice', 'B-REUSE', '2026-02-01', plan=plan, amount='3900'))
        pay = self.data('pay', 'B-PAY', '2026-02-02', invoice=invoice['id'],
                        bank='BANK-PAY', amount='2000')
        self.book(pay)
        overpay = dict(pay, amount='1900.01', number='B-OVERPAY', bank='BANK-OVERPAY')
        self.denied(overpay)
        paid = self.ops()
        self.check('已付', self.by_id(paid['plans'], plan)['paid'], 200_000)
        self.check('发票未付', self.by_id(paid['invoices'], invoice['id'])['remaining'], 190_000)
        self.check('应付余额', paid['feesDue'], 190_000)
        self.check('实付后现金', paid['cash'], 9_800_000)
        self.check('实付后可用', paid['available'], 9_610_000)
        ledger = self.ledger('2026-02')
        self.check('费用总账期末', {r['name']: r['closing'] for r in ledger['accounts']},
                   {'银行存款': 9_800_000, '测试期初': -10_000_000, '预提费用': 0,
                    '费用 · 样例服务费': 390_000, '应付费用': -190_000})

        # Stop the process, keep only this test's temporary directory, log in anew.
        prep = self.actor('重启经办', 'prepare', self.f)
        rev = self.actor('重启复核', 'review', self.f)
        self.stop(self.proc)
        self.start()
        self.prep, self.rev = self.login(prep), self.login(rev)
        restored = self.ops()
        self.check('重启后应付', restored['feesDue'], 190_000)
        self.check('重启后现金', restored['cash'], 9_800_000)
        for key in ('plans', 'invoices', 'records', 'reminders', 'available'):
            self.assertEqual(restored[key], paid[key], key)
        self.assertEqual(self.ledger('2026-02'), ledger)
        self.denied(overpay)
        self.preview(dict(overpay, amount='1900'))

    def test_b05_step_rate_and_rounding(self):
        rate = self.plan('B-RATE', method='rate', end=JAN, base='36500', rate='10',
                         step='2026-01-11', rate2='20')
        rate_id = self.approve(rate)['id']
        jan = self.by_id(self.ops(JAN)['plans'], rate_id)['schedule']
        self.assertEqual(len(jan), 1)
        self.check('一月计费天数', jan[0]['days'], 31)
        # Jan 1–10 = 10 × 10 yuan. Jan 11–31 = 21 × 20 yuan.
        self.check('分段 ACT/365', jan[0]['amount'], (10 * 10 + 21 * 20) * 100)
        self.book(self.accrual(rate_id))
        self.check('分段计费实际预提', self.ops()['feesDue'], 52_000)
        self.denied(dict(rate, number='B-BAD-STEP', step='2026-02-01'))
        self.denied(dict(rate, number='B-BAD-RATE', rate2='100.01'))
        fixed = self.approve(self.plan('B-TAIL', amount='12000.01'))['id']
        schedule = self.by_id(self.ops()['plans'], fixed)['schedule']
        parts = [r['amount'] for r in schedule]
        self.check('三个月分摊金额（排序）', sorted(parts), [400_000, 400_000, 400_001])
        self.check('分摊总额', sum(parts), 1_200_001)
        for period in (JAN, FEB, MAR):
            self.book(self.accrual(fixed, period, 'B-TAIL-' + period))
        self.check('三期实际预提', self.by_id(self.ops()['plans'], fixed)['accrued'], 1_200_001)

    def test_b05_step_requires_explicit_second_rate(self):
        # A blank second rate must not silently waive 21 days of expense.
        rate = self.plan('B-NO-RATE2', method='rate', end=JAN, base='36500', rate='10',
                         step='2026-01-11')
        self.check('明确第二段费率时金额', self.preview(dict(rate, rate2='20'))['amount'], 52_000)
        for invalid in [rate, dict(rate, number='B-BLANK-RATE2', rate2='  ')]:
            with self.subTest(number=invalid['number']):
                self.denied(invalid)

    def test_b05_versions_must_be_integers(self):
        plan = self.approve(self.plan())['id']
        pending = self.submit(self.accrual(plan))
        uid = pending['id']
        self.check('初始待审版本', pending['version'], 1)
        self.denied(actor=self.prep, path='op_void', id=uid, version=True, note='撤回测试')
        for invalid in (True, 1.0, '1'):
            self.denied(actor=self.rev, path='op_review', id=uid, version=invalid,
                        accept=True, note='')
        current = self.by_id(self.ops()['records'], uid)
        self.check('无效版本后状态', current['status'], 'pending')
        self.check('无效版本后版本号', current['version'], 1)
        self.assertIsNone(current['reviewer'])
        approved = self.rev.post('op_review', fund=self.f, id=uid, version=1, accept=True, note='')
        self.check('整数版本复核后版本号', approved['version'], 2)
        self.denied(actor=self.rev, path='op_return', id=uid, version=2.0, note='退回测试')
        self.denied(actor=self.rev, path='post', id=uid, version=2.0)
        self.check('非整数版本未过账', self.ledger()['postedCount'], 0)
        self.post(approved)
        self.check('整数版本过账笔数', self.ledger()['postedCount'], 1)

    def test_b05_competing_reviewers(self):
        plan = self.approve(self.plan())['id']
        pending = self.submit(self.accrual(plan))
        params = dict(fund=self.f, **self.revision(pending), accept=True, note='')
        self.prep.post('op_review', 403, **params)
        reviewers = [self.rev, self.make('第二位复核', 'review')]
        barrier = Barrier(2, timeout=10)

        def review(client):
            barrier.wait()
            try:
                result = client.post('op_review', **params)
            except AssertionError as exc:
                if exc.args[0][:3] != ('op_review', 200, 409):
                    raise
                return 409, client.uid
            self.assertEqual(result['reviewer'], client.uid)
            return 200, client.uid

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = sorted(pool.map(review, reviewers))
        self.check('并发复核状态码', [s for s, _ in outcomes], [200, 409])
        winner = self.by_id(self.ops()['records'], pending['id'])
        self.assertEqual(winner['reviewer'], outcomes[0][1])
        self.assertEqual(winner['status'], 'approved')
        self.check('并发后版本', winner['version'], pending['version'] + 1)
        args = dict(fund=self.f, **self.revision(winner))
        self.rev.post('post', **args)
        reviewers[1].post('post', 409, **args)
        self.check('并发后过账笔数', self.ledger()['postedCount'], 1)
        self.check('并发后实际预提', self.ops()['feesDue'], 400_000)

    def test_b05_stale_invoice_preview(self):
        plan = self.approve(self.plan())['id']
        self.book(self.accrual(plan))
        invoice = self.data('invoice', 'B-OLD', MAR, plan=plan, amount='3900')
        old = self.preview(invoice)
        self.check('旧试算核差', old['variance'], -10_000)
        self.book(self.accrual(plan, FEB, 'B-FEB'))
        fresh = self.preview(invoice)
        self.check('新增二月预提后核差', fresh['variance'], -410_000)
        self.assertNotEqual(old['signature'], fresh['signature'])
        self.denied(invoice, path='op_submit', signature=old['signature'], statuses=(409,))
        self.assertFalse(self.ops()['invoices'])
        self.assertFalse(any(r['number'] == 'B-OLD' for r in self.ops()['records']))
        self.book(invoice)
        self.check('重算后应付', self.ops()['feesDue'], 390_000)

    def test_b05_cross_fund_references(self):
        # Give the same operator access to both funds to isolate reference checks.
        plan = self.approve(self.plan())['id']
        project, lot = self.seed_buy()
        operator = self.login(self.actor('双基金经办', 'prepare', self.f, self.other))
        self.assertEqual(operator.post('ops', fund=self.other, asof=MAR)['records'], [])
        for data in [self.accrual(plan), self.sell(project, lot)]:
            with self.subTest(kind=data['type']):
                valid = operator.post('op_preview', fund=self.f, data=data)
                self.denied(data, actor=operator, fund=self.other, statuses=(404,))
                self.denied(data, actor=operator, fund=self.other, path='op_submit',
                            signature=valid['signature'], statuses=(404,))
        self.assertEqual(operator.post('ops', fund=self.other, asof=MAR)['records'], [])

    def test_b_ledger_backdated_distribution_payment(self):
        """Extra ledger regression using C02 amounts and independent HTTP data."""
        start = '2025-01-01'
        amounts = {'A': '6000000', 'B': '3800000', 'G': '200000'}
        ids = {}
        for code, amount in amounts.items():
            ids[code] = self.approved('interest', name='样例' + code, code=code,
                                      kind='GP' if code == 'G' else 'LP', commit=amount,
                                      rate='0', clause='样例合同', effective=start)
            self.approve(self.data('kyc', 'B-KYC-' + code, start, interest=ids[code],
                                   category='person', identity='虚构', signer=code,
                                   suitability='通过', clearance='passed',screening='通过', signed=start,
                                   expires='2027-12-31'))
        for code, hurdle, carry in [('A', '8', '20'), ('B', '6', '15')]:
            self.approve(self.data('terms', 'B-TERMS-' + code, start, interest=ids[code],
                                   gp=ids['G'], hurdle=hurdle, carry=carry, catchup='0'))
        call = dict(number='B-CALL', quarter='2025-Q1', due=start, fee=False, investment='10000000')
        sig = self.prep.post('preview', fund=self.f, **call)['signature']
        capital = self.approved('capital', **call, signature=sig)
        for code, amount in amounts.items():
            receipt = self.approved('journal', capital=capital, interest=ids[code],
                                    day=start, amount=amount, source='B-IN-' + code)
            self.rev.post('post', fund=self.f, id=receipt, version=2)
        income = self.approved('manual', day='2025-12-31', number='B-INCOME', memo='虚构收益',
                               lines=[dict(side='D', account='银行存款', amount='5000000'),
                                      dict(side='C', account='投资收益', amount='5000000')])
        self.rev.post('post', fund=self.f, id=income, version=2)
        batch = self.book(self.data('distribution', 'B-DIST', '2026-01-01', amount='5000000'))
        earlier = self.data('payout', 'B-PAY-EARLY', '2026-01-02', distribution=batch['id'],
                            interest=ids['A'], amount='0.01', bank='B-EARLY-REF')
        old = self.preview(earlier)
        self.book(dict(earlier, number='B-PAY-A', bank='B-FULL-REF', day='2026-01-03',
                       amount='3000000'))
        before = self.ledger()
        self.denied(earlier)
        self.denied(earlier, path='op_submit', signature=old['signature'])
        # A different beneficiary of the same batch still has a valid balance.
        self.preview(dict(earlier, interest=ids['B'], number='B-PAY-OTHER'))
        state = self.ops(JAN)
        lp = self.by_id(state['people'], ids['A'])
        self.check('已支付 LP A', lp['paidOut'], 300_000_000)
        self.check('LP A 未付', lp['unpaid'], 0)
        rest = self.by_id(state['distributions'], batch['id'])
        self.check('批次中 LP A 未付', next(r['remaining'] for r in rest['rows']
                                     if r['interest'] == ids['A']), 0)
        self.check('批次剩余', rest['remaining'], 200_000_000)
        self.check('倒签被拒后现金', state['cash'], 1_200_000_000)
        self.assertEqual(self.ledger(), before)
