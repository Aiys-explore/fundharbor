"""Independent saved-vs-daily FX evidence, never back-filled into the source."""
import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import fx_trace as fx

class Trace(unittest.TestCase):
    def setUp(self):
        self.line=dict(code='001',currency='EUR',dr_cr='D',amount_cents=701,usd_cents=351,source_flow_id=4)
        self.key=('Sample','JV','2026-10-02','001','EUR','D',701,351)
        self.flow=dict(book_id=1,id=4,currency='EUR',fx=2,source_row=8,source_sheet='Daily',date='2026-10-02')
        self.v=dict(book_id=1,id=1,lines=[self.line],source_ids=[4],date='2026-10-02')
        self.s=dict(vouchers=[self.v],flows=[self.flow],meta=[])
    def daily(self,rate,book=1,dt='2026-10-02',ccy='EUR',row=11):
        self.s['meta'].append(dict(key='inv.fx',book_id=book,value=dict(ccy=ccy,date=dt,rate=rate,
             source_id=1,sheet_name='Daily',source_row=row)))
    def check(self,uid='cash:1'):
        t=fx.Evidence(self.s)
        t.add(self.key,1,uid,0,'A / FX / 3')
        return dict(zip(fx.FIELDS,t.rows[0]))
    def test_saved_rate_half_cent_and_missing_daily(self):
        r=self.check()
        self.assertEqual((r['Saved USD cents'],r['Saved check'],r['Daily check']),(351,'match','gap'))
    def test_never_borrow_another_book_day_or_currency(self):
        self.daily('2',2);self.daily('2',dt='2026-10-01');self.daily('2',ccy='GBP')
        self.assertEqual('gap',self.check()['Daily check'])
    def test_conflicting_table_and_duplicate_equal(self):
        self.daily('2');self.daily(2.0,row=12)
        self.assertEqual('match',self.check()['Daily check'])
        self.daily('1.999',row=13)
        r=self.check()
        self.assertIsNone(r['Daily USD cents'])
        self.assertEqual('conflict',r['Daily check'])
    def test_explicit_usd_amount_is_not_a_rate(self):
        self.flow['amount_usd_override']=3.51
        self.daily('1')
        r=self.check()
        self.assertEqual((r['Saved check'],r['Daily check'],r['Daily less JE cents']),('override','difference',350))
    def test_bad_or_unlinked_rate_cannot_match(self):
        for v in ('NaN',0,'1e100000','Infinity',-2,True):
            self.flow['fx']=v
            self.assertEqual(self.check()['Saved check'],'gap')
        self.flow.update(fx=2,book_id=2)
        self.assertEqual(self.check()['Saved check'],'gap')
    def test_source_identity_conflict(self):
        self.s['flows'].append(dict(self.flow))
        self.assertEqual(self.check()['Saved check'],'conflict')
    def test_replayed_line_must_match_source(self):
        self.line['code']='002'
        self.assertEqual(self.check()['Saved check'],'conflict')
    def test_sale_cost_not_repriced_as_cash(self):
        self.line.update(role='cost')
        self.s['meta'].append(dict(book_id=1,key='inv.journal',value=dict(key='X',fx=2,kind='SELL',
          date=self.v['date'],lines=[self.line])))
        self.daily('2')
        self.assertEqual(self.check('investment:X')['Saved check'],'historical')
        self.line.update(role='realized')
        self.assertEqual(self.check('investment:X')['Saved check'],'derived')
        self.line.update(role='fee')
        self.assertEqual(self.check('investment:X')['Saved check'],'match')
    def test_different_saved_and_daily_are_separate(self):
        self.daily('1.95')
        r=self.check()
        self.assertEqual((r['Daily USD cents'],r['Daily less JE cents'],r['Saved check']),(359,8,'match'))
    def test_unmatched_export_row_cannot_be_relabelled(self):
        self.daily('2')
        t=fx.Evidence(self.s)
        t.add(self.key,1,None,None,'A / FX / 4')
        r=dict(zip(fx.FIELDS,t.rows[0]))
        self.assertEqual(('unpaired','match'),(r['Saved check'],r['Daily check']))
