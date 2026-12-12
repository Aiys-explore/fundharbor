import sys,unittest,json,secrets
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(root/'app'),str(root/'app/engines')]
import core,business,deal_example,operations

D='2026-01-01'
class Deals(unittest.TestCase):
    def setup(self,**kwargs):
        self.db=core.connect(':memory:');self.addCleanup(self.db.close)
        db=self.db
        core.init(db)
        db.execute("insert into organization values('training')")
        users=[]
        for i in range(5):
            core.account(db,'U'+str(i),secrets.token_hex(16),int(i==4))
            users.append(core.one(db,'select id,name,admin from users where name=?','U'+str(i)))
        self.users=users
        self.f,self.ids,self.projects,self.lots=deal_example.seed(db,users[-1],users[:4],**kwargs)
        self.a,self.b=self.projects
        self.i=0
    def call(self,k,path,**kw):
        return business.dispatch(self.db,self.users[k],path,dict(fund=self.f,**kw))
    def state(self,day=D):
        return self.call(1,'ops',asof=day)
    def data(self,kind,day=D,**fields):
        self.i+=1
        return dict(type=kind,number='X'+str(self.i),ref='test',day=day,**fields)
    def event(self,*args,**fields):
        data=self.data(*args,**fields)
        v=self.call(0,'op_preview',data=data)
        x=self.call(0,'op_submit',data=data,signature=v['signature'])
        self.call(1,'op_review',id=x['id'],version=1,accept=True)
        if v['lines']:self.call(1,'post',id=x['id'],version=2)
        return dict(v,id=x['id'])
    def fail(self,*args,**fields):
        with self.assertRaises(core.Error):self.call(0,'op_preview',data=self.data(*args,**fields))
    def test_hypothetical_reconcile(self):
        self.setup()
        s=self.state()
        self.assertEqual(s['navBridge']['gross'],290000000)
        self.assertEqual(s['navBridge']['estimatedCarry'],24750000)
        self.assertEqual(s['navBridge']['net'],265250000)
        self.assertEqual(s['carryBalance'],0)
        v=self.event('carry_accrual')
        self.assertEqual(v['delta'],24750000)
        self.assertEqual(sum(l['amount_cents'] for l in v['lines'] if l['dr_cr']=='D'),24750000)
        s=self.state()
        self.assertEqual(s['navBridge']['adjustment'],0)
        self.assertEqual(s['navBridge']['bookNet'],s['navBridge']['net'])
        self.assertEqual(sum(a['carryAccrued'] for a in s['people']),24750000)
        self.assertEqual(sum(a['provision'] for a in s['pools']),24750000)
        self.fail('carry_accrual')
        self.fail('carry_release',project=self.b)
        self.assertEqual(self.event('carry_release',project=self.a)['delta'],-24750000)
    def test_capital_and_payment(self):
        self.setup()
        self.event('carry_accrual')
        self.fail('distribution',amount='1')
        self.fail('distribution',project=self.b,amount='0.01')
        self.fail('distribution',project='@reserve',amount='0.01')
        d=self.event('distribution',project=self.a,amount='1500000')
        self.assertEqual(d['principal'],100000000)
        self.assertEqual(d['carry'],5250000)
        self.assertEqual(d['releaseCarry'],5250000)
        self.assertEqual(self.state()['carryBalance'],19500000)
        n=self.event('distribution',project=self.a,amount='1000000')
        self.assertEqual(n['carry'],19500000)
        s=self.state()
        self.assertEqual([s['cash'],s['carryBalance'],s['reserved']],[250000000,0,250000000])
        self.assertEqual(s['navBridge']['net'],40000000)
        self.fail('distribution',project=self.a,amount='0.01')
        self.event('payout',interest=self.ids[2],distribution=d['id'],amount='202500',bank='R1')
        self.fail('clawback',interest=self.ids[2],distribution=d['id'],amount='52500.01',bank='R2')
        self.event('clawback',interest=self.ids[2],distribution=d['id'],amount='52500',bank='R2')
        self.assertEqual(self.state()['navBridge']['net'],45250000)
    def test_old_fund_not_changed(self):
        self.setup(policy=False)
        self.assertEqual(self.state()['navBridge']['estimatedCarry'],8100000)
        self.fail('distribution',project=self.a,amount='200')
        self.event('carry_accrual')
        self.fail('deal_policy',expenseMode='net')
        self.event('carry_release')
        self.event('distribution',amount='200')
        self.fail('deal_policy',expenseMode='net')
    def test_basis_required(self):
        self.setup(basis=False)
        self.assertIsNone(self.state()['navBridge']['estimatedCarry'])
        self.fail('carry_accrual')
        self.fail('distribution',project=self.a,amount='1')
        self.fail('deal_basis',lot=self.lots[0],basisMode='manual',shares='[]')
        def assign(a,b):
            return json.dumps([dict(interest=self.ids[i],amount=str(n)) for i,n in enumerate((a,b))])
        self.fail('deal_basis',lot=self.lots[0],basisMode='manual',shares=assign(900000,99999))
        self.event('deal_basis',lot=self.lots[0],basisMode='manual',shares=assign(900000,100000))
        self.fail('deal_basis',lot=self.lots[1],basisMode='manual',shares=assign(900000,100000))
        self.fail('deal_basis',lot=self.lots[0],basisMode='auto')
        self.event('deal_basis',lot=self.lots[1],basisMode='auto')
        self.assertEqual(self.event('carry_accrual')['delta'],29250000)
    def test_grants_and_stale_preview(self):
        self.setup()
        data=self.data('carry_accrual')
        for k in (1,2,3,4):
            with self.assertRaises(core.Error):self.call(k,'op_preview',data=data)
        v=self.call(0,'op_preview',data=data)
        self.event('deal_terms',project=self.a,interest=self.ids[0],gp=self.ids[2],hurdle='0',carry='1',catchup='0',
                   dayCount='ACT365',interestMode='simple')
        with self.assertRaises(core.Error):self.call(0,'op_submit',data=data,signature=v['signature'])
        self.fail('deal_terms',project=self.b,interest=self.ids[2],gp=self.ids[2],hurdle='0',carry='0',catchup='0')
    def test_partial_release_only_one_project(self):
        self.setup()
        dt='2026-01-02'
        self.event('mark',dt,project=self.b,amount='1500000')
        self.assertEqual(self.event('carry_accrual',dt)['target'],29250000)
        self.assertEqual(self.event('carry_release',dt,project=self.a)['delta'],-24750000)
        self.assertEqual(self.state(dt)['carryBalance'],4500000)
        self.assertEqual(self.event('carry_accrual',dt,project=self.a)['delta'],24750000)
        self.event('mark','2026-01-03',project=self.b,amount='500000')
        self.assertEqual(self.event('carry_accrual','2026-01-03')['delta'],-4500000)
        self.fail('distribution',dt,project=self.a,amount='10')
