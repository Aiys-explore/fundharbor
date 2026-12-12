"""Fair value ledger cases, using independently prepared synthetic USD costs in memory."""
import sys, unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines'),str(ROOT/'tests')]
from io import BytesIO
from openpyxl import load_workbook
import test_opening08,core,financials

END='2026-01-31'
FEB='2026-02-28'
GAIN='证券公允价值变动损益'
FV='证券估值调整'

class SecurityMarks(unittest.TestCase):
    def setUp(self):
        self.o=test_opening08.Opening()
        self.o.setUp()
        self.addCleanup(self.o.doCleanups)
        self.db=self.o.db;self.f=self.o.f
        self.call=self.o.call
        self.store=self.o.doc['stores']
        self.store['meta']=[]
        self.store['coa']+=[dict(book_id='A',code='101',name='Account')]
        self.o.approve(self.call(0,'manual',day='2026-01-01',number='CASH',memo='Cash',
                        lines=[dict(side='D',account='银行存款',amount='5000'),
                               dict(side='C',account='期初权益',amount='5000')]))
        self.buy=self.trade('B01','BUY','2026-01-05',10,10000)
    def record(self,no,kind,day,qty,cost,asset='ALPHA',before=10,prev=10000):
        m=self.store['meta']
        def add(k,v):m.append(dict(id=len(m)+1,book_id='A',key='inv.'+k,value=v))
        if not any(x['key']=='inv.asset' and x['value']['key']==asset for x in m):
            add('asset',dict(key=asset,ccy='USD',name=asset,category='secondary'))
        add('event',dict(key=no,kind=kind,asset=asset,date=day,qty=qty,order=len(m)+1,ccy='USD'))
        side='D' if kind=='BUY' else 'C'
        legs=[dict(role=k,code=c,currency='USD',amount_cents=cost,usd_cents=cost,dr_cr=sign,account='Test')
              for k,c,sign in [('cost','101',side),('cash','100','C' if side=='D' else 'D')]]
        add('journal',dict(key=no,asset=asset,kind=kind,date=day,lines=legs,
            wac=dict(before_qty=before,sold_qty=qty,before_usd_cents=prev,usd_cents=cost) if side=='C' else None))
        self.o.store()
        return next(x['key'] for x in self.call(0,'je_overview')['vouchers'] if x['number']==no)
    def trial(self,keys,day):
        p=dict(revision=self.o.doc['_rev'],keys=keys,mapping={'100':'银行存款','101':'证券投资成本'},
               rates=[dict(day=day,rate='7',source='Test rate')])
        return dict(p,signature=self.call(0,'je_preview',**p)['signature'])
    def trade(self,no,kind,day,*args):
        key=self.record(no,kind,day,*args)
        row,=self.call(0,'je_submit',**self.trial([key],day))['items']
        self.o.approve(row)
        return row
    def state(self,day=END,user=0):
        return self.call(user,'mark_state',book='A',day=day)
    def request(self,price='120',day=END,no='MARK',method='usd',rate='7.2',reason=''):
        s=self.state(day)
        self.assertFalse(s['issues'])
        return dict(book='A',day=day,number=no,source='Synthetic broker report',signature=s['signature'],
                    rows=[dict(key=x['key'],method=method,value=price,rate=rate,reason=reason) for x in s['rows']])
    def submit(self,p):
        pre=self.call(0,'mark_preview',**p)
        return self.call(0,'mark_submit',previewSignature=pre['signature'],**p)
    def book(self,**kw):
        a=self.submit(self.request(**kw))
        self.o.approve(a)
        return a
    def reverse(self,a,no,dt):
        b=self.call(0,'reverse',original=a['id'],day=dt,number=no,memo='Test undo')
        self.o.approve(b)
    def balance(self,month='2026-02'):
        return {x['name']:x['closing'] for x in self.call(1,'ledger',month=month)['accounts']}
    def test_partial_liquidation_and_final(self):
        s=self.state()
        self.assertEqual(len(s['rows']),1)
        p=s['rows'][0]
        self.assertEqual((p['asset'],p['quantity'],p['usd'],p['cny'],p['adjustment']),('ALPHA','10',10000,70000,0))
        a=self.book()
        self.assertEqual(a['payload']['amount'],16400)
        self.assertEqual((self.balance()[FV],self.balance()[GAIN]),(16400,-16400))
        report=financials.financials(self.db,self.f,dict(month='2026-01'))
        self.assertEqual((report['balance']['book'],report['income']['result']),(516400,16400))
        self.assertFalse(any('Securities' in x for x in report['blockers']))
        import statement_files,pymupdf
        w=load_workbook(BytesIO(statement_files.render(report,'xlsx')),read_only=True)
        self.addCleanup(w.close)
        self.assertEqual(list(w['Securities'].values)[1][4:8],(100,700,164,864))
        with pymupdf.open(stream=statement_files.render(report,'pdf'),filetype='pdf') as pdf:
            self.assertTrue(any('ALPHA' in p.get_text() and '864' in p.get_text() for p in pdf))
        partial=self.trade('S1','SELL','2026-02-02',4,4000)
        self.assertEqual((self.balance()[FV],self.balance()[GAIN]),(9840,-9840))
        self.assertEqual(self.state(FEB)['rows'][0]['quantity'],'6')
        self.assertEqual(partial['payload']['je']['inventory']['releasedFV'],6560)
        with self.assertRaises(core.Error):self.reverse(a,'BACK',END)
        last=self.trade('S2','SELL','2026-02-04',6,6000,'ALPHA',6,6000)
        self.assertEqual(self.state(FEB)['rows'],[])
        self.assertEqual((self.balance()[FV],self.balance()[GAIN]),(0,0))
        self.reverse(last,'UNDO','2026-02-04')
        self.assertEqual(self.balance()[FV],9840)
    def test_loss_half_up_and_no_residual(self):
        self.book(price='699.99',method='cny',rate='')
        self.assertEqual(self.balance()[FV],-1)
        self.trade('S1','SELL','2026-02-02',5,5000)
        self.assertEqual(self.balance()[FV],0)
        self.trade('S2','SELL','2026-02-03',5,5000,'ALPHA',5,5000)
        self.assertEqual(self.balance()[FV],0)
    def test_two_sales_single_batch(self):
        self.book()
        keys=[self.record('S1','SELL','2026-02-03',4,4000),
              self.record('S2','SELL','2026-02-03',6,6000,'ALPHA',6,6000)]
        p=self.trial(list(reversed(keys)),'2026-02-03')
        items=self.call(0,'je_submit',**p)['items']
        self.assertEqual([v['payload']['je']['inventory']['releasedFV'] for v in items],[6560,9840])
        for v in items:self.o.approve(v)
        self.assertEqual(self.balance()[FV],0)
    def test_own_review_forbidden_and_signed_cost(self):
        p=self.request(method='cost',price='',rate='',reason='Synthetic exception')
        v=self.submit(p)
        self.assertTrue(v['noEntry'])
        q=dict(id=v['id'],signature=v['signature'],accept=True)
        for actor in (0,2,3,4):
            with self.assertRaises(core.Error):self.call(actor,'mark_decide',**q)
        self.call(1,'mark_decide',**q)
        with self.assertRaises(core.Error):self.call(1,'mark_decide',**q)
        self.assertEqual(self.state()['certificates'][0]['status'],'approved')
        self.assertNotIn(FV,self.balance())
        self.assertTrue(any('Securities' in s for s in financials.financials(self.db,self.f,dict(month='2026-02'))['blockers']))
    def test_workbook_and_required_fields(self):
        p=self.request()
        for change in [dict(value='-1'),dict(value='0'),dict(rate='0'),dict(method='cost'),dict(rate='1e-2'),
                       dict(cny=90),dict(key='UNKNOWN'),dict(method='cny')]:
            with self.subTest(change=change),self.assertRaises(core.Error):
                self.call(0,'mark_preview',**dict(p,rows=[dict(p['rows'][0],**change)]))
        pre=self.call(0,'mark_preview',**p)
        raw,name=self.call(0,'mark_excel',**p,previewSignature=pre['signature'])
        w=load_workbook(BytesIO(raw),read_only=True)
        self.addCleanup(w.close)
        self.assertIn('Valuation',w.sheetnames)
        self.assertIn(16400,list(w['Valuation'].values)[1])
        with self.assertRaises(core.Error):self.call(2,'mark_excel',**p)
        self.assertFalse(self.state(user=2).get('rows'))
        self.book()
        with self.assertRaises(core.Error):self.call(0,'mark_submit',**p,previewSignature=pre['signature'])
        with self.assertRaises(core.Error):self.call(0,'manual',number='FORGE',day=END,memo='wrong',
            lines=[dict(side='D',account=FV,amount='1'),dict(side='C',account=GAIN,amount='1')])
    def test_subsequent_remeasurement_and_reversal(self):
        a=self.book()
        b=self.book(price='95',day=FEB,no='FV2',rate='7')
        self.assertEqual((self.balance()[FV],b['payload']['amount']),(-3500,19900))
        with self.assertRaises(core.Error):self.reverse(a,'BAD',END)
        self.reverse(b,'REV2',FEB)
        self.assertEqual(self.balance()[FV],16400)
        self.reverse(a,'REV1',END)
        self.assertEqual(self.balance()[FV],0)
    def test_two_assets_no_offsetting(self):
        self.trade('B02','BUY','2026-01-07',10,10000,'BETA')
        p=self.request(price='720',method='cny',rate='')
        p['rows'][1]['value']='680'
        a=self.submit(p)
        self.assertEqual(a['payload']['amount'],4000)
        self.assertEqual(len(a['payload']['lines']),4)
        self.o.approve(a)
        self.assertEqual(self.balance()[FV],0)
        self.assertEqual(sorted(r['adjustment'] for r in self.state(FEB)['rows']),[-2000,2000])
