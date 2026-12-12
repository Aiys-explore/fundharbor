"""Differentiate posted USD reproduction from independently sourced spot rates."""
import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from fx_trace import Evidence,FIELDS

class Reproduction(unittest.TestCase):
    def setUp(self):
        self.f=dict(book_id=2,id=73,currency='CAD',amount='-12.34',amount_usd='-10.00',fx=1.3,amount_usd_override='-10.00')
        self.l=dict(code='001',currency='CAD',dr_cr='D',amount_cents=1234,usd_cents=1000,source_flow_id=73)
        self.v=dict(book_id=2,id=19,lines=[self.l],source_ids=[73],date='2026-10-31')
        self.j={'uid':'cash:19','executed':True,'pass':True}
        self.s=dict(vouchers=[self.v],flows=[self.f],meta=[])
        self.b=dict(id=2,source=[self.j],investment=[])
        self.k=('Example','A1','2026-10-31','001','CAD','D',1234,1000)
    def check(self,uid='cash:19'):
        ev=Evidence(self.s,[self.b])
        ev.add(self.k,2,uid,0,'Sample row 6')
        r=dict(zip(FIELDS,ev.rows[0],strict=True))
        self.assertEqual(ev.statistics['business'],{r['Business proof']:1})
        return r
    def test_usd_override_separate_from_rate(self):
        r=self.check()
        self.assertEqual([r['Business proof'],r['Saved check'],r['Daily check']],['replayed','override','gap'])
    def test_currency_conflict_takes_precedence(self):
        self.f.update(currency='EUR')
        self.assertEqual(self.check()['Business proof'],'conflict')
    def test_single_linked_line_does_not_verify_group(self):
        self.j.update(executed=False)
        self.assertEqual(self.check()['Business proof'],'flowOnly')
        self.f.update(amount_usd='-10.01')
        self.assertEqual(self.check()['Business proof'],'gap')
    def test_bad_or_repeated_source_list_is_not_evidence(self):
        for ids in ('73',73,[73,73],[]):
            self.v['source_ids']=ids
            self.assertEqual(self.check()['Business proof'],'conflict')
    def test_replay_failure_not_hidden_by_line(self):
        self.j['pass']=False
        self.assertEqual(self.check()['Business proof'],'difference')
    def test_book_and_uid_required(self):
        self.b.update(id=3)
        self.assertEqual(self.check()['Business proof'],'flowOnly')
        self.assertEqual(self.check(None)['Business proof'],'gap')
    def test_duplicate_proof_does_not_match(self):
        self.b['source'].append(self.j)
        self.assertEqual(self.check()['Business proof'],'conflict')
    def test_costs_are_not_spot(self):
        self.s['meta']=[dict(book_id=2,key='inv.journal',value=dict(self.v,kind='SELL',key='S',fx=1.3))]
        self.l['role']='cost'
        self.b['investment']=[dict(key='S',match=True,status='ok',kind='SELL')]
        r=self.check('investment:S')
        self.assertEqual((r['Business proof'],r['Saved check']),('replayed','historical'))
        self.b['investment'][0]['status']='missing'
        self.assertEqual(self.check('investment:S')['Business proof'],'gap')
    def test_invalid_amount_must_stay_missing(self):
        self.b['source'].clear()
        for amount in (True,None,'Infinity','1e20','NaN','not a number','12.341'):
            self.f.update(amount=amount)
            self.assertEqual(self.check()['Business proof'],'gap')
