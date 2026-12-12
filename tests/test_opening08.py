"""Opening balances and closing currency tests. Money in integer cents."""
import sys,unittest,secrets
from pathlib import Path
from io import BytesIO
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines')]
from openpyxl import load_workbook
import business,core,je_workspace
import test_history08 as samples

class Opening(unittest.TestCase):
    def setUp(self):
        db=self.db=core.connect(':memory:')
        self.addCleanup(db.close)
        core.init(db)
        db.execute("insert into organization values('test')")
        users=[]
        for i in range(5):
            core.account(db,'Role'+str(i),secrets.token_hex(16),int(i==4))
            users.append(core.one(db,'select id,name,admin from users where name=?','Role'+str(i)))
        self.users=users
        self.f=business.admin(db,users[4],dict(name='Demo balance'),'fund')['id']
        for u,role in zip(users,('prepare','review','read','ir')):
            business.admin(db,users[-1],dict(uid=u['id'],fund=self.f,role=role),'grant')
        sample=samples.Replay()
        sample.setUp()
        self.doc=sample.d
        self.doc['stores']['vouchers']=[]
        self.doc['stores']['sources']=[]
        self.doc['_rev']=0
        self.store()
        self.lines=[
            dict(code='100',account='银行存款',currency='USD',native='10',usd='10',cny='70'),
            dict(code='300',account='期初权益',currency='USD',native='-10',usd='-10',cny='-70')]
    def store(self):
        self.doc['_rev']+=1
        je_workspace.save(self.db,self.f,self.users[0]['id'],self.doc,{'book_locks':{}},'Fixture')
    def call(self,i,path,**p):
        return business.dispatch(self.db,self.users[i],path,dict(fund=self.f,**p))
    def state(self,kind='opening',day='2025-12-31',role=0):
        return self.call(role,'basis_state',kind=kind,day=day,book='A')
    def payload(self,kind='opening',day='2025-12-31',rows=None,number='OPEN'):
        s=self.state(kind,day)
        return dict(kind=kind,day=day,book='A',signature=s['signature'],number=number,source='Reviewed TB / rates',
                    rows=rows or self.lines,holdings=[])
    def submit(self,p):
        pre=self.call(0,'basis_preview',**p)
        return self.call(0,'basis_submit',previewSignature=pre['signature'],**p)
    def approve(self,a):
        self.call(1,'decision',id=a['id'],version=1,accept=True)
        return self.call(1,'post',id=a['id'],version=2)
    def setup_opening(self):
        return self.approve(self.submit(self.payload()))
    def fx(self,asof='2026-01-31',rate='7.2',number='FX1'):
        a=self.state('fx',asof)
        self.assertEqual(len(a['rows']),1)
        return self.payload('fx',asof,[dict(key=a['rows'][0]['key'],monetary=True,rate=rate,reasons='')],number)
    def test_opening_fx_and_gl(self):
        self.setup_opening()
        s=self.state('fx','2026-01-31')
        self.assertEqual((s['rows'][0]['native'],s['rows'][0]['usd'],s['rows'][0]['cny']),(1000,1000,7000))
        self.assertTrue(s['rows'][0]['mandatory'])
        self.approve(self.submit(self.fx()))
        gl=self.call(2,'ledger',month='2026-01')
        by={v['name']:v for v in gl['accounts']}
        self.assertEqual((by['银行存款']['opening'],by['银行存款']['debit'],by['银行存款']['closing']),(7000,200,7200))
        self.assertEqual(by['汇兑损益']['closing'],-200)
        self.assertEqual(self.state('fx','2026-02-28')['rows'][0]['native'],1000)
        self.approve(self.submit(self.fx('2026-02-28','6.9','FX2')))
        gl=self.call(1,'ledger',month='2026-02')
        self.assertEqual(gl['debit'],300)
        self.assertEqual(next(x for x in gl['accounts'] if x['name']=='银行存款')['closing'],6900)
    def test_receipt_revalidation_and_export(self):
        pre=self.payload()
        wb,name=self.call(0,'basis_excel',**pre)
        work=load_workbook(BytesIO(wb),read_only=True)
        self.addCleanup(work.close)
        self.assertTrue(name.endswith('.xlsx'))
        self.assertTrue({'Balances','Holdings','Evidence'}<=set(work.sheetnames))
        a=self.submit(pre)
        with self.assertRaises(core.Error):self.submit(pre)
        with self.assertRaises(core.Error):self.call(0,'decision',id=a['id'],version=1,accept=True)
        self.approve(a)
        self.assertTrue(self.state()['issues'])
        with self.assertRaises(core.Error):self.submit(self.payload(number='DUP'))
    def test_no_automatic_opening(self):
        self.doc['stores']['meta']=[]
        self.store()
        self.assertTrue(self.state()['issues'])
        with self.assertRaises(core.Error):self.submit(self.payload())
    def test_rerun_and_rights(self):
        p=self.payload()
        a=self.submit(p)
        self.doc['stores']['meta'][0]['value']['rows'][0]['cents']+=1
        self.store()
        with self.assertRaises(core.Error):self.approve(a)
        for actor in (1,2,3,4):
            with self.assertRaises(core.Error):self.call(actor,'basis_preview',**p)
        with self.assertRaises(core.Error):self.state(role=3)
        self.assertFalse(self.state(role=2)['rows'])
        with self.assertRaises(core.Error):self.call(2,'basis_excel',**p)
    def test_no_unbalanced_sides_or_controlled_overrides(self):
        for k,v in [('cny','69.99'),('usd','10.01'),('native','100'),('account','预提业绩报酬'),
                    ('account','期初权益'),('code','300'),('native','1e1'),('cny','70.000'),('currency','x')]:
            with self.subTest(k=k,v=v):
                lines=[dict(self.lines[0],**{k:v}),self.lines[1]]
                with self.assertRaises(core.Error):self.submit(self.payload(rows=lines))
        with self.assertRaises(core.Error):self.submit(dict(self.payload(),holdings=[{'asset':'other','code':'100','cny':'1'}]))
    def test_no_skip_cash_or_bad_fx(self):
        self.setup_opening()
        self.assertTrue(self.state('fx','2026-01-27')['issues'])
        p=self.fx()
        for rates in [[],[dict(p['rows'][0],monetary=False,rate='',reasons='ignore')],p['rows']*2,
                      [dict(p['rows'][0],monetary=1)],[dict(p['rows'][0],rate='0')],[dict(p['rows'][0],rate='7.000000001')]]:
            with self.assertRaises(core.Error):self.submit(dict(p,rows=rates))
        self.approve(self.submit(p))
        with self.assertRaises(core.Error):self.submit(dict(p,number='DUPFX'))
    def test_mixed_currency(self):
        left=dict(self.lines[0],currency='HKD',native='39',usd='5',cny='35')
        right=dict(self.lines[0],native='5',usd='5',cny='35')
        self.approve(self.submit(self.payload(rows=[left,right,self.lines[1]])))
        r=self.state('fx','2026-01-31')
        self.assertEqual(len(r['rows']),2)
        rates=[dict(key=x['key'],monetary=True,rate='0.9' if x['currency']=='HKD' else '7.3',reasons='') for x in r['rows']]
        self.approve(self.submit(self.payload('fx','2026-01-31',rates,'FXM')))
        self.assertEqual(self.call(1,'ledger',month='2026-01')['debit'],160)

    def test_original_currency_account_not_cny(self):
        self.setup_opening()
        self.approve(self.submit(self.fx()))
        from bank_match import _ledger
        acc,_=_ledger(self.db,self.f,'2026-01')
        self.assertEqual([(a['book'],a['currency'],a['opening'],a['closing']) for a in acc.values()],[('A','USD',1000,1000)])
    def test_partial_opening_release(self):
        import je_inventory as inv,accounts

        x=dict(id='anchor',status='approved',posted=1,payload=dict(day='2025-12-31',
               basis=dict(book='A',kind='opening',signature='s',holdings=[dict(asset='AAA',account='证券投资成本',
                   code='C',usd=10000,cny=71230,qty=10)])))
        v=dict(key='sale',book='A',day='2026-01-02',position=dict(kind='SELL',asset='AAA',event='S',wac=dict(
             before_usd_cents=10000,before_qty=10,sold_qty=3)),lines=[
             dict(role='cost',dr_cr='C',usd_cents=3000),dict(role='cash',dr_cr='D',usd_cents=3000)])
        out=dict(je=dict(key='sale'),lines=[
              dict(account='证券投资成本',native_code='C',dr_cr='C',amount_cents=21600,currency='CNY'),
              dict(account='银行存款',native_code='100',dr_cr='D',amount_cents=21600,currency='CNY')])
        index={'sale':v}
        inv.prepare(index,{},[x],out,accounts.BASE)
        self.assertEqual(out['lines'][0]['amount_cents'],21369)
        self.assertEqual(out['lines'][2]['amount_cents'],231)
        inv.before_post(out,[x],index)
        with self.assertRaises(core.Error):inv.before_post(out,[],index)
    def test_undo_remeasure_before_rebooking(self):
        self.setup_opening()
        fx=self.submit(self.fx())
        self.approve(fx)
        rev=self.call(0,'reverse',original=fx['id'],day='2026-01-31',memo='Correct FX',number='CORRECT')
        self.approve(rev)
        self.approve(self.submit(self.fx(rate='7.30',number='NEWFX')))
        self.assertEqual(self.state('fx','2026-02-28')['rows'][0]['cny'],7300)

    def test_preexisting_negative_cost_cannot_close(self):
        from je_inventory import closing_issues
        def row(key,dt,side):
            return dict(posted=1,payload=dict(day=dt,je=dict(key=key,family='investment'),
                 lines=[dict(dr_cr=side,amount_cents=70000)]))
        def source():
            return dict(book='B',position={'kind':'SELL','asset':'ABC'},lines=[dict(role='cost',usd_cents=10000)])
        idx={'x':source(),'y':source()}
        lines=[row('y','2027-01-04','D'),row('x','2026-12-31','C')]
        self.assertFalse(closing_issues(lines,idx,'2026-12-30'))
        for d in ('2026-12-31','2027-01-31'):
            issues=closing_issues(lines,idx,d)
            self.assertEqual(len(issues),1)
            self.assertIn('2026-12-31',issues[0])
