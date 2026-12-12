import json,unittest,sys
from pathlib import Path
from io import BytesIO
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines')]
import test_history08 as samples
import shadow
from openpyxl import Workbook,load_workbook

def output(work):
    b=BytesIO()
    work.save(b)
    return b.getvalue()

def sample_refs(debit=0.20,code='100',duplicate=False):
    j=Workbook()
    x=j.active;x.title='Alpha JE'
    x.append(['Journal No.','Period','Value Date','Code','Account','Currency','FX Rate','Debit SUM','Credit SUM',
              'Converted Debit SUM','Converted Credit SUM'])
    x.append(['JV2','2','2026-02-01',code,'N100','USD',1,debit,None,debit,None])
    x.append(['JV2','2','2026-02-01','300','N300','USD',1,None,0.20,None,0.20])
    if duplicate:x.append(['JV2','2','2026-02-01','300','N300','USD',1,None,0.20,None,0.20])
    t=Workbook()
    u=t.active;u.title='Alpha TB'
    u.append(['Entity','Sample','From','2026-02-01','Through','2026-02-28'])
    u.append(['科目','名称','期初USD','借USD','贷USD','期末USD'])
    u.append(['100','N100',10.10,0.20,0,10.30])
    u.append(['300','N300',-10.10,0,0.20,-10.30])
    return [('TB.xlsx',output(t)),('JE.xlsx',output(j))]

class Shadow(unittest.TestCase):
    def setUp(self):
        sample=samples.Replay()
        sample.setUp()
        self.d=sample.d
    def run_shadow(self,refs=None):
        return shadow.calculate({'data':self.d,'sha256':'0'*64,'format':1},'2026-02-01','2026-02-28',refs=refs or [])
    def test_both_sources(self):
        r=self.run_shadow(sample_refs())
        self.assertEqual(r['stats']['je'],{'match':2})
        self.assertEqual(r['stats']['tb'],{'match':2})
        self.assertEqual(r['stats']['native'],{'match':2})
        self.assertEqual(r['stats']['voucher'],{'match':1})
        self.assertEqual(r['books'][0]['debit'],20)
        self.assertEqual(r['books'][0]['credit'],20)
        self.assertEqual(r['stats']['cashSource'],{'gap':1})
        self.assertFalse(r['clear'])
        wb=load_workbook(BytesIO(shadow.workbook(r)))
        self.assertTrue({'Reconciliation','Journal','Trial balance','Exceptions'}<=set(wb.sheetnames))
        self.assertTrue(all(c.data_type!='f' for sh in wb for row in sh for c in row))
    def test_wrong_and_extra_lines(self):
        for wrong in [dict(debit=.21),dict(code='101'),dict(duplicate=True)]:
            with self.subTest(wrong=wrong):
                r=self.run_shadow(sample_refs(**wrong))
                self.assertGreater(r['stats']['je'].get('difference',0),0)
                self.assertFalse(r['clear'])
    def test_no_claim_with_missing_reference(self):
        r=self.run_shadow()
        self.assertEqual(r['stats']['je'],{'gap':2})
        self.assertFalse(r['clear'])
    def test_formula_text(self):
        self.d['stores']['vouchers'][1]['no']='=1+2'
        r=self.run_shadow()
        wb=load_workbook(BytesIO(shadow.workbook(r)))
        self.assertIn('=1+2',[c.value for row in wb['Journal'] for c in row if c.data_type=='s'])
    def test_missing_opening(self):
        self.d['stores']['meta']=[]
        r=self.run_shadow(sample_refs())
        self.assertFalse(r['clear'])
        self.assertTrue(r['stats']['tb'].get('difference') or r['stats']['tb'].get('gap'))
    def test_unsafe_and_duplicate_files(self):
        from core import Error
        for extra in [('a.xlsx',b'fake'),('..\\a.xlsx',b'foo'),sample_refs()[0]]:
            with self.assertRaises((ValueError,Error)):self.run_shadow([*sample_refs(),extra])
