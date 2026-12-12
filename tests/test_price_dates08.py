"""A dated reference needs a direct price-row link. No last-row shortcuts."""
from pathlib import Path
import sys,unittest
from datetime import date
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from openpyxl import Workbook
import shadow_excel as E

class Dates(unittest.TestCase):
    def setUp(self):
        self.w=Workbook()
        self.d=self.w.active
        self.d['A1']='Hotel'
        self.d['A2']='In USD'
        self.d['B2']='Alpha'
        self.d['A4']='NAV as at'
        self.d['B4']=date(2026,9,30)
        self.d['M4']=7.3
        self.d['A5']='NAV as at'
        self.d['B5']=date(2026,10,31)
        self.d['M5']=9
        self.d['M6']='=ROUND($M$4,2)'
    def extract(self):
        return E.linked_date(self.d,self.d,6,'M','Hotel','Alpha','USD','7.30')
    def test_uses_priced_row_not_latest(self):
        self.assertEqual(self.extract(),('2026-09-30',4))
    def test_no_trusting_changed_name_or_amount(self):
        for cell,val in [('A1','Other'),('B2','Beta'),('A2','In GBP'),('M4',7.32),('A4','Trade')]:
            old=self.d[cell].value
            self.d[cell]=val
            self.assertEqual(self.extract(),(None,None))
            self.d[cell]=old
    def test_not_a_plain_reference(self):
        for fx in ('=ROUND(M4+1,2)','=ROUND(M6,2)','=ROUND(L4,2)','=ROUND(M4,3)','=M5','=ROUND(M99999999,2)'):
            self.d['M6']=fx
            self.assertEqual(self.extract(),(None,None))
    def test_date_outcomes(self):
        for fields,want in [
           ({'status':'Blocked'},'blocked'),({'status':'Closed','fair_value_usd':'0','cost_usd':'0'},'closed'),
           ({'fair_value_usd':None},'missing'),({'fair_value_usd':'0'},'undated'),
           ({'valuation_date':'2026-10-31'},'cutoff'),({'valuation_date':'2026-10-11'},'inPeriod'),
           ({'valuation_date':'2026-09-30'},'older'),({'valuation_date':'2026-11-01'},'future'),
           ({'exit_date':'2026-11-02'},'future'),({'status':'Closed'},'conflict')]:
            item={'fair_value_usd':'10','cost_usd':'9',**fields}
            self.assertEqual(E.age_class(item,'2026-10-01','2026-10-31'),want)

class Gate(unittest.TestCase):
    def test_older_value_is_not_verified_at_cutoff(self):
        import shadow, shadow_fixture08 as samples
        snap=shadow.decode(samples.snapshot(2,supported=True))
        row={'layout':'positions','entity':'Parallel Alpha','investment':'Sample',
             'currency':'HKD','cost_usd':'120','fair_value_usd':'160',
             'source':{'file':'1','sheet':'Holdings','row':5}}
        for dt,label in [('2026-02-28','match'),('2026-01-31','gap'),('2026-02-20','gap'),
                         ('2026-03-01','difference'),(None,'gap')]:
            r=shadow.calculate(snap,'2026-02-01','2026-02-28',
                    reference=dict(soi=[dict(row,valuation_date=dt)]))
            self.assertEqual(r['valuationReady'],label=='match')
            self.assertEqual(r['stats']['valuationDate'],{label:1})
            if label!='match':
                self.assertFalse(r['clear'])
                self.assertIn('valuationDate',{x['kind'] for x in r['checks'] if x['status']!='match'})
