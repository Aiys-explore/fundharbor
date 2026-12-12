"""An interim allocation must not reuse a previous close's exchange rate."""
import sys,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines'),str(ROOT/'tests')]
import test_opening08,core,financials
DAY='2026-01-15'
class Interim(unittest.TestCase):
    def setUp(self):
        self.h=f=test_opening08.Opening()
        f.setUp()
        self.addCleanup(f.doCleanups)
        self.call=f.call
        f.setup_opening()
        start='2026-01-01'
        ids=[]
        for i,kind in enumerate(('LP','GP')):
            a=self.call(0,'interest',code='IN'+str(i),name='Demo '+kind,kind=kind,rate='0',
                      effective=start,commit='30' if not i else '0.01',clause='Example capital')
            self.call(1,'decision',id=a['id'],version=1,accept=True)
            ids.append(a['id'])
            self.op('kyc','KYC'+str(i),start,interest=a['id'],category='entity',owners='Demo',identity='FR',
                    clearance='passed',screening='OK',signer='Sample',suitability='Checked',signed=start,expires='2027-12-31')
        self.op('terms','T1',start,gp=ids[1],interest=ids[0],carry='20',hurdle='0',catchup='0')
        p=dict(number='C01',quarter='2026-Q1',investment='30.01',fee=False,due=start)
        c=self.call(0,'capital',signature=self.call(0,'preview',**p)['signature'],**p)
        self.call(1,'decision',id=c['id'],version=1,accept=True)
        self.h.approve(self.call(0,'journal',capital=c['id'],interest=ids[0],day=start,source='CASH',amount='30'))
    def op(self,t,num,day,**kw):
        data=dict(type=t,number=num,ref='Example',day=day,**kw)
        v=self.call(0,'op_preview',data=data)
        e=self.call(0,'op_submit',data=data,signature=v['signature'])
        self.call(1,'op_review',id=e['id'],version=1,accept=True)
        if v['lines']:self.call(1,'post',id=e['id'],version=2)
        return v
    def fx(self,rate='7.2',day=DAY):
        req=dict(kind='fx',eventDate=True,day=day,book='A')
        s=self.call(0,'basis_state',**req)
        self.assertFalse(s['issues'])
        return dict(req,number='EV'+day,signature=s['signature'],source='Synthetic business day fixing',holdings=[],
               confirmNoChange=True,rows=[dict(key=s['rows'][0]['key'],rate=rate,monetary=True,reasons='')])
    def calc(self,t='carry_accrual',day=DAY):
        d=dict(type=t,day=day,ref='Example policy',number='N')
        if t=='distribution':d.update(amount='100')
        return self.call(0,'op_preview',data=d)
    def blocked(self,t='carry_accrual',day=DAY):
        with self.assertRaisesRegex(core.Error,'FX'):self.calc(t,day)
    def test_interim_gain_and_independent_close(self):
        self.blocked()
        self.blocked('distribution')
        self.assertTrue(self.h.state('fx',DAY)['issues'])
        fx=self.fx()
        self.assertEqual(self.call(0,'basis_preview',**fx)['amount'],200)
        sent=self.h.submit(fx)
        self.blocked()
        self.h.approve(sent)
        v=self.calc()
        self.assertEqual((v['target'],v['nav']),(1440,10200))
        self.assertIn('valuationEvidence',v)
        self.assertEqual(self.calc('distribution')['carry'],1400)
        self.blocked(day='2026-01-16')
        self.assertTrue(self.call(1,'ledger',month='2026-01',precheck=True)['hardStops'])
        self.h.approve(self.h.submit(self.h.fx(rate='7.4',number='F-END')))
        s=financials.financials(self.h.db,self.h.f,dict(month='2026-01'))
        self.assertEqual((s['cash']['fxEffect'],s['cash']['netFlows']),(400,3000))
        self.assertFalse(any('FX review required' in x for x in s['blockers']))
    def test_zero_is_a_review_and_bound_to_day(self):
        p=self.fx('7.00')
        x=self.h.submit(p)
        self.blocked()
        self.call(1,'basis_decide',id=x['id'],signature=x['signature'],accept=True)
        a=self.op('carry_accrual','A1',DAY)
        self.assertEqual(a['target'],1400)
        self.blocked('distribution','2026-01-16')
        self.blocked('distribution','2026-01-31')
        self.assertEqual(self.op('carry_release','A2','2026-01-16')['target'],0)
    def test_day_mode_tamper(self):
        p=self.fx()
        for bad in (False,'true',1,None):
            with self.assertRaises(core.Error):self.call(0,'basis_preview',**dict(p,eventDate=bad))
        with self.assertRaises(core.Error):self.call(0,'basis_state',book='A',kind='opening',eventDate=True,day=DAY)
    def test_month_end_also_requires_current_fx(self):
        self.blocked('distribution','2026-01-31')
        self.h.approve(self.h.submit(self.h.fx()))
        self.assertEqual(self.calc(day='2026-01-31')['target'],1440)
