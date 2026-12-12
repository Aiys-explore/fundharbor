"""Independent local cases covering remaining lifecycle controls and rollback."""
import unittest,sys,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.extend([str(ROOT/'app'),str(ROOT/'app'/'engines')])
from core import init,connect,one,Error
from business import dispatch
from snapshot import snapshot
from demo import setup
from performance import xirr

class OperatingControls(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file=Path(tmp.name)/'Local sample.sqlite'
        self.db=connect(self.file)
        self.addCleanup(self.db.close)
        init(self.db);setup(self.db)
        self.f=one(self.db,"select id from funds where name='Harbor I'")['id']
        self.p=one(self.db,"select id,admin from users where name='经办01'")
        self.r=one(self.db,"select id,admin from users where name='复核02'")
    def call(self,path,rev=False,**p):
        self.db.execute('begin immediate')
        try:
            result=dispatch(self.db,self.r if rev else self.p,path,dict(fund=self.f,**p))
            self.db.commit()
            return result
        except Exception:
            self.db.rollback()
            raise
    def state(self):return self.call('ops',asof='2026-12-31')
    def event(self,t,number,day='2026-01-01',post=True,**kw):
        d=dict(type=t,number=number,day=day,ref='Original · 1',**kw)
        preview=self.call('op_preview',data=d)
        a=self.call('op_submit',data=d,signature=preview['signature'])
        b=self.call('op_review',True,id=a['id'],version=1,accept=True)
        if post and preview['lines']:self.call('post',True,id=a['id'],version=b['version'])
        return b['id']
    def test_fee_agreement_and_overlap(self):
        self.f=one(self.db,"select id from funds where name='示例成长二期'")['id']
        lp=self.state()['people'][0]
        params=dict(name='Management',vendor='Manager',start='2026-01-01',end='2026-01-31',frequency='month',
            method='rate',base='60000000',rate='2',interest=lp['id'])
        with self.assertRaises(Error):self.event('plan','BAD',**dict(params,rate='1'))
        self.event('plan','M-1',**params)
        with self.assertRaises(Error):self.event('plan','M-2',**dict(params,start='2026-01-31',end='2026-02-28'))
        self.assertEqual(self.state()['reminders'][0]['amount'],10191781)
    def test_release_and_prepayment(self):
        plan=self.state()['plans'][0]['id']
        dt='2026-10-31'
        self.event('advance','PRE',dt,plan=plan,amount='3000',bank='ADV')
        self.event('accrue','AC',dt,plan=plan,period=dt)
        self.event('release','REL',dt,plan=plan,amount='200')
        inv=self.event('invoice','INV',dt,plan=plan,amount='3700')
        self.assertEqual(self.state()['feesDue'],70000)
        self.event('pay','FINAL',dt,invoice=inv,amount='700',bank='TEST-FINAL')
        s=self.state()
        self.assertEqual((s['feesDue'],s['prepaid'],s['cash']),(0,0,1499630000))
        self.assertEqual(s['metrics'][0]['received'],0)
    def test_no_reversal_of_pledged_contribution(self):
        journal=next(a for a in self.call('state')['items'] if a['kind']=='journal')
        self.event('distribution','DIST',amount='15000000')
        with self.assertRaisesRegex(Error,'该户实缴已用于分配'):
            self.call('reverse',original=journal['id'],number='REVERSE',day='2026-01-02',memo='test')
        self.assertEqual(self.state()['reserved'],1500000000)

    def test_carry_limit_and_clawback(self):
        i=self.state()['people'][2]['id']
        dist=self.event('distribution','DIST',amount='15000000')
        params=dict(distribution=dist,interest=i)
        self.event('payout','GP-pay',amount='1054800',bank='GP',**params)
        self.assertEqual(self.state()['people'][2]['carryPaid'],75480000)
        with self.assertRaises(Error):self.event('clawback','X',amount='754800.01',bank='OVER',**params)
        self.event('clawback','Y',amount='4800',bank='CB',**params)
        s=self.state()
        self.assertEqual((s['people'][2]['carryPaid'],s['available']),(75000000,480000))
        self.assertEqual(s['people'][2]['paidOut'],30000000)
    def test_approve_then_return_before_posting(self):
        i=self.event('distribution','TEST',post=False,amount='100000')
        self.assertEqual(self.state()['reserved'],0)
        summary=self.call('state',True)['linkedJournals']
        self.assertTrue(any(a['id']==i for a in summary))
        self.call('op_return',True,id=i,version=2,note='Evidence incomplete')
        with self.assertRaises(Error):self.call('post',True,id=i,version=2)
        self.call('op_void',id=i,version=3,note='Replace')
        self.assertFalse(any(a['id']==i for a in self.call('state',True)['linkedJournals']))
    def test_suspend_and_reinstate(self):
        i=self.state()['people'][0]['id']
        self.event('freeze','K-HOLD',interest=i)
        with self.assertRaises(Error):self.event('distribution','STOP',amount='1')
        self.event('kyc','K-NEW','2026-01-02',interest=i,category='person',identity='K2',signer='Test',
             suitability='Checked',screening='Pass',clearance='passed',signed='2025-11-01',expires='2027-12-31')
        self.event('distribution','GO','2026-01-02',amount='1')
        self.assertEqual(self.state()['reserved'],100)
    def test_snapshot_keeps_six_modules(self):
        self.event('distribution','DIST',amount='15000000')
        before=self.state()
        backup=self.file.parent/'backup.sqlite'
        restored=self.file.parent/'new'/'workspace.sqlite'
        snapshot(self.file,backup);snapshot(backup,restored)
        self.db=connect(restored)
        self.addCleanup(self.db.close)
        self.assertEqual(self.state(),before)
        self.assertFalse(one(self.db,'select * from sessions'))
    def test_signed_cash_flow_ambiguity(self):
        self.assertIsNone(xirr([('2025-02-01',100),('2025-02-01',-100)])['rate'])
        self.assertAlmostEqual(xirr([('2025-01-01',-100),('2026-01-01',80)])['rate'],-.2)
        self.assertAlmostEqual(xirr([('2025-01-01',-100),('2026-01-01',200),('2027-01-01',-100)])['rate'],0)
