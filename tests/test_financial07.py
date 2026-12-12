r"""R07 — synthetic month-end statements, sign-off and downloaded files over loopback.

Run from the repository root with the bundled runtime:
    .\runtime\python.exe -B -m unittest discover -s tests -p test_financial07.py -v
Each test gets a new server and a disposable database below .qa/finqa7.
"""
import hashlib
import json
import os
import re
import secrets
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from io import BytesIO
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

import test_http
import test_roles_c as roles


QA = test_http.ROOT / '.qa' / 'finqa7'
MONTH, START, END = '2026-01', '2026-01-01', '2026-01-31'
TITLE = 'R07 Harbor / Jan 2026'
SHEETS = ['Summary', 'Balance sheet', 'Income', 'Cash flows', 'Capital',
          'Portfolio', 'Journal', 'Performance', 'Evidence']
# Yuan. 395 days since 2025-01-01. Round the preferred return, then the Carry:
# (9m - 6m - 519452.05) * 20%, (5.7m - 3.8m - 246739.73) * 15%.
CARRY, NET = Decimal('744098.63'), Decimal('14255901.37')
# paid in, simulated gross, simulated Carry, simulated net
OWNERS = {
    'C-LPA': (6_000_000, 9_000_000, '496109.59', '8503890.41'),
    'C-LPB': (3_800_000, 5_700_000, '247989.04', '5452010.96'),
    'C-GPC': (200_000, 300_000, 0, 300_000),
}


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='run-', dir=QA))
    print('R07:', evidence.relative_to(test_http.ROOT), file=sys.stderr)


class TestFinancial07(roles.Checks):
    # Reuse account provisioning and ordinary HTTP transactions, never their tests.
    start = test_http.TestLocal.start
    stop = staticmethod(test_http.TestLocal.stop)
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team
    approved = test_http.TestLocal.approved
    funded = roles.TestRolesC.funded
    terms = roles.TestRolesC.terms
    data = roles.TestRolesC.data
    preview = roles.TestRolesC.preview
    review = roles.TestRolesC.review
    post = roles.TestRolesC.post
    op = roles.TestRolesC.op
    ops = roles.TestRolesC.ops
    payout = roles.TestRolesC.payout

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(dir=evidence, prefix='workspace-'))
        self.enterContext(patch.dict(os.environ, TMP=tmp, TEMP=tmp, TMPDIR=tmp,
                                     NO_PROXY='127.0.0.1,localhost'))
        for key in ('CX_QA_PDF', 'CX_ENGINE'):
            os.environ.pop(key, None)
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        self.root = Path(tmp) / 'R07 合成库'
        self.start()
        self.team()

    def record(self, label, **values):
        with (evidence / (self._testMethodName + '.jsonl')).open('a', encoding='utf8') as out:
            print(json.dumps(dict(check=label, **values), ensure_ascii=False), file=out)

    def amounts(self, row, **expected):
        for key, yuan in expected.items():
            self.amount(key, row[key], yuan)

    def params(self, **changes):
        return dict({'fund': self.f, 'month': MONTH}, **changes)

    def report(self, actor=None, **changes):
        args = self.params(**changes)
        r = (actor or self.prep).post('financials', **args)
        self.assertTrue(r['signature'])
        self.assertIsInstance(r['blockers'], list)
        self.assertTrue(all(isinstance(b, str) and b.strip() for b in r['blockers']))
        for key in ('capital', 'portfolio', 'history'):
            self.assertIsInstance(r[key], list, key)
        self.record('financials', request=args, response=r)
        return r

    def request(self, **changes):
        r = self.report(**changes)
        return self.params(**changes, signature=r['signature'])

    def refused(self, actor, path, statuses=(409, 422), **params):
        """Check real HTTP statuses. An unimplemented route is never a business block."""
        with self.assertRaises(AssertionError, msg=path + ' unexpectedly succeeded') as error:
            actor.post(path, **params)
        route, expected, status, reason = error.exception.args[0]
        self.record('denied', route=route, status=status, reason=reason)
        self.assertEqual((route, expected), (path, 200))
        self.assertIn(status, statuses, (path, status, reason))
        self.assertNotIn('操作不存在', reason)
        return status

    def assert_block(self, pattern):
        r = self.report()
        self.assertRegex(' '.join(r['blockers']), pattern)
        self.refused(self.prep, 'financial_submit', **self.params(signature=r['signature']))
        self.assertEqual(self.report()['history'], [])
        return r

    def ledger(self):
        book = self.rev.post('ledger', **self.params())
        self.assertEqual(book['debit'], book['credit'])
        return book

    def close(self, *, allow_gl_only=False):
        book = self.ledger()
        self.assertFalse(book['blocked'])
        self.rev.close_period(accept_warnings=allow_gl_only, **self.params(signature=book['signature']))
        self.assertEqual(self.ledger()['cutoff'], END)

    def accrued(self, lock=True):
        self.funded()
        self.op('carry_accrual', 'R07-CARRY', END)
        if lock:
            self.close()

    def submit(self, actor=None, **changes):
        args = self.request(**changes)
        row = (actor or self.prep).post('financial_submit', **args)
        self.assertEqual(row['status'], 'pending')
        self.assertTrue(row['id'])
        self.assertIs(type(row['version']), int)
        self.record('pending', id=row['id'], version=row['version'], signature=args['signature'])
        return row

    def command(self, row, **overrides):
        return dict({'fund': self.f, 'id': row['id'], 'version': row['version'],
                     'accept': True}, **overrides)

    def decision(self, row, **overrides):
        self.rev.post('financial_review', **self.command(row, **overrides))
        latest = self.report(self.rev)['history'][0]
        self.assertEqual(latest['id'], row['id'])
        if overrides.get('accept', True):
            self.assertEqual(latest['status'], 'approved')
        else:
            self.assertNotIn(latest['status'], ('pending', 'approved'))
        return latest

    def manual(self, number, amount, day=END, debit='银行存款', post=True):
        key = self.approved('manual', day=day, number=number, memo='R07 Synthetic income',
                            lines=[dict(account=debit, side='D', amount=amount),
                                   dict(account='投资收益', side='C', amount=amount)])
        if post:
            self.rev.post('post', fund=self.f, id=key, version=2)
        return key

    def investment(self, name='Harbor Asset'):
        key = self.op('project', 'R07-PROJ', roles.START, name=name, instrument='Equity',
                      approval='QA approval', contract='QA agreement', conditions='Met', limit='5000000')
        self.op('buy', 'R07-LOT', roles.START, project=key, trade=roles.START,
                units='100', amount='5000000', bank='QA-LOT')
        return key

    def test_00_control_one_year_and_month_end(self):
        """Check the independent oracle against the existing non-reporting APIs."""
        self.funded()
        self.amount('365 days', self.ops(START)['navBridge']['estimatedCarry'], 754_800)
        self.amount('395 days', self.ops(END)['navBridge']['estimatedCarry'], CARRY)
        self.op('carry_accrual', 'R07-CARRY', END)
        book = self.ledger()
        self.amounts(book, debit=CARRY, credit=CARRY)
        self.assertEqual([x['source'] for x in book['entries']], ['R07-CARRY'])
        self.amounts(self.ops(END)['navBridge'], gross=15_000_000, bookNet=NET, net=NET,
                     carryBalance=CARRY, adjustment=0, diff=0)
        self.close()

    def test_01_locked_statements_agree_to_ledger_and_individual_capital(self):
        self.accrued()
        r = self.report()
        self.assertEqual((r['start'], r['end'], r['blockers'], r['history']), (START, END, [], []))
        self.amounts(r['balance'], assets=15_000_000, liabilities=CARRY, book=NET, unrealized=0,
                     bookNet=NET, carryBalance=CARRY, gross=15_000_000, estimatedCarry=CARRY,
                     net=NET, adjustment=0, diff=0)
        self.amounts(r['income'], income=0, expenses=CARRY, result=-CARRY, valuationChange=0, net=-CARRY)
        self.amounts(r['cash'], opening=15_000_000, change=0, closing=15_000_000, diff=0)
        self.assertCountEqual([a['code'] for a in r['capital']], OWNERS)
        for a in r['capital']:
            paid, gross, carry, net = OWNERS[a['code']]
            owner = next(x for x in roles.OWNERS if x[1] == a['code'])
            self.assertEqual((a['name'], a['kind']), (owner[0], owner[2]))
            self.amount('preferred already distributed', a['preferred'], 0)
            self.amounts(a, paid=paid, returned=0, gross=gross, carry=carry, carryAccrued=carry,
                         net=net, unpaid=0, paidOut=0)
        for field in ('net', 'gross', 'carry'):
            balance = 'estimatedCarry' if field == 'carry' else field
            self.assertEqual(sum(x[field] for x in r['capital']), r['balance'][balance])
        book = {r['name']: r['closing'] for r in self.ledger()['accounts']}
        self.assertEqual(book['银行存款'], r['cash']['closing'])
        self.assertEqual(-book['预提业绩报酬'], r['balance']['carryBalance'])
        self.assertEqual(book['业绩报酬费用'], r['income']['expenses'])
        self.assertEqual(self.ops(END)['navBridge']['net'], r['balance']['net'])

    def test_02_open_month_blocks_signoff_until_reviewer_locks(self):
        self.accrued(lock=False)
        self.assert_block('(?i)锁|封账|lock|clos')
        args = self.params(signature=self.ledger()['signature'])
        self.prep.post('close', 403, **args)
        self.assertFalse(self.ledger()['cutoff'])
        self.close()
        self.rev.post('close', 409, **args)
        self.assertEqual(self.report()['blockers'], [])
        self.submit()

    def test_close_cannot_skip_carry_precheck(self):
        self.funded()
        self.op('carry_accrual', 'R07-STALE', START)
        first = self.rev.post('ledger', precheck=True, **self.params())
        self.assertEqual(first['carryDelta'], -1070137)
        self.assertTrue(any('Carry' in w for w in first['warnings']))
        cmd = self.params(signature=first['signature'])
        for control in ({}, {'acceptWarnings': True}, {'precheck':first['precheck']},
                        {'precheck': first['precheck'], 'acceptWarnings': 'yes'},
                        {'precheck':'old','acceptWarnings':True}):
            self.rev.post('close',409,**cmd,**control)
            self.assertFalse(self.ledger()['cutoff'])
        self.op('carry_accrual', 'R07-ADJUST', END)
        latest = self.rev.post('ledger', precheck=True, **self.params())
        self.assertEqual((latest['carryDelta'], latest['warnings']),(0, []))
        self.rev.post('close',409,**self.params(signature=latest['signature'],precheck=first['precheck'],acceptWarnings=True))
        self.rev.post('close',**self.params(signature=latest['signature'],precheck=latest['precheck']))
        self.assertEqual(self.ledger()['cutoff'],END)
        self.assertEqual(self.report()['blockers'],[])

    def test_03_prior_accrual_exceeds_month_end_estimate_even_after_lock(self):
        self.funded()
        self.op('carry_accrual', 'R07-EARLY', START)
        self.close(allow_gl_only=True)
        r = self.assert_block('(?i)计提|报酬|carry|accru')
        self.amounts(r['balance'], gross=15_000_000, carryBalance=754_800, bookNet=14_245_200,
                     estimatedCarry=CARRY, adjustment='-10701.37', net=NET, diff=0)

    def test_04_missing_terms_are_not_zero_carry(self):
        self.funded(catchup=None)
        self.close(allow_gl_only=True)
        r = self.assert_block('(?i)合同|条款|terms|agreement')
        self.assertIsNone(r['balance']['estimatedCarry'])

    def test_05_unvalued_position_stays_incomplete(self):
        self.funded(income=None)
        self.investment()
        self.close(allow_gl_only=True)
        r = self.assert_block('(?i)公允|估值|valu|mark')
        self.assertIsNone(r['balance']['net'])
        self.assertEqual(len(r['portfolio']), 1)

    def test_06_unclassified_posted_account_blocks_signoff(self):
        self.funded(income=None)
        self.manual('R07-UNMAPPED', '1234.56', debit='合成未映射资产')
        self.close(allow_gl_only=True)
        r = self.assert_block('(?i)科目|分类|映射|account|unmapped|classif')
        self.assertIsNone(r['balance']['net'])

    def test_07_fair_value_change_is_not_cash_or_double_counted_income(self):
        self.funded(income=None)
        project = self.investment()
        self.op('mark', 'R07-OPEN', '2025-12-31', project=project, amount='6000000')
        self.op('mark', 'R07-END', END, project=project, amount='10000000')
        self.op('carry_accrual', 'R07-CARRY', END)
        self.close()
        r = self.report()
        self.assertEqual(r['blockers'], [])
        self.amounts(r['balance'], assets=10_000_000, liabilities=CARRY, book=10_000_000-CARRY,
                     unrealized=5_000_000, bookNet=NET, gross=15_000_000, net=NET, diff=0)
        self.amounts(r['income'], income=0, expenses=CARRY, result=-CARRY,
                     valuationChange=4_000_000, net=4_000_000-CARRY)
        self.amounts(r['cash'], opening=5_000_000, change=0, closing=5_000_000, diff=0)
        position, = r['portfolio']
        self.amounts(position, cost=5_000_000, value=10_000_000)
        self.assertEqual(position['name'], 'Harbor Asset')
        self.submit()

    def test_08_period_boundaries_cash_and_income(self):
        self.funded()
        for number, day, n in [('JAN', END, '100'), ('APR', '2026-04-01', '200'),
                               ('MAY', '2026-05-31', '300.01'), ('JUN', '2026-06-01', '400')]:
            self.manual('R07-' + number, n, day)
        for span, first, opening, change, income in [
                ('month', '2026-05-01', 15_000_300, '300.01', '300.01'),
                ('quarter', '2026-04-01', 15_000_100, '500.01', '500.01'),
                ('year', START, 15_000_000, '600.01', '600.01'),
                ('itd', roles.START, 0, '15000600.01', '5000600.01')]:
            with self.subTest(span=span):
                r = self.report(month='2026-05', span=span)
                self.assertEqual((r['start'], r['end']), (first, '2026-05-31'))
                self.amounts(r['cash'], opening=opening, change=change, closing='15000600.01', diff=0)
                self.amounts(r['income'], income=income, expenses=0, result=income, net=income)
                self.amounts(r['balance'], assets='15000600.01', diff=0)

    def test_09_unposted_voucher_and_expired_snapshot(self):
        self.funded(income=None)
        key = self.manual('R07-WAIT', '1234.56', post=False)
        old = self.report()
        self.amounts(old['cash'], change=0, closing=10_000_000)
        self.amounts(old['income'], income=0)
        self.assertRegex(' '.join(old['blockers']), '(?i)未处理|待过账|pending')
        self.rev.post('close', 409, **self.params(signature=self.ledger()['signature']))
        self.rev.post('post', fund=self.f, id=key, version=2)
        new = self.report()
        self.assertNotEqual(old['signature'], new['signature'])
        self.amounts(new['cash'], change='1234.56', closing='10001234.56', diff=0)
        self.amounts(new['income'], income='1234.56', net='1234.56')
        stale = self.params(signature=old['signature'])
        self.prep.post('financial_preview', 409, format='xlsx', **stale)
        self.close()
        self.assertEqual(self.report()['blockers'], [])
        self.prep.post('financial_submit', 409, **stale)
        self.assertEqual(self.report()['history'], [])

    def test_10_declared_distributions_are_not_hypothetical_nav(self):
        self.funded()
        self.op('carry_accrual', 'R07-EST', START)
        batch = self.op('distribution', 'R07-DIST', START, amount='15000000')
        r = self.report()
        self.amounts(r['balance'], assets=15_000_000, liabilities=15_000_000, carryBalance=0,
                     gross=0, net=0, estimatedCarry=0, diff=0)
        self.amounts(r['cash'], change=0, closing=15_000_000)
        # Capital distributions total 14,245,200. GP Carry of 754,800 is a separate payable.
        partners = {x['code']: x for x in r['capital']}
        for code, returned, preferred, unpaid in [('C-LPA', 6_000_000, 480_000, 8_496_000),
                                                 ('C-LPB', 3_800_000, 228_000, 5_449_200),
                                                 ('C-GPC', 200_000, 0, 300_000)]:
            self.amounts(partners[code], returned=returned, preferred=preferred, net=0, gross=0,
                         carryAccrued=0, carry=0, unpaid=unpaid, paidOut=0)
        self.amount('declared not yet paid', sum(x['unpaid'] for x in r['capital']), 14_245_200)
        self.payout(batch, self.gp, 'R07-GP', '2026-01-02', '1054800')
        self.payout(batch, self.a, 'R07-A', '2026-01-03', '111.11')
        self.close()
        paid = self.report()
        self.assertEqual(paid['blockers'], [])
        self.amounts(paid['cash'], opening=15_000_000, change='-1054911.11', closing='13945088.89', diff=0)
        self.amounts(paid['balance'], assets='13945088.89', liabilities='13945088.89', net=0, diff=0)
        partners = {x['code']: x for x in paid['capital']}
        self.amounts(partners['C-LPA'], unpaid='8495888.89', paidOut='111.11')
        self.amounts(partners['C-GPC'], unpaid=0, paidOut=300_000, carryPaid=754_800)
        self.assertEqual(sum(x['unpaid'] for x in paid['capital']), paid['balance']['liabilities'])
        # Full distribution also leaves zero NAV, here with valid approved terms.
        self.decision(self.submit())

    def test_11_access_matrix_and_signed_file_gate(self):
        self.accrued()
        reader, ir = self.make('报告只读', 'read'), self.make('报告分发', 'ir')
        self.amounts(self.report(reader)['balance'], net=NET)
        for actor in (ir, self.admin):
            actor.post('financials', 403, **self.params())
        self.prep.post('financials', 403, month=MONTH)
        self.prep.post('financials', 403, **self.params(fund=self.other))
        args = self.request()
        for actor in (reader, ir, self.admin, self.rev):
            actor.post('financial_submit', 403, **args)
        for actor in (reader, ir, self.admin):
            for fmt in ('xlsx', 'pdf'):
                actor.post('financial_preview', 403, format=fmt, **args)
        row = self.submit()
        for actor in (reader, ir, self.admin, self.prep):
            actor.post('financial_review', 403, **self.command(row))
        for fmt in ('xlsx', 'pdf'):
            self.rev.post('financial_file', 409, fund=self.f, id=row['id'], format=fmt)
        self.assertEqual(self.report(reader)['history'][0]['status'], 'pending')
        self.decision(row)
        for fmt in ('xlsx', 'pdf'):
            for actor in (reader, ir, self.admin):
                actor.post('financial_file', 403, fund=self.f, id=row['id'], format=fmt)
        self.assertEqual(self.report(reader)['history'][0]['status'], 'approved')

    def test_12_changes_of_role_do_not_make_creator_independent(self):
        self.accrued()
        login = dict(user='报告经办转岗', password=secrets.token_urlsafe(24))
        uid = self.admin.post('user', **login)['id']
        actor = test_http.Client(self.url)
        self.admin.post('grant', fund=self.f, uid=uid, role='prepare')
        actor.post('login', **login)
        row = self.submit(actor)
        self.admin.post('grant', fund=self.f, uid=uid, role='review')
        actor.post('financial_review', 401, **self.command(row))
        actor.post('login', **login)
        actor.post('financial_review', 403, **self.command(row))
        actor.post('financial_review', 403, **self.command(row, accept=False, note='退回'))
        self.assertEqual(self.report()['history'][0]['status'], 'pending')
        self.decision(row)
        self.admin.post('grant', fund=self.f, uid=uid, role='none')
        actor.post('financial_file', 401, fund=self.f, id=row['id'], format='pdf')
        actor.post('login', **login)
        actor.post('financials', 403, **self.params())

    def test_13_isolate_history_and_files_even_for_dual_fund_reviewer(self):
        self.accrued()
        row = self.submit()
        login = dict(user='双基金报告复核', password=secrets.token_urlsafe(24))
        uid = self.admin.post('user', **login)['id']
        for f in (self.f, self.other):
            self.admin.post('grant', fund=f, uid=uid, role='review')
        dual = test_http.Client(self.url)
        dual.post('login', **login)
        self.assertEqual(self.report(dual, fund=self.other)['history'], [])
        self.assertEqual(self.report(dual, month='2025-12')['history'], [])
        self.assertEqual(self.report(dual)['history'][0]['id'], row['id'])
        self.refused(dual, 'financial_review', (403, 404), **self.command(row, fund=self.other))
        self.decision(row)
        for fmt in ('xlsx', 'pdf'):
            self.refused(dual, 'financial_file', (403, 404), fund=self.other, id=row['id'], format=fmt)
        self.assertEqual(self.report(dual, fund=self.other)['history'], [])

    def test_14_review_version_reason_and_resubmission(self):
        self.accrued()
        row = self.submit()
        self.prep.post('financial_submit', 409, **self.request())
        for fields in [dict(version=row['version']+1), dict(version=True), dict(accept='false'),
                       dict(accept=False), dict(accept=False, note='  ')]:
            with self.subTest(fields=fields):
                self.refused(self.rev, 'financial_review', **self.command(row, **fields))
                self.assertEqual(self.report()['history'][0]['status'], 'pending')
        returned = self.decision(row, accept=False, note='核对总账后重送')
        self.assertEqual(returned['note'], '核对总账后重送')
        self.rev.post('financial_review', 409, **self.command(row))
        self.prep.post('financial_file', 409, fund=self.f, id=row['id'], format='xlsx')
        again = self.submit()
        self.assertNotEqual(row['id'], again['id'])
        approved = self.decision(again)
        self.rev.post('financial_review', 409, **self.command(again))
        self.prep.post('financial_submit', 409, **self.request())
        self.assertEqual(self.report()['history'], [approved, returned])
        self.assertGreater(approved['revision'], returned['revision'])

    def test_15_signature_binds_body_and_options_are_validated(self):
        self.accrued()
        base = self.request(title=TITLE, language='en', sections=['income', 'cash'])
        for change in (dict(title='Changed'), dict(span='itd'), dict(language='zh'),
                       dict(sections=['cash', 'income']), dict(sections=['income'])):
            with self.subTest(change=change):
                stale = dict(base, **change)
                self.prep.post('financial_preview', 409, format='xlsx', **stale)
                self.prep.post('financial_submit', 409, **stale)
        for change in (dict(month='2026-13'), dict(span='week'), dict(language='fr'),
                       dict(sections=['cash', 'cash']), dict(sections=['unknown']), dict(title='a\nb')):
            with self.subTest(change=change):
                self.refused(self.prep, 'financials', (400, 422), **self.params(**change))
        self.refused(self.prep, 'financial_preview', (400, 422), format='docx', **base)
        self.assertEqual(self.report()['history'], [])

    def test_16_two_preparers_racing_one_snapshot(self):
        self.accrued()
        other = self.make('报告经办乙', 'prepare')
        params = self.request()
        gate = Barrier(2, timeout=10)

        def send(actor):
            gate.wait()
            try:
                return 200, actor.post('financial_submit', **params)['id']
            except AssertionError as exc:
                path, expected, status, _ = exc.args[0]
                self.assertEqual((path, expected), ('financial_submit', 200))
                return status, None

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcome = list(pool.map(send, (self.prep, other)))
        self.record('parallel submit', outcome=outcome)
        self.assertCountEqual([n for n, _ in outcome], [200, 409])
        one, = self.report()['history']
        self.assertEqual(one['id'], dict(outcome)[200])

    def test_17_post_submission_source_change_blocks_approval(self):
        self.accrued()
        row = self.submit()
        # A new project with no journal can change the locked period's portfolio.
        self.op('project', 'R07-LATE', END, name='New synthetic project', instrument='Equity',
                approval='QA approval', contract='QA agreement', conditions='Met', limit='10000')
        current = self.report()
        self.assertNotEqual(current['signature'], row['signature'])
        self.rev.post('financial_review', 409, **self.command(row))
        self.assertEqual(self.report()['history'][0]['status'], 'pending')
        self.prep.post('financial_file', 409, fund=self.f, id=row['id'], format='pdf')
        self.decision(row, accept=False, note='项目资料有变')

    def save_download(self, label, fmt, raw):
        self.assertIsInstance(raw, bytes)
        self.assertTrue(raw.startswith(b'PK' if fmt == 'xlsx' else b'%PDF-'))
        path = evidence / f'{label}.{fmt}'
        path.write_bytes(raw)
        self.record('download', name=path.name, size=len(raw), sha256=hashlib.sha256(raw).hexdigest())
        return path

    def check_xlsx(self, path, title, fingerprint, revision=None, language='en', subset=None):
        from openpyxl import load_workbook
        wb = load_workbook(BytesIO(path.read_bytes()), data_only=False)
        try:
            self.assertEqual(wb.sheetnames[0], 'Summary')
            self.assertEqual(wb.sheetnames[-1], 'Evidence')
            if subset is not None:
                self.assertEqual(wb.sheetnames[1:-1], subset)
            else:
                self.assertCountEqual(wb.sheetnames, SHEETS)
            self.record('workbook', sheets=wb.sheetnames)
            for sh in wb:
                for row in sh.rows:
                    for cell in row:
                        if cell.value == title:
                            self.assertEqual(cell.data_type, 's', f'{sh.title}!{cell.coordinate}')
            summary = list(wb['Summary'].values)
            fields = dict((row[0], row[1]) for row in summary)
            self.assertEqual(summary[0][1], title)
            en = language == 'en'
            self.assertEqual(fields['Fund' if en else '基金'], '成长二期')
            period = fields['Period' if en else '期间']
            self.assertIn(START, period)
            self.assertIn(END, period)
            self.assertEqual(fields['Snapshot SHA-256' if en else '取数指纹'], fingerprint)
            version = fields['Version' if en else '版本']
            if revision is None:
                self.assertIn('DRAFT', version)
                self.assertNotIn('APPROVED', version)
            else:
                self.assertIn('APPROVED', version)
                self.assertRegex(version, rf'\bR{revision}\b')
                self.assertNotIn('DRAFT', version)
                self.assertEqual(fields['Prepared by' if en else '经办'], '经办01')
                self.assertEqual(fields['Approved by' if en else '核准'], '复核02')

            def value(sheet, label, expected):
                found, = [row[1] for row in wb[sheet].values if row[0] == label]
                self.assertIsInstance(found, (int, float), (sheet, label))
                self.assertEqual(Decimal(str(found)), expected, (sheet, label))

            for sh in ('Summary', 'Balance sheet'):
                if sh not in wb.sheetnames:
                    continue
                value(sh, 'Gross NAV before Carry' if en else '计提业绩报酬前净值', 15_000_000)
                value(sh, 'Estimated Carry' if en else '模拟清算业绩报酬', CARRY)
                value(sh, 'Net NAV' if en else '模拟清算后净值', NET)
            if 'Income' in wb.sheetnames:
                value('Income', 'Period result' if en else '期间净损益', -CARRY)
            if 'Cash flows' in wb.sheetnames:
                value('Cash flows', 'Closing' if en else '期末', 15_000_000)
            if 'Capital' in wb.sheetnames:
                headers, *rows = wb['Capital'].values
                self.assertCountEqual([x[0] for x in rows], OWNERS)
                for row in rows:
                    paid, gross, carry, net = OWNERS[row[0]]
                    for label, n in [('Paid in' if en else '实缴', paid), ('Gross' if en else '分户毛额', gross),
                                     ('Carry' if en else '模拟扣除', carry), ('Net NAV' if en else '净权益', net)]:
                        self.assertEqual(Decimal(str(row[headers.index(label)])), Decimal(n), (row[0], label))
            if 'Journal' in wb.sheetnames:
                headers, *rows = wb['Journal'].values
                self.assertEqual({x[2] for x in rows}, {'R07-CARRY'})
                for label in ('Debit', 'Credit') if en else ('借方', '贷方'):
                    self.assertEqual(sum(Decimal(str(x[headers.index(label)])) for x in rows), CARRY)
            refs = list(wb['Evidence'].values)[1:]
            self.assertCountEqual([x[1] for x in refs], ['IN-C-LPA', 'IN-C-LPB', 'IN-C-GPC', 'GAIN-C', 'R07-CARRY'])
            for ref in refs:
                self.assertRegex(ref[3], r'^[0-9a-f]{64}$')
        finally:
            wb.close()

    def check_pdf(self, path, title, fingerprint, revision=None, language='en', subset=None):
        import pymupdf
        with pymupdf.open(stream=path.read_bytes(), filetype='pdf') as doc:
            self.assertFalse(doc.needs_pass)
            pages = [page.get_text() for page in doc]
            self.assertGreater(len(pages), 1)
            self.record('PDF', pages=len(pages), title=doc.metadata['title'], fingerprint=fingerprint)
        path.with_suffix('.txt').write_text('\n\f\n'.join(pages), encoding='utf8')
        def compact(text):
            return re.sub(r'\s+', '', text)

        cover = compact(pages[0])
        for field in (title, '成长二期', '15,000,000.00', '744,098.63', '14,255,901.37'):
            self.assertIn(compact(field), cover)
        for i, page in enumerate(pages, 1):
            contents = compact(page)
            for field in (START, END, fingerprint, 'DRAFT' if revision is None else 'APPROVED'):
                self.assertIn(field, contents, f'page {i}: {field}')
            if revision is not None:
                self.assertIn('APPROVED/R' + str(revision), contents)
                self.assertNotIn('DRAFT', contents)
            else:
                self.assertNotIn('APPROVED', contents)
        en = language == 'en'
        body = compact('\n'.join(pages[1:]))
        self.assertIn('Evidence' if en else '取数依据', body)
        self.assertIn('R07-CARRY', body)
        if subset is not None:
            pos = [body.index(compact(section)) for section in subset]
            self.assertEqual(pos, sorted(pos))
            self.assertNotIn('Balancesheet', body)
            self.assertNotIn('Performance', body)
        else:
            for n in ('-744,098.63', '8,503,890.41', '5,452,010.96', 'C-LPA', 'C-LPB', 'C-GPC'):
                self.assertIn(n, body)
            self.assertIn('Balancesheet' if en else '资产负债与净值', body)
            self.assertIn('Cashflows' if en else '现金收支', body)

    def check_files(self, label, args, row=None, subset=None):
        downloaded = {}
        for fmt in ('xlsx', 'pdf'):
            with self.subTest(label=label, fmt=fmt):
                if row is None:
                    raw = self.prep.post('financial_preview', format=fmt, **args)
                else:
                    raw = self.rev.post('financial_file', fund=self.f, id=row['id'], format=fmt)
                path = self.save_download(label, fmt, raw)
                downloaded[fmt] = raw
                checker = self.check_xlsx if fmt == 'xlsx' else self.check_pdf
                checker(path, args['title'], args['signature'], row['revision'] if row else None,
                        args['language'], subset)
        return downloaded

    def test_18_open_draft_downloads_zh_have_no_approval(self):
        self.accrued(lock=False)
        args = self.request(title='R07 合成财务报告', language='zh')
        self.check_files('draft-zh', args)
        self.assertEqual(self.report()['history'], [])
        self.prep.post('financial_submit', 409, **args)

    def test_19_approved_bilingual_files_and_prior_snapshot_are_immutable(self):
        self.accrued()
        args = self.request(title=TITLE, language='en')
        first = self.decision(self.submit(title=TITLE, language='en'))
        self.assertEqual(first['signature'], args['signature'])
        originals = self.check_files('approved-en', args, first)
        later = self.request(title='一月财报核准件', language='zh')
        second = self.decision(self.submit(title=later['title'], language='zh'))
        self.assertNotEqual(later['signature'], args['signature'])
        self.assertEqual(self.report()['history'], [second, first])
        self.check_files('approved-zh', later, second)
        self.manual('R07-NEXT', '777.77', '2026-02-01')
        for fmt, original in originals.items():
            again = self.prep.post('financial_file', fund=self.f, id=first['id'], format=fmt)
            self.assertEqual(hashlib.sha256(again).digest(), hashlib.sha256(original).digest())
        self.refused(self.rev, 'financial_file', (400, 422), fund=self.f, id=first['id'], format='docx')

    def test_20_ordered_subset_and_formula_like_title_remain_plain_text(self):
        self.accrued()
        options = dict(title='=1+2', language='en', sections=['cash', 'income'])
        args = self.request(**options)
        row = self.decision(self.submit(**options))
        self.check_files('plain-text', args, row, subset=['Cash flows', 'Income'])

    def test_21_zero_asset_balance_still_requires_approved_terms(self):
        """A full loss does not waive the explicit contract-completeness prerequisite."""
        self.funded(catchup=None, income=None)
        loss = self.approved('manual', number='R07-LOSS', day=END, memo='Synthetic full write-off',
                             lines=[dict(account='投资收益', side='D', amount='10000000'),
                                    dict(account='银行存款', side='C', amount='10000000')])
        self.rev.post('post', fund=self.f, id=loss, version=2)
        self.close(allow_gl_only=True)
        r = self.report()
        self.amounts(r['balance'], assets=0, book=0, diff=0)
        with self.subTest(stage='missing terms'):
            self.assertRegex(' '.join(r['blockers']), '(?i)合同|条款|terms|agreement')
        with self.subTest(stage='submission'):
            self.refused(self.prep, 'financial_submit', **self.params(signature=r['signature']))
        self.assertEqual(self.report()['history'], [])

    def test_22_future_investor_does_not_change_closed_month_or_expire_review(self):
        """An interest effective next month does not belong to the earlier report."""
        self.accrued()
        row = self.submit()
        self.manual('R07-FEB', '0.01', '2026-02-01')
        self.assertEqual(self.report()['signature'], row['signature'])
        self.approved('interest', name='Future Investor', code='R07-FUTURE', kind='LP',
                      commit='100000', rate='0', clause='QA next month', effective='2026-02-01')
        current = self.report()
        self.assertCountEqual([r['code'] for r in current['capital']], OWNERS)
        self.assertIn('R07-FUTURE', [a['code'] for a in self.report(month='2026-02')['capital']])
        with self.subTest(stage='cutoff'):
            self.assertNotIn('Future Investor', [r['name'] for r in current['performance']])
        with self.subTest(stage='stable fingerprint'):
            self.assertEqual(current['signature'], row['signature'])
        self.decision(row)
        from openpyxl import load_workbook
        import pymupdf
        for fmt in ('xlsx', 'pdf'):
            raw = self.rev.post('financial_file', fund=self.f, id=row['id'], format=fmt)
            self.save_download('closed-january', fmt, raw)
            if fmt == 'xlsx':
                wb = load_workbook(BytesIO(raw), read_only=True)
                try:
                    names = [r[1] for r in list(wb['Performance'].values)[1:]]
                    self.assertCountEqual(names, ['成长二期', 'LP A', 'LP B', 'GP C'])
                finally:
                    wb.close()
            else:
                with pymupdf.open(stream=raw, filetype='pdf') as doc:
                    text = ''.join(page.get_text() for page in doc)
                self.assertIn(row['signature'], text)
                self.assertNotIn('FutureInvestor', ''.join(text.split()))

    def test_23_missing_opening_mark_cannot_be_fixed_by_a_closing_mark(self):
        self.funded(income=None)
        project = self.investment()
        self.op('mark', 'R07-NEW-MARK', END, project=project, amount='5000000')
        self.close(allow_gl_only=True)
        r = self.assert_block('(?i)估值|mark|valu')
        self.amounts(r['balance'], assets=10_000_000, adjustment=0, diff=0)
        self.assertIsNone(r['income']['valuationChange'])
        self.assertIsNone(r['income']['net'])

    def test_24_later_close_does_not_expire_existing_approval_request(self):
        self.accrued()
        original = self.submit()
        self.manual('R07-AFTER', '0.01', '2026-02-01')
        feb = self.params(month='2026-02')
        ledger = self.rev.post('ledger', **feb)
        self.rev.close_period(accept_warnings=True, signature=ledger['signature'], **feb)
        self.assertEqual(self.ledger()['cutoff'], '2026-02-28')
        self.assertEqual(self.report()['signature'], original['signature'])
        self.decision(original)
        self.assertEqual(self.report(month='2026-02')['history'], [])
