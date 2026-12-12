"""Carry is earned in full while a separately reserved part is not yet payable."""
import sys,unittest,io,base64
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(root/'app'),str(root/'app/engines'),str(root/'tests')]
import test_deal_mode08,core,packets,financials
from openpyxl import load_workbook
D='2026-01-01'
L='2026-02-01'
HOLD='应付业绩报酬留存'
CARRY='应付业绩报酬'
class Retain(unittest.TestCase):
    def setUp(self):
        self.h=test_deal_mode08.Deals()
        self.h.setup()
        self.addCleanup(self.h.doCleanups)
        self.A,self.B,self.G=self.h.ids
        self.event,self.fail,self.state=self.h.event,self.h.fail,self.h.state
        self.common=dict(project=self.h.a,gp=self.G,hurdle='0',catchup='0',dayCount='ACT365',interestMode='simple')
    def terms(self):
        for i,c,h in [(self.A,'10','50'),(self.B,'15','20')]:
            self.event('deal_terms',interest=i,carry=c,holdPct=h,releaseAfter=L,**self.common)
    def declare(self):
        self.terms()
        return self.event('distribution',project=self.h.a,amount='1500000')
    def balances(self,day=D):
        s=self.state(day)
        self.assertFalse(s['navBridge']['payableDiff'])
        return {x['name']:x['balance'] for x in s['navBridge']['accounts']}
    def test_hold_and_maturity(self):
        v=self.declare()
        self.assertEqual((v['carry'],v['carryHeld']),(5250000,1950000))
        self.assertEqual((self.balances()[CARRY],self.balances()[HOLD]),(-3300000,-1950000))
        batch=self.state()['distributions'][0]
        gp=next(x for x in batch['rows'] if x['interest']==self.G)
        self.assertEqual((gp['due'],gp['retained'],gp['payableNow']),(20250000,1950000,18300000))
        self.fail('payout',interest=self.G,distribution=v['id'],amount='183000.01',bank='TEST-1')
        self.event('payout',interest=self.G,distribution=v['id'],amount='183000',bank='TEST-2')
        self.assertEqual(self.balances()[CARRY],0)
        self.fail('hold_release',interest=self.A,distribution=v['id'],amount='1')
        self.fail('hold_release',L,interest=self.G,distribution=v['id'],amount='1')
        self.fail('hold_release',L,interest=self.B,distribution=v['id'],amount='4500.01')
        before=self.state(L)
        release=self.event('hold_release',L,interest=self.B,distribution=v['id'],amount='4500')
        self.assertEqual(release['beneficiary'],self.G)
        after=self.state(L)
        self.assertEqual((before['cash'],before['reserved'],before['navBridge']['gross']),
                         (after['cash'],after['reserved'],after['navBridge']['gross']))
        self.assertEqual((self.balances(L)[CARRY],self.balances(L)[HOLD]),(-450000,-1500000))
        self.fail('hold_release',L,interest=self.B,distribution=v['id'],amount='0.01')
        self.fail('payout',L,interest=self.G,distribution=v['id'],amount='4500.01',bank='B-1')
        self.event('payout',L,interest=self.G,distribution=v['id'],amount='4500',bank='B-1')
        self.assertEqual(self.balances(L)[CARRY],0)
        self.assertEqual(self.balances()[HOLD],-1950000)
    def test_only_recover_paid_and_keep_original_attribution(self):
        v=self.declare()
        self.event('payout',interest=self.G,distribution=v['id'],amount='183000',bank='TEST-2')
        self.event('hold_release',L,interest=self.A,distribution=v['id'],amount='15000')
        self.fail('clawback',L,interest=self.G,distribution=v['id'],amount='33000.01',bank='TEST-3')
        x=self.event('clawback',L,interest=self.G,distribution=v['id'],amount='33000',bank='TEST-4')
        self.assertEqual({r['interest']:r['amount'] for r in x['refunds']},{self.A:1500000,self.B:1800000})
        self.fail('clawback',L,interest=self.G,distribution=v['id'],amount='0.01',bank='TEST-5')
        self.assertEqual(self.balances(L)[HOLD],-450000)
        self.assertEqual(next(r for r in self.state(L)['pools'] if r['id']=='@refund')['gross'],3300000)
    def test_bad_terms_and_manual_bypass(self):
        for extra in [dict(holdPct='100.01',releaseAfter=L),dict(holdPct='50'),dict(releaseAfter=L),
                      dict(holdPct='1',releaseAfter='2025-12-31'),dict(holdPct='-1',releaseAfter=L)]:
            self.fail('deal_terms',interest=self.A,carry='10',**self.common,**extra)
        with self.assertRaises(core.Error):
            self.h.call(0,'manual',number='XX',memo='Wrong',day=D,lines=[
                dict(account=HOLD,amount='1',side='D'),dict(account='银行存款',amount='1',side='C')])
    def test_fund_terms_without_override(self):
        self.event('terms',interest=self.A,gp=self.G,hurdle='0',carry='10',catchup='0',
                   holdPct='100',releaseAfter=L)
        v=self.event('distribution',project=self.h.a,amount='1500000')
        self.assertEqual(v['carryHeld'],3000000)
        self.assertEqual(self.balances()[CARRY],-2250000)
    def test_no_setting_no_held_funds(self):
        v=self.event('distribution',project=self.h.a,amount='1500000')
        self.assertNotIn('carryHeld',v)
        self.assertNotIn(HOLD,self.balances())
        self.assertEqual(self.balances()[CARRY],-5250000)
    def test_notice_and_payable_statement(self):
        v=self.declare()
        doc=dict(interest=self.G,capital=v['id'])
        fields,sig=packets.source(self.h.db,self.h.f,doc)
        self.assertEqual((fields['TOTAL'],fields['CARRY_HELD'],fields['ENTITLEMENT']),(18300000,1950000,20250000))
        self.assertEqual(fields['CARRY_IN'],5250000)
        s=financials.financials(self.h.db,self.h.f,dict(month='2026-01'))
        self.assertEqual(s['retention']['total'],1950000)
        self.assertEqual(len(s['retention']['rows']),2)
        import statement_files
        wb=load_workbook(io.BytesIO(statement_files.render(s,'xlsx')),read_only=True)
        self.addCleanup(wb.close)
        self.assertIn('Carry retention',wb.sheetnames)
        self.assertEqual(sum(row[6] for row in list(wb['Carry retention'].values)[1:]),19500)
        uploaded=base64.b64encode(packets.sheet(fields,sig,'review@example.invalid')).decode()
        with self.assertRaises(core.Error):
            self.h.call(0,'assemble',**doc,excel=uploaded,template=base64.b64encode((root/'app/distribution.docx').read_bytes()).decode())
        result=self.h.call(0,'assemble',**doc,excel=uploaded)
        self.assertTrue(result['id'])
