"""Hand-calculated scenarios for the whole-fund comparison and a holdback redirected to an LP."""
import unittest,sys,io,base64
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines'),str(ROOT/'tests')]
import test_deal_mode08,test_retention08,core,packets,financials,statement_files
from openpyxl import load_workbook

class Review(unittest.TestCase):
    def setUp(self):
        self.h=f=test_deal_mode08.Deals()
        f.setup()
        self.addCleanup(f.doCleanups)
        self.a,self.b,self.g=f.ids
        self.day='2026-01-01'
    def state(self):
        return self.h.state(self.day)
    def report(self):
        return self.state()['carryReview']
    def declare(self,n='2500000'):
        return self.h.event('distribution',project=self.h.a,amount=n)['id']
    def test_liquidation_does_not_create_a_claim_or_an_entry(self):
        n=self.h.db.total_changes
        review=self.report()
        self.assertEqual(n,self.h.db.total_changes)
        summary=review['totals']
        self.assertEqual((summary['whole'],summary['declared'],summary['projected'],summary['excess'],summary['paidRisk']),
                         (8100000,0,24750000,0,0))
        self.assertEqual(self.state()['carryBalance'],0)
    def test_keep_unpaid_separate(self):
        key=self.declare()
        report=self.report()
        self.assertEqual([report['totals'][k] for k in ('whole','declared','projected','excess','paidRisk')],
                        [8100000,24750000,24750000,16650000,0])
        self.assertEqual({r['code']:r['excess'] for r in report['rows']},{'L1':12600000,'L2':4050000})
        self.h.event('payout',distribution=key,amount='497500',bank='P-G',interest=self.g)
        self.assertEqual(self.report()['totals']['paidRisk'],16650000)
        self.h.event('clawback',distribution=key,amount='247500',bank='R-G',interest=self.g)
        totals=self.report()['totals']
        self.assertEqual([totals[k] for k in ('refunded','excess','paidRisk','whole')],[24750000,0,0,8100000])
        self.h.event('distribution',project='@refund',amount='247500')
        self.assertEqual(self.report()['totals']['whole'],8100000)
    def test_no_fabricated_source_on_pooled_partial_payment(self):
        key=self.declare()
        self.h.event('payout',distribution=key,amount='260000',bank='P-10',interest=self.g)
        self.assertIsNone(self.report()['totals']['paidRisk'])
        self.h.event('payout',distribution=key,amount='237500',bank='P-20',interest=self.g)
        self.assertEqual(self.report()['totals']['paidRisk'],16650000)
    def test_preserve_prior_distributions_and_avoid_double_counting(self):
        self.declare('1500000')
        partial=self.report()['totals']
        self.assertEqual([partial[k] for k in ('projected','declared','excess','whole')],[24750000,5250000,0,8100000])
        self.declare('1000000')
        self.assertEqual(self.report()['totals']['excess'],16650000)
        self.assertEqual(self.report()['totals']['whole'],8100000)
    def test_returns_do_not_net_unrelated_lp_shortfall(self):
        self.h.event('terms',interest=self.b,gp=self.g,carry='50',hurdle='0',catchup='0')
        self.declare()
        r=self.report()['totals']
        self.assertEqual(r['whole'],5400000+13500000)
        self.assertEqual(r['excess'],12600000)
    def test_scope_and_report(self):
        self.declare()
        raw,_=self.h.call(0,'op_report',asof=self.day,columns=['paid','nav'])
        w=load_workbook(io.BytesIO(raw),read_only=True)
        self.addCleanup(w.close)
        self.assertIn('Carry review',w.sheetnames)
        self.assertIn('Whole fund replay',w.sheetnames)
        with self.assertRaises(core.Error):self.h.call(3,'op_report',asof=self.day,columns=['paid','nav'])
    def test_price_missing_rejects_scenario_without_breaking_workbench(self):
        self.day='2025-12-01'
        self.assertIsNone(self.report()['totals'])
        self.assertTrue(self.report()['issues'])

class Redirect(unittest.TestCase):
    def setUp(self):
        self.r=r=test_retention08.Retain()
        r.setUp()
        self.addCleanup(r.doCleanups)
        self.day='2026-02-01'
        self.dist=r.declare()['id']
        self.args=dict(interest=r.A,distribution=self.dist,amount='10000')
    def test_reject_corrupt_gp_or_batch_totals(self):
        from retention import apply
        for where,field in [('batch','remaining'),(self.r.G,'recoverable'),(self.r.G,'carryRemaining'),
                            (self.r.G,'redirected'),(self.r.A,'transferred')]:
            b=self.r.state(self.day)['distributions'][0]
            target=b if where=='batch' else next(x for x in b['rows'] if x['interest']==where)
            target[field]=target.get(field,0)+1
            event=dict(type='hold_release',amount=1,data={'interest':self.r.A})
            with self.subTest(key=field),self.assertRaises(core.Error):apply(b,event)
    def test_transfer_held_to_charged_lp_and_preserve_original_notice(self):
        r=self.r
        prior=r.state(self.day)
        doc=dict(interest=r.G,capital=self.dist)
        old=packets.source(r.h.db,r.h.f,doc)
        a=r.event('hold_return',self.day,**self.args)
        self.assertEqual([(x['account'],x['dr_cr'],x['amount_cents']) for x in a['lines']],
            [('应付业绩报酬留存','D',1000000),('应付投资人分配','C',1000000)])
        state=r.state(self.day)
        self.assertEqual((prior['cash'],prior['reserved'],prior['navBridge']['net']),
                         (state['cash'],state['reserved'],state['navBridge']['net']))
        self.assertFalse(state['navBridge']['payableDiff'])
        self.assertEqual(state['retention']['total'],950000)
        self.assertEqual(sum(x['transferred'] for x in state['retention']['rows']),1000000)
        self.assertEqual(sum(x['released'] for x in state['retention']['rows']),0)
        by={x['interest']:x for x in state['distributions'][0]['rows']}
        self.assertEqual([by[r.G][k] for k in ('due','remaining','payableNow','retained')],[20250000,19250000,18300000,950000])
        self.assertEqual(by[r.A]['remaining'],88000000)
        self.assertEqual(packets.source(r.h.db,r.h.f,doc),old)
        r.fail('hold_release',self.day,**self.args)
        r.fail('hold_return',self.day,**self.args)
        r.event('payout',self.day,distribution=self.dist,interest=r.A,amount='880000',bank='BANK-A')
        r.event('payout',self.day,distribution=self.dist,interest=r.G,amount='183000',bank='BANK-G')
        r.fail('clawback',self.day,distribution=self.dist,interest=r.G,amount='33000.01',bank='BK-X')
        r.event('clawback',self.day,distribution=self.dist,interest=r.G,amount='33000',bank='RETURN')
        self.assertFalse(r.state(self.day)['navBridge']['payableDiff'])
        self.assertEqual(r.state(self.day)['carryReview']['totals']['refunded'],4300000)
        s=financials.financials(r.h.db,r.h.f,dict(month='2026-02'))
        w=load_workbook(io.BytesIO(statement_files.render(s,'xlsx')),read_only=True)
        self.addCleanup(w.close)
        self.assertEqual(sum(x[9] for x in list(w['Carry retention'].values)[1:]),10000)
    def test_invalid_date_cash_or_recipient(self):
        r=self.r
        r.fail('hold_return',**self.args)
        r.fail('hold_return',self.day,bank='NOT-CASH',**self.args)
        r.fail('hold_return',self.day,**dict(self.args,interest=r.G))
        r.fail('hold_return',self.day,**dict(self.args,amount='15000.01'))
    def test_transfer_after_release_and_cannot_use_twice(self):
        r=self.r
        r.event('hold_release',self.day,**dict(self.args,amount='5000'))
        r.event('hold_return',self.day,**self.args)
        r.fail('hold_return',self.day,**dict(self.args,amount='0.01'))
        r.fail('hold_release',self.day,**dict(self.args,amount='0.01'))
        self.assertEqual(r.state(self.day)['retention']['total'],450000)
