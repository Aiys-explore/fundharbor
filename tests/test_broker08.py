"""Broker statements and SOI must have independent amounts on both sides."""
import sys,unittest,io
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(root/'app'),str(root/'app/engines')]
from openpyxl import Workbook,load_workbook
from core import Error
import shadow_excel
import broker_review as broker

HEAD=['Entity','Institution','Account ID','Raw Symbol','BBG / Yahoo','Asset Key','CCY','Qty','Price','Price CCY','MV USD','Original File','Original Locator','As of']
def raw(missing=False):
    return [['Alpha','Custodian','A','Ticker','REF','ABC','GBP',3,2,'GBP',None if missing else 7.5,'report','12','2026-10-31'],
            ['Alpha','Broker B','B','Ticker','REF','ABC','GBP',1,2,'GBP',2.5,'report','13','2026-10-31']]
def xlsx(rows):
    w=Workbook()
    w.active.append(HEAD)
    for r in rows:w.active.append(r)
    b=io.BytesIO();w.save(b)
    return [('check.xlsx',b.getvalue())]

class External(unittest.TestCase):
    def compare(self,rows=None,price=10,quantity=4,ccy='GBP'):
        ref=shadow_excel.read(xlsx(raw() if rows is None else rows),'2026-10-01','2026-10-31')
        obs=[]
        p=dict(book='A',asset='ABC',bbg='REF',name='Ticker',category='secondary',currency=ccy,qty=quantity,fvU=price)
        r=broker.compare({'items':[p]},ref,{'A':'Alpha'},lambda kind,book,key,status,location='',note='':obs.append((kind,status)))
        return r,dict(obs)
    def test_whole(self):
        r,q=self.compare()
        self.assertEqual(q,{'brokerKey':'match','brokerQty':'match','brokerUSD':'match'})
        self.assertEqual([r[0][i] for i in (6,7,8,9)],[4,1000,1000,0])
    def test_partial_not_zero(self):
        r,q=self.compare(raw(True))
        self.assertEqual(q['brokerQty'],'match')
        self.assertEqual(q['brokerUSD'],'gap')
        self.assertIsNone(r[0][8]);self.assertIsNone(r[0][9])
    def test_single_cent_and_unit(self):
        r,q=self.compare(price=9.99,quantity=4.01)
        self.assertEqual(q['brokerUSD'],'difference')
        self.assertEqual(q['brokerQty'],'difference')
        self.assertEqual(r[0][9],-1)
    def test_rounded_workbook_precision(self):
        r,q=self.compare(quantity=4.000000000000001)
        self.assertEqual(q['brokerQty'],'match')
        self.assertEqual(self.compare(quantity=4.000001)[1]['brokerQty'],'difference')
    def test_no_duplicate_raw_line(self):
        with self.assertRaises(Error):self.compare(raw()+raw()[:1])
    def test_missing_and_wrong_key(self):
        rows=raw()
        for a in rows:a[5]='XYZ'
        r,q=self.compare(rows)
        self.assertEqual(len(r),2)
        self.assertIsNone(r[0][9])
        self.assertNotIn('match',q.values())
    def test_period(self):
        rows=raw()
        rows[1][-1]='2026-09-30'
        with self.assertRaises(Error):self.compare(rows)
    def test_non_usd_price_no_false_conversion(self):
        self.assertEqual(self.compare(price=8)[1]['brokerUSD'],'difference')

    def summary(self,rows,summary):
        w=Workbook()
        w.active.append(HEAD)
        for r in rows:w.active.append(r)
        s=w.create_sheet('Reconciliation_Summary')
        s.append(['Metric','Value','Note'])
        for r in summary:s.append(r)
        b=io.BytesIO();w.save(b)
        ref=shadow_excel.read([('a.xlsx',b.getvalue())],'2026-10-01','2026-10-31')
        calls=[]
        p=dict(book='A',asset='ABC',name='Ticker',category='secondary',currency='GBP',qty=4,fvU=10)
        broker.compare({'items':[p]},ref,{'A':'Alpha'},lambda k,b,a,s,location='',note='':calls.append((k,a,s,note)))
        return {i[1]:i[2:] for i in calls if i[0]=='brokerSummary'}
    def test_legacy_summary_must_not_override_detail(self):
        r=self.summary(raw(),[['10月三方券商持仓原始明细行',1],['仅系统在持 / 10月对账单未列示',1],
                              ['10/31 券商对账单合并公允市值合计 (USD)',7.5]])
        self.assertEqual(len(r),3)
        self.assertTrue(all(v[0]=='difference' for v in r.values()))
        self.assertIn('250',r['amount'][1])
    def test_incomplete_broker_amount_is_only_a_subtotal(self):
        r=self.summary(raw(True),[['原始明细行',2],['合并公允市值合计 (USD)',2.5]])
        self.assertEqual((r['rows'][0],r['amount'][0]),('match','gap'))
    def test_complete_external_summary(self):
        r=self.summary(raw(),[['原始明细行',2],['合并公允市值合计 (USD)',10]])
        self.assertEqual((r['rows'][0],r['amount'][0]),('match','match'))
