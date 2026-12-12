"""Financial assertions in cents. Expectations use external balances and ownership."""
import copy
import unittest
import core
import group_model as group


def entity(code, parent='', rate='100', mode='FULL'):
    return dict(code=code, name='Test '+code, mode=mode if parent else 'ROOT', parent=parent,
                percent=rate, acquired='2024-06-30' if parent else '', start='2026-01-01',
                day='2026-12-31', currency='CNY', ref='Scope & TB '+code+' rev 3')


def trial(entities, *rows):
    data = dict(number='PACK-26', start='2026-01-01', day='2026-12-31',
                policy='Synthetic acquisition and tax memo 47', entities=entities, lines=[], lots=[])
    for i, (who, kind, value, *pair) in enumerate(rows, 1):
        peer, ref = pair or ('', '')
        data['lines'].append(dict(entity=who, account=str(i), kind=kind,
                                  amount=value, peer=peer, ref=ref))
    return data


def base():
    return trial([entity('A'), entity('B','A','80')],
                 ('A','CASH',21000),('A','COST',9000,'B','B1'),('A','CAPITAL',-30000),
                 ('B','CASH',17000),('B','CAPITAL',-10000),('B','RETAINED',-5000),('B','REVENUE',-2000))


class Consolidation(unittest.TestCase):
    def test_parent_investment_and_profit(self):
        s = group.calculate(base())['summary']
        self.assertEqual((s['assets'], s['goodwill'], s['liabilities']), (39000, 1000, 0))
        self.assertEqual((s['equity'], s['ownerEquity'], s['nciEquity']), (39000, 35600, 3400))
        self.assertEqual((s['profit'], s['ownerProfit'], s['nciProfit']), (2000,1600,400))
        self.assertEqual((s['ownerOpening'], s['nciOpening']), (34000,3000))

    def test_nested_dividends_recurring_fees_debt_and_excluded_holding(self):
        # C makes 2,000 after internal fee, pays B 750 and outside holders 250.
        # B makes 500 from fees and passes 800 of a 1,000 dividend to A.
        # NCI P&L = 500 at C + (1,500+500)*20% at B.
        data = trial([entity('A'),entity('B','A','80'),entity('C','B','75'),entity('X','A','90','FV')],
                     ('A','CASH',18800),('A','COST',8000,'B','B1'),('A','CAPITAL',-30000),
                     ('A','DIV_INCOME',-800,'B','DIV2'),('A','LOAN_OUT',1000,'C','D1'),
                     ('A','FV_ASSET',3000,'X','MARK1'),
                     ('B','CASH',500),('B','COST',9000,'C','C1'),('B','CAPITAL',-10000),
                     ('B','FEE_REV',-500,'C','F1'),('B','DUE_FROM',500,'C','R1'),
                     ('B','DIV_INCOME',-750,'C','DIV1'),('B','DIV_PAID',1000,'A','DIV2'),
                     ('B','ASSET',250),
                     ('C','CASH',14500),('C','CAPITAL',-12000),('C','REVENUE',-2500),
                     ('C','LOAN_IN',-1000,'A','D1'),('C','FEE_EXP',500,'B','F1'),
                     ('C','DUE_TO',-500,'B','R1'),('C','DIV_PAID',1000,'B','DIV1'))
        s=group.calculate(data)['summary']
        self.assertEqual((s['ownerProfit'],s['nciProfit'],s['profit']),(1600,900,2500))
        self.assertEqual((s['nciEquity'],s['ownerEquity'],s['equity']),(5450,31600,37050))
        self.assertEqual((s['assets'],s['liabilities'],s['nciDividends'],s['excluded']),(37050,0,450,1))
        with self.assertRaises(core.Error):
            data['lines'][8]['ref']='OTHER'
            group.calculate(data)

    def test_upstream_profit_deferral_and_partial_release(self):
        a,b = entity('A'),entity('B','A','80')
        data=trial([a,b],
                   ('A','CASH',20700),('A','COST',9000,'B','B1'),('A','CAPITAL',-30000),
                   ('A','BUY_SOLD',600,'B','S'),('A','BUY_HELD',600,'B','S'),('A','REVENUE',-900),
                   ('B','CASH',17400),('B','CAPITAL',-10000),('B','RETAINED',-5000),
                   ('B','REVENUE',-2000),('B','SALE',-1200,'A','S'),('B','SALE_COST',800,'A','S'))
        s=group.calculate(data)['summary']
        self.assertEqual((s['profit'],s['nciProfit'],s['unrealized'],s['assets']),(2500,440,200,39500))
        data=trial([a,b],
                   ('A','CASH',21150),('A','COST',9000,'B','B1'),('A','CAPITAL',-30000),
                   ('A','RETAINED',-300),('A','PRIOR_SOLD',300,'B','S'),
                   ('A','PRIOR_HELD',300,'B','S'),('A','REVENUE',-450),
                   ('B','CASH',17400),('B','CAPITAL',-10000),('B','RETAINED',-7400))
        data['lots']=[dict(seller='B',buyer='A',ref='S',price=600,cost=400)]
        s=group.calculate(data)['summary']
        self.assertEqual((s['ownerOpening'],s['nciOpening']),(36060,3440))
        self.assertEqual((s['profit'],s['nciProfit'],s['released'],s['assets']),(250,20,100,39750))
        self.assertEqual(s['unrealized'],100)
        data['lots'][0]['price']=601
        with self.assertRaises(core.Error):
            group.calculate(data)

    def test_public_example_and_excel_safeguards(self):
        import group_excel
        import io
        from openpyxl import load_workbook
        raw=group_excel.template()
        data=group_excel.read(raw)
        s=group.calculate(data)['summary']
        self.assertEqual([s[k] for k in ['assets','goodwill','nciProfit','ownerProfit','profit']],
                         [3742000000,50000000,98000000,194000000,292000000])
        self.assertEqual([s[k] for k in ['unrealized','released','nciDividends','nciEquity']],
                         [33000000,2000000,45000000,553000000])
        wb=load_workbook(io.BytesIO(raw))
        for input_value in ['=1+1',121.201,True]:
            wb['Trial']['D2']=input_value
            buf=io.BytesIO()
            wb.save(buf)
            with self.assertRaises(core.Error):
                group_excel.read(buf.getvalue())
        wb.close()

class GroupApproval(unittest.TestCase):
    def setUp(self):
        self.db=db=core.connect(':memory:')
        self.addCleanup(db.close)
        core.init(db)
        db.execute("insert into funds values('F','Quay Fund')")
        for who,role in [('m','prepare'),('n','prepare'),('r','review'),('s','review'),('o','read'),('i','ir')]:
            db.execute('insert into users(id,name,admin) values(?,?,0)',(who,'Test '+who))
            db.execute("insert into grants values(?,'F',?)",(who,role))

    def call(self,who,path,**data):
        import business
        u=dict(id=who,admin=0)
        return business.dispatch(self.db,u,'group_'+path,dict(fund='F',asUser=who,**data))

    def test_signed_workbook_and_revision(self):
        from openpyxl import load_workbook
        from io import BytesIO
        import base64
        raw,name=self.call('m','template')
        args=dict(file=base64.b64encode(raw).decode())
        prev=self.call('m','preview',**args)
        first=self.call('m','submit',signature=prev['signature'],**args)
        self.assertEqual(first['status'],'pending')
        key=dict(id=first['id'],stamp=first['stamp'])
        self.assertFalse(self.call('o','overview')['batches'])
        with self.assertRaises(core.Error):
            self.call('o','detail',id=first['id'])
        with self.assertRaises(core.Error):
            self.call('m','review',**key,accept=True)
        approved=self.call('r','review',**key,accept=True,note='OK')
        self.assertEqual(approved['status'],'approved')
        self.assertEqual(self.call('o','detail',id=first['id'])['report']['summary']['profit'],292000000)
        with self.assertRaises(core.Error):
            self.call('m','excel',**key)
        raw,name=self.call('m','excel',id=first['id'],stamp=approved['stamp'])
        wb=load_workbook(BytesIO(raw))
        self.assertIn('Eliminations',wb.sheetnames)
        self.assertIn('Control',wb.sheetnames)
        self.assertTrue(all(c.data_type!='f' for s in wb for row in s for c in row))
        wb.close()
        self.assertEqual(self.call('m','overview')['batches'][0]['id'],first['id'])

    def test_signed_opening_keeps_cent_and_rejects_drift(self):
        t=trial([entity('P'),entity('S','P','50')],
                ('P','CASH',9000),('P','COST',1000,'S','INV'),('P','CAPITAL',-10000),
                ('S','CASH',2002),('S','CAPITAL',-2000),('S','RETAINED',-1),('S','REVENUE',-1))
        def sign(data):
            preview=self.call('m','preview',data=data)
            b=self.call('m','submit',data=data,signature=preview['signature'])
            return self.call('r','review',id=b['id'],stamp=b['stamp'],accept=True)
        y1=sign(t)
        self.assertEqual(y1['report']['summary']['nciEquity'],1002)
        t['number']='PACK-27'
        t['start'],t['day']='2027-01-01','2027-12-31'
        for e in t['entities']:
            e.update(start=t['start'],day=t['day'])
        t['lines'].pop()
        t['lines'][-1]['amount']=-2
        w=copy.deepcopy(t)
        w['lines'][3]['amount']+=1
        w['lines'][-1]['amount']-=1
        with self.assertRaises(core.Error):
            self.call('m','preview',data=w)

        y2=sign(t)
        self.assertEqual(y2['report']['summary']['nciOpening'],1002)
        self.assertEqual(y2['prior']['id'],y1['id'])
        self.assertEqual(y2['prior']['stamp'],y1['stamp'])
        self.assertEqual(y2['report']['summary']['ownerOpening'],10000)
        w=copy.deepcopy(y1['data'])
        w['number']='BACKDATED'
        with self.assertRaises(core.Error):
            self.call('m','preview',data=w)

    def test_reinstatement_never_restores_first_review(self):
        self.db.execute("insert into approval_policy values('F',1,1,'2026-01-01','m')")
        for n in range(2):
            t=base()
            t['number']+=str(n)
            pv=self.call('m','preview',data=t)
            b=self.call('m','submit',data=t,signature=pv['signature'])
            first=self.call('r','endorse',id=b['id'],stamp=b['stamp'])
            if n:
                self.db.execute("delete from grants where user='r'")
                self.db.execute("insert into grants values('r','F','review')")
            else:
                self.db.execute("update users set active=0 where id='r'")
                self.db.execute("update users set active=1 where id='r'")
            with self.assertRaises(core.Error) as exc:
                self.call('s','review',id=b['id'],stamp=first['stamp'],accept=True)
            self.assertEqual(exc.exception.status,409)
            current=self.call('s','detail',id=b['id'])
            self.assertTrue(current['lapsed'])
            self.call('s','review',id=b['id'],stamp=current['stamp'],accept=False,note='Re-submit')
