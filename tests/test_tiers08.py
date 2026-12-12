"""Amounts in cents. Hand-built oracles deliberately do not use the production splitter."""
import sys,unittest,json
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from core import Error
import tiers
from performance import waterfall

def terms(metric='moic',steps=(('1.5','20'),('2','30'))):
    return dict(gp='g',hurdle=0,carry=1000,catchup=0,**tiers.parse(dict(tierMetric=metric,
        tiers=json.dumps([dict(at=x,rate=y) for x,y in steps]))))

def person(t,paid=10000):
    return dict(id='a',kind='LP',name='A',code='L',paid=paid,pref=0,catchLayer=0,returned=0,caught=0,
                paidInvestment=paid,returnedInvestment=0,returnedFees=0,terms=t,funding=[dict(day='2025-01-01',investment=paid,fee=0)],
                returnHistory=[],grossHistory=[],bandsUsed=[])

def portion(a,amount,day='2026-01-01'):
    gp=dict(id='g',name='GP',kind='GP',code='G',paid=0)
    rows=waterfall([a,gp],amount,day)
    x=rows[0]
    assert sum(r['due'] for r in rows)==amount
    return x

def pay(a,n,day='2026-01-01'):
    from contracts import record_return
    x=portion(a,n,day)
    record_return(a,x,day)
    a['returned']+=x['principal'];a['pref']+=x['preferred']
    a['catchLayer']+=x['layer'];a['caught']+=x['catchup']
    return x

class Tiers(unittest.TestCase):
    def test_marginal(self):
        a=person(terms())
        row=portion(a,25000)
        self.assertEqual(row['carry'],3000)
        self.assertEqual([x['base'] for x in row['bands']],[5000]*3)
        self.assertEqual([x['carry'] for x in row['bands']],[500,1000,1500])
    def test_slices(self):
        for n in (1,9999,10000,10001,14999,15000,15001,19999,20000,20001,24999):
            a=person(terms())
            one=pay(a,n)
            two=pay(a,25000-n)
            self.assertEqual(one['carry']+two['carry'],3000,n)
    def test_cent_does_not_drift(self):
        a=person(terms())
        pay(a,10000)
        self.assertEqual(sum(pay(a,1)['carry'] for _ in range(50)),5)
    def test_annual_hurdles_and_prior_payment(self):
        a=person(terms('irr',[('10','20'),('20','30')]))
        row=portion(a,13000)
        self.assertEqual([x['base'] for x in row['bands']],[1000]*3)
        self.assertEqual(row['carry'],600)
        pay(a,5000,'2025-01-01')
        row=portion(a,8000)
        self.assertEqual([x['base'] for x in row['bands']],[500,500,2000])
        self.assertEqual(row['carry'],750)
    def test_multiple_dates(self):
        a=person(terms('irr',[('10','30')]),20000)
        a['funding']=[dict(day=d,investment=10000,fee=0) for d in ['2024-01-02','2025-01-01']]
        row=portion(a,30100)
        self.assertEqual([x['base'] for x in row['bands']],[3100,7000])
    def test_catchup_consumes_hurdle_room(self):
        a=person(dict(terms(),hurdle=900,catchup=10000))
        row=portion(a,16000)
        self.assertEqual([row[k] for k in ('preferred','catchup','carry')],[900,100,700])
        self.assertEqual([x['base'] for x in row['bands']],[4000,1000])
    def test_bad_terms(self):
        for step in [[],[('1','1')],[('1.33335','9')],[('1.5','101')],[('2','1'),('1.5','10')],
                     [('1.5','10'),('1.50','50')],[('NaN','9')],[('1.4','-1')],[('1.33335','1.234')]]:
            with self.subTest(step=step),self.assertRaises(Error):terms(steps=step)
        for vals in [dict(tierMetric='bad',tiers='[]'),dict(tierMetric='moic'),dict(tiers='{}'),dict(tierMetric='irr',tiers='{bad')]:
            with self.assertRaises(Error):tiers.parse(vals)
    def test_prior_terms_unchanged(self):
        self.assertEqual(tiers.parse({}),{})
        row=portion(person(dict(gp='g',hurdle=0,carry=1000,catchup=0)),25000)
        self.assertEqual(row['carry'],1500)
        self.assertNotIn('bands',row)
    def test_legacy_cent_catchup_and_residual(self):
        for before,after,h,k in [(10002,1,0,0),(10003,3,0,0),(10801,1,800,5000)]:
            a=person(dict(gp='g',hurdle=h,carry=2000,catchup=k))
            with self.subTest(before=before):
                self.assertEqual(pay(a,before)['carry']+pay(a,after)['carry'],1)
    def test_half_cent_not_rounded_at_breakpoint(self):
        a=person(terms(steps=[('1.5','25')]),10001)
        row=portion(a,15003)
        self.assertEqual([b['exactBase'] for b in row['bands']],['5000.5','1.5'])
        self.assertEqual(row['carry'],500)
