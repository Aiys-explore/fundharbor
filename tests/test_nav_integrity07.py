"""C07/R07. One in-process loopback server at a time, disposable synthetic CNY only.

runtime/python.exe -B -m unittest discover -s tests -p test_nav_integrity07.py -v
Inputs are yuan. All expected amounts and JSONL evidence are integer fen.
"""
import json
import os
import secrets
import sys
import tempfile
import unittest
from contextlib import closing
from http.server import HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.request import ProxyHandler, build_opener

import test_financial07 as finance
import test_http


QA = test_http.ROOT / '.qa' / 'nav-integrity7'
JAN, FEB, MAR = '2026-01-31', '2026-02-28', '2026-03-31'


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(dir=QA, prefix='run-'))
    print('NAV07', evidence.relative_to(test_http.ROOT), file=sys.stderr)


class NavIntegrity07(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(dir=evidence, prefix='db-'))
        self.enterContext(patch.dict(os.environ, TMP=tmp, TEMP=tmp, TMPDIR=tmp))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        app = test_http.ROOT / 'app'
        self.enterContext(patch.object(sys, 'path', [str(app), str(app / 'engines'), *sys.path]))
        import core
        import server

        # Only reuse provisioning and ordinary transactions. No other suite's setUp or logs.
        t = self.t = finance.TestFinancial07()
        self.addCleanup(t.doCleanups)
        t.root = Path(tmp)
        t.record = self.record
        http = self.enterContext(HTTPServer(('127.0.0.1', 0), server.Local))
        http.db = t.root / 'synthetic.sqlite'
        with closing(core.connect(http.db)) as db:
            core.init(db)
        http.host = '127.0.0.1:' + str(http.server_port)
        http.sid = 'cx' + str(http.server_port)
        http.key = t.key = secrets.token_urlsafe()
        http.demo = False
        t.url = 'http://' + http.host
        local = build_opener(ProxyHandler({}))

        def loopback(req, **kw):
            self.assertEqual((req.type, req.host), ('http', http.host))
            return local.open(req, **kw)

        self.enterContext(patch.object(test_http, 'urlopen', loopback))
        thread = Thread(target=http.serve_forever, kwargs={'poll_interval': .02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        t.admin = test_http.Client(t.url)
        t.team()
        t.funded(income=None)
        self.reader = t.make('只读核对', 'read')

    def record(self, label, **fields):
        with (evidence / (self._testMethodName + '.jsonl')).open('a', encoding='utf8') as out:
            print(json.dumps(dict(check=label, **fields), ensure_ascii=False), file=out)

    def book(self, day):
        b = self.t.rev.post('ledger', fund=self.t.f, month=day[:7])
        self.assertEqual(b['debit'], b['credit'])
        return b

    def close(self, day):
        b = self.book(day)
        self.assertFalse(b['blocked'])
        self.t.rev.close_period(accept_warnings=True, fund=self.t.f, month=day[:7], signature=b['signature'])

    def report(self, day):
        r = self.reader.post('financials', fund=self.t.f, month=day[:7])
        self.record(day, cash=r['cash'], income=r['income'], portfolio=r['portfolio'],
                    balance=r['balance'], blockers=r['blockers'])
        return r

    def invest(self, day):
        t = self.t
        p = t.op('project', 'PROJ', day, name='合成项目', instrument='Equity',
                 approval='QA', contract='QA', conditions='Met', limit='5000000')
        lot = t.op('buy', 'BUY', day, project=p, trade=day, amount='5000000',
                   units='100', bank='QA-BUY')
        return p, lot

    def attempt(self, path, pattern, **args):
        try:
            self.t.rev.post(path, fund=self.t.f, **args)
        except AssertionError as exc:
            route, expected, status, reason = exc.args[0]
            self.assertEqual((route, expected), (path, 200))
            self.assertIn(status, (409, 422), (status, reason))
            self.assertRegex(reason, pattern)
            self.record(path, status=status, reason=reason)
            return status
        self.record(path, status=200)
        return 200

    def test_reversal_cannot_overdraw_intervening_month(self):
        """The reversal fits both its own date and the last date, but not February."""
        t = self.t
        original, = [x for x in t.rev.post('state', fund=t.f)['items']
                     if x['kind'] == 'journal' and x['payload']['interest'] == t.a]
        self.assertEqual(original['payload']['amount'], 600_000_000)
        key = t.approved('reverse', original=original['id'], number='UNDO-A',
                         day=JAN, memo='QA 收款冲销')
        p, lot = self.invest(FEB)
        t.op('mark', 'FV-FEB', FEB, project=p, amount='5000000')
        sale = t.op('sell', 'SELL', MAR, project=p, lot=lot, trade=MAR, units='20', amount='1000000')
        t.op('collect', 'IN', MAR, sale=sale, bank='QA-IN', amount='1000000')
        t.op('mark', 'FV-MAR', MAR, project=p, amount='4000000')
        dates = (JAN, FEB, MAR)
        before = [t.ops(day)['cash'] for day in dates]
        self.assertEqual(before, [1_000_000_000, 500_000_000, 600_000_000])
        signature = self.book(MAR)['signature']
        for actor in (t.prep, self.reader):
            actor.post('post', 403, fund=t.f, id=key, version=2)
        status = self.attempt('post', '(?i)资金|现金|余额|透支|cash|balance|overdraft', id=key, version=2)
        after = [t.ops(day)['cash'] for day in dates]
        self.record('cash', dates=dates, before=before, after=after)
        if status == 200:
            self.close(FEB)
            r = self.report(FEB)
            submitted = self.attempt_submit(r)
            self.fail(f'Reversal posted. Cash {after}, February blockers {r["blockers"]}, submit {submitted}')
        self.assertEqual(after, before)
        self.assertEqual(self.book(MAR)['signature'], signature)
        self.assertIn('UNDO-A', self.book(MAR)['blocked'])
        # An unusable approval needs a controlled way out of the close queue.
        args=dict(fund=t.f,id=key,version=2,note='现金余额不足，退回重核')
        t.prep.post('journal_return',403,**args)
        self.reader.post('journal_return',403,**args)
        t.rev.post('journal_return',409,**dict(args,version=1))
        t.rev.post('journal_return',422,**dict(args,note=''))
        returned=t.rev.post('journal_return',**args)
        self.assertEqual((returned['version'],returned['status']),(3,'returned'))
        t.rev.post('post',409,fund=t.f,id=key,version=2)
        t.prep.post('void',**dict(args,version=3))
        self.assertNotIn('UNDO-A',self.book(MAR)['blocked'])
        self.assertEqual(self.book(MAR)['signature'],signature)

    def test_pending_mark_invalidated_by_partial_exit(self):
        """A price of 50,000 per unit values 100 units at 5m, but 60 at only 3m."""
        t = self.t
        p, lot = self.invest('2025-12-31')
        t.op('mark', 'FV-OPEN', '2025-12-31', project=p, amount='5000000')
        data = t.data('mark', 'FV-100', JAN, project=p, amount='5000000')
        data['ref'] = '合成估值依据 100 份，每份 50,000 元'
        quote = t.preview(data)
        self.record('mark submitted', units=t.ops(JAN)['projects'][0]['units'],
                    value=quote['amount'], ref=data['ref'])
        row = t.prep.post('op_submit', fund=t.f, data=data, signature=quote['signature'])
        t.op('sell', 'SELL-40', JAN, project=p, lot=lot, trade=JAN, units='40', amount='2000000')
        current, = t.ops(JAN)['projects']
        self.assertEqual((current['units'], current['cost'], current['value']), (6000, 300_000_000, None))
        self.record('after exit', units=current['units'], cost=current['cost'],
                    receivable=current['receivable'], value=current['value'])
        args = dict(id=row['id'], version=row['version'], accept=True)
        self.reader.post('op_review', 403, fund=t.f, **args)
        status = self.attempt('op_review', '(?i)持仓|估值|试算|变化|过期|changed|stale|mark|position', **args)
        if status == 200:
            t.op('carry_accrual', 'FROM-OLD-MARK', JAN)
            self.close(JAN)
            r = self.report(JAN)
            submitted = self.attempt_submit(r)
            self.fail(f'Stale mark approved. Gross {r["balance"]["gross"]}, '
                      f'booked Carry {r["balance"]["carryBalance"]}, net {r["balance"]["net"]}, '
                      f'submit {submitted}')
        self.assertIsNone(t.ops(JAN)['projects'][0]['value'])
        t.prep.post('op_void', fund=t.f, id=row['id'], version=row['version'], note='持仓已变')
        t.op('mark', 'FV-60', JAN, project=p, amount='3000000')
        self.close(JAN)
        r = self.report(JAN)
        self.assertEqual(r['blockers'], [])
        self.assertEqual((r['balance']['net'], r['balance']['estimatedCarry']), (1_000_000_000, 0))
        self.assertEqual((r['portfolio'][0]['receivable'], r['income']['net']), (200_000_000, 0))

    def test_distribution_payable_must_tie_before_signoff(self):
        """A manual payment with no beneficiary must not leave a signable 1m gap."""
        t = self.t
        t.op('distribution', 'D-8M', JAN, amount='8000000')
        before = self.book(JAN)
        self.assertEqual(t.ops(JAN)['reserved'], 800_000_000)
        try:
            key = t.approved('manual', number='UNALLOCATED', day=JAN, memo='合成分配付款',
                             lines=[dict(side='D', account='应付投资人分配', amount='1000000'),
                                    dict(side='C', account='银行存款', amount='1000000')])
            t.rev.post('post', fund=t.f, id=key, version=2)
            self.close(JAN)
        except AssertionError as exc:
            # Blocking the unlinked voucher or refusing the close are both safe.
            route, expected, status, reason = exc.args[0]
            self.assertEqual(expected, 200)
            self.assertIn(route, ('manual', 'decision', 'post', 'close'))
            self.assertIn(status, (409, 422))
            self.assertRegex(reason, '(?i)分配|应付|勾稽|运营|业务|专用|关联|distribution|payable|linked|mismatch')
            self.record(route, status=status, reason=reason)
            if route != 'close':
                self.assertEqual(self.book(JAN)['signature'], before['signature'])
            return

        r = self.report(JAN)
        gl = {a['name']: a['closing'] for a in self.book(JAN)['accounts']}
        payable = -gl['应付投资人分配']
        unpaid = sum(a['unpaid'] for a in r['capital'])
        self.record('distribution', glPayable=payable, unpaid=unpaid, reserved=t.ops(JAN)['reserved'])
        self.assertEqual((payable, r['cash']['closing']), (700_000_000, 900_000_000))
        if unpaid == payable:
            self.assertEqual(t.ops(JAN)['reserved'], payable)
            return
        status = self.attempt_submit(r)
        self.assertEqual(status, 409, f'Unallocated payout: GL {payable}, unpaid {unpaid}, '
                                     f'blockers {r["blockers"]}')
        self.assertRegex(' '.join(r['blockers']), '(?i)分配|应付|勾稽|distribution|payable|mismatch')

    def attempt_submit(self, report):
        try:
            row = self.t.prep.post('financial_submit', fund=self.t.f, month=report['month'],
                                   signature=report['signature'])
        except AssertionError as exc:
            route, expected, status, reason = exc.args[0]
            self.assertEqual((route, expected, status), ('financial_submit', 200, 409))
            self.record(route, status=status, reason=reason)
            return status
        self.assertEqual(row['status'], 'pending')
        self.record('financial_submit', status=200, state=row['status'])
        return 200

    def test_partial_exit_revaluation_then_final_distribution(self):
        """Exit charges reduce proceeds. Only collections move cash. Release old Carry once."""
        t = self.t
        p, lot = self.invest('2025-12-31')
        t.op('mark', 'FV-OPEN', '2025-12-31', project=p, amount='6000000')
        sale = t.op('sell', 'EXIT-40', JAN, project=p, lot=lot, trade=JAN, units='40',
                    amount='3010000', costs='10000')
        t.op('collect', 'FIRST', JAN, sale=sale, bank='QA-FIRST', amount='1000000')
        t.op('mark', 'FV-60', JAN, project=p, amount='7000000')
        t.op('carry_accrual', 'ACCRUAL', JAN)
        self.close(JAN)
        jan = self.report(JAN)
        self.assertEqual(jan['blockers'], [])
        self.check(jan['portfolio'][0], units=6000, cost=300_000_000, value=700_000_000,
                   receivable=200_000_000, received=100_000_000, realized=100_000_000)
        self.check(jan['cash'], opening=500_000_000, change=100_000_000, closing=600_000_000, diff=0)
        # 395 days, preferred return 519,452.05 / 246,739.73 yuan, 20% / 15% of residual.
        self.check(jan['balance'], gross=1_500_000_000, carryBalance=74_409_863, net=1_425_590_137)
        self.check(jan['income'], opening=1_100_000_000, income=100_000_000, expenses=74_409_863,
                   valuationChange=300_000_000, net=325_590_137, closing=1_425_590_137, diff=0)
        self.assertEqual(sum(a['net'] for a in jan['capital']), 1_425_590_137)

        last = t.op('sell', 'EXIT-60', FEB, project=p, lot=lot, trade=FEB, units='60', amount='6000000')
        t.op('collect', 'BAL', FEB, sale=sale, bank='QA-BAL', amount='2000000')
        t.op('collect', 'LAST', FEB, sale=last, bank='QA-LAST', amount='6000000')
        batch = t.op('distribution', 'FINAL', FEB, amount='14000000')
        # Day 423. GP receives 280,000 own capital and 100,000 of 557,110.69 Carry.
        t.payout(batch, t.gp, 'QA-GP', FEB, '380000')
        self.close(FEB)
        feb = self.report(FEB)
        self.assertEqual(feb['blockers'], [])
        self.check(feb['portfolio'][0], units=0, cost=0, value=0, receivable=0,
                   realized=400_000_000, received=900_000_000)
        self.check(feb['cash'], opening=600_000_000, change=762_000_000, closing=1_362_000_000, diff=0)
        self.check(feb['income'], opening=1_425_590_137, income=300_000_000, expenses=-74_409_863,
                   valuationChange=-400_000_000, net=-25_590_137, capitalMovement=-1_400_000_000,
                   closing=0, diff=0)
        self.check(feb['balance'], gross=0, net=0, carryBalance=0, liabilities=1_362_000_000)
        gl = {a['name']: a['closing'] for a in self.book(FEB)['accounts']}
        self.check(gl, 银行存款=1_362_000_000, 应收退出款=0, 长期股权投资=0, 预提业绩报酬=0,
                   应付业绩报酬=-45_711_069, 应付投资人分配=-1_316_288_931)
        capital = {a['code']: a for a in feb['capital']}
        self.check(capital['C-LPA'], declaredCarry=36_874_521, unpaid=803_125_479)
        self.check(capital['C-LPB'], declaredCarry=18_836_548, unpaid=513_163_452)
        self.check(capital['C-GPC'], carryPaid=10_000_000, paidOut=28_000_000, unpaid=0)
        self.assertEqual(t.ops(FEB)['reserved'], feb['balance']['liabilities'])
        self.record('ledger and capital', closing=gl, capital=list(capital.values()))
        self.assertEqual(self.report(JAN)['signature'], jan['signature'])
        self.assertEqual(self.attempt_submit(feb), 200)

    def check(self, row, **expected):
        self.assertEqual({k: row[k] for k in expected}, expected)
