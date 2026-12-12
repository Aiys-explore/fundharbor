"""Synthetic JE control accounts, optional explicit mapping and incomplete positions."""
import sys,unittest
from io import BytesIO
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import soi_tie as m,core
from openpyxl import load_workbook
from shadow_excel import read

class SOITie(unittest.TestCase):
    def setUp(self):
        self.rows=[['Fund','001','Cost',800,500,300,1000],['Fund','002','Adjustment',0,200,0,200],
                   ['Fund','003','Trading P/L',0,0,300,-300],['Fund','004','Cash',0,100,900,-800]]
        self.pos=[dict(entity='Fund',cost_usd=1000,fair_value_usd=1200,realized_usd=300,unrealized_usd=200)]
        self.start='2026-10-01';self.end='2026-10-31'
        self.control='a'*64
        self.src=dict(stores=dict(books=[dict(id=2,name='Fund')],meta=[dict(book_id=2,key='inv.journal',
            value=dict(date=self.start,lines=[dict(code='001',role='cost',usd_cents=500,dr_cr='D'),
              dict(code='001',role='cost',usd_cents=300,dr_cr='C'),dict(code='003',role='realized',usd_cents=300,dr_cr='C')]))]))
        self.map=['COST','FV_ADJ','REALIZED','IGNORE']
    def run_check(self,file=None,since=None):
        ref={} if file is None else read([('report.xlsx',file)],self.start,self.end)
        checks=[]
        rows,status=m.analyze(self.src,self.rows,self.pos,ref,self.control,self.start,self.end,
                              since or self.start,lambda *x:checks.append(x))
        return rows,status,checks
    def file(self,edit=None):
        rows,_,_=self.run_check()
        wb=load_workbook(BytesIO(m.template(rows)))
        self.addCleanup(wb.close)
        sh=wb['SOI accounts']
        for i,c in enumerate(self.map,2):
            sh['G'+str(i)]=c
            if c:sh['H'+str(i)]='Policy A / 3'
        if edit:edit(sh)
        stream=BytesIO();wb.save(stream)
        return stream.getvalue()
    def test_direct_movement_not_approval(self):
        rows,s,checks=self.run_check()
        self.assertEqual((len(rows),s[0]['scope'],s[0]['observedDelta']),(4,'unmapped',0))
        self.assertEqual((s[0]['costStatus'],s[0]['fairStatus'],s[0]['realizedStatus']),('gap','gap','gap'))
        self.assertTrue(all(not r[6] and not r[7] for r in rows))
    def test_entire_population_and_signed_income(self):
        _,s,c=self.run_check(self.file())
        self.assertEqual(s[0]['scope'],'mapped')
        for check in ('soiMap','soiCost','soiFair','soiRealized'):
            self.assertTrue(any(x[0]==check and x[3]=='match' for x in c))
        self.assertEqual([s[0][k] for k in ('costTB','fairTB','realizedTB')],[1000,1200,300])
    def test_a_cent_each_way_cannot_cancel(self):
        self.pos[0].update(cost_usd=1001,fair_value_usd=1199)
        _,s,_=self.run_check(self.file())
        self.assertEqual((s[0]['costDelta'],s[0]['fairDelta']),(-1,1))
        self.assertEqual(s[0]['costStatus'],'difference')
    def test_missing_and_real_zero(self):
        self.pos[0]['cost_usd']=None
        _,s,_=self.run_check(self.file())
        self.assertEqual(s[0]['costStatus'],'gap')
        self.pos[0]['cost_usd']=0
        self.assertEqual(self.run_check(self.file())[1][0]['costStatus'],'difference')
    def test_no_pnl_comparison_between_different_periods(self):
        _,s,_=self.run_check(self.file(),since='2026-07-01')
        self.assertEqual(s[0]['realizedStatus'],'gap')
        self.assertEqual(s[0]['costStatus'],'match')
    def test_classification_must_be_explicit(self):
        self.map[3]=None
        self.assertEqual(self.run_check(self.file())[1][0]['scope'],'incomplete')
        self.map=['IGNORE']*4
        self.assertNotEqual(self.run_check(self.file())[1][0]['costStatus'],'match')
    def test_input_binding_and_reference_required(self):
        for col,new in [('A2','x'),('B2','Another'),('C2','1'),('D2','Other'),('E2','2026-01-01'),
                        ('F2','2026-12-31'),('H2',None),('G2','Wrong'),('H2','=1+2')]:
            def edit(s):s[col]=new
            with self.subTest(col=col),self.assertRaises((core.Error,ValueError)):self.run_check(self.file(edit))
    def test_omitted_and_duplicated_rows(self):
        for edit in [lambda s:s.delete_rows(2),lambda s:s.append([c.value for c in s[2]])]:
            with self.assertRaises(core.Error):self.run_check(self.file(edit))
    def test_confirmed_code_conflicts_with_source(self):
        self.map=['IGNORE','COST','REALIZED','IGNORE']
        _,s,c=self.run_check(self.file())
        self.assertEqual(s[0]['scope'],'conflict')
        self.assertEqual(s[0]['costStatus'],'gap')
    def test_missing_book_cannot_appear_as_zero(self):
        self.pos.append(dict(entity='New',cost_usd=0,fair_value_usd=0,realized_usd=0))
        _,s,_=self.run_check(self.file())
        n=next(x for x in s if x['entity']=='New')
        self.assertEqual((n['scope'],n['costTB'],n['costStatus']),('noTB',None,'gap'))
    def test_no_holdings_proven_missing(self):
        self.pos=[]
        s=self.run_check(self.file())[1][0]
        self.assertEqual((s['costSOI'],s['costStatus']),(None,'gap'))
    def test_balances_outside_mapped_period(self):
        self.src['stores']['meta'][0]['value']['date']='2026-09-03'
        _,s,_=self.run_check()
        self.assertIsNone(s[0]['observedDelta'])
        self.assertEqual(s[0]['linkedDelta'],0)
        self.assertIsNone(s[0]['movementDelta'])
        self.assertEqual(s[0]['scope'],'unmapped')
