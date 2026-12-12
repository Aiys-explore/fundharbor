"""A shadow comparison may never sign in, import a file as live data, or trust a partial copy."""
import hashlib,json,sqlite3,sys,unittest,zlib
from pathlib import Path
sys.path[:0]=[str(Path(__file__).resolve().parents[1]/'app')]
import history_copy as H

def enc(obj):return zlib.compress(json.dumps(obj).encode())
def sample(fmt=1, bad=None):
    db=sqlite3.connect(':memory:')
    db.executescript("""
    create table workspace(singleton primary key,format,header,snapshot_sha);
    create table ledger(store,ordinal,payload);
    create table store_rows(store,id,ordinal,book_id,key_col,payload);
    create table fx_rates(ordinal,payload);
    create table security_master(ordinal,payload);
    create table source_document(id,payload);
    """)
    stores=['books','coa','vouchers','meta','sources','flows']
    hdr={'_ver':9,'_rev':4,'stores':stores,'_control':{'users':['NEVER-IMPORT'],'audit':['IGNORE-LOG']}}
    db.execute('insert into workspace values(1,?,?,?)',(fmt,enc(hdr),'ignore'))
    rows={'books':[dict(id='A',name='Sample')],'meta':[dict(key='inv.event',id='e1',book_id=bad or 'A',value={})],
          'sources':[dict(id='s',name='fixture',content_b64='IGNORE-ORIGINAL')]}
    for k,r in rows.items():
        if fmt==1:db.execute('insert into ledger values(?,?,?)',(k,1,enc(r)))
        else:db.execute('insert into store_rows values(?,?,?,?,?,?)',(k,'1',1,'A',None,json.dumps(r[0])))
    if fmt==2:
        db.execute('insert into fx_rates values(1,?)',(enc([[0,dict(key='inv.fx',id='fx',book_id='A',value={})]]),))
        db.execute('insert into security_master values(2,?)',(enc(dict(key='inv.asset',id='a',book_id='A',value={})),))
    db.execute('insert into source_document values(?,?)',('s',b'SHOULD-NEVER-READ'))
    db.commit()
    out=db.serialize()
    db.close()
    return out

class Replay(unittest.TestCase):
    def setUp(self):
        self.d=H.decode(sample())['data']
        self.s=self.d['stores']
        self.s['meta']=[dict(book_id='A',key='historical_opening_tb',value=dict(date='2025-12-31',status='verified',
            rows=[dict(code='100',cents=1000),dict(code='300',cents=-1000)]))]
        self.s['coa']=[dict(book_id='A',code=str(i),name='N'+str(i)) for i in (100,300)]
        self.s['vouchers']=[dict(id=n,no='JV'+str(n),book_id='A',entity='Sample',date=f'2026-0{n}-01',
            lines=[dict(code='100',currency='USD',amount_cents=n*10,usd_cents=n*10,dr_cr='D'),
                   dict(code='300',currency='USD',amount_cents=n*10,usd_cents=n*10,dr_cr='C')]) for n in (1,2,3)]
    def calc(self):return H.replay(self.d,'2026-02-01','2026-02-28')['books'][0]
    def test_period_roll_forward(self):
        row=self.calc()
        self.assertEqual([v['no'] for v in row['vouchers']],['JV2'])
        self.assertEqual([(r['opening'],r['debit'],r['credit'],r['closing']) for r in row['tb']],
                         [(1010,20,0,1030),(-1010,0,20,-1030)])
    def test_partial_opening(self):
        self.s['meta']=[]
        row=self.calc()
        self.assertTrue(row['issues'])
        self.assertIsNone(row['tb'])
    def test_unequal_prior_entry(self):
        self.s['vouchers'][0]['lines'][0]['usd_cents']+=1
        row=self.calc()
        self.assertTrue(row['issues'])
        self.assertIsNone(row['tb'])
    def test_dates(self):
        for x in ['2026-01-00','2026-02-31','2026-03-01']:
            with self.assertRaises(ValueError):H.replay(self.d,x,'2026-02-28')

class Copy(unittest.TestCase):
    def test_format1(self):
        content=sample()
        d=H.decode(content)
        self.assertEqual(d['sha256'],hashlib.sha256(content).hexdigest())
        self.assertEqual(d['data']['_rev'],4)
        self.assertEqual(d['data']['stores']['books'][0]['id'],'A')
        for x in ('NEVER-','IGNORE-','SHOULD-','_control','content_b64','audit_event'):
            self.assertNotIn(x,json.dumps(d))
    def test_format2(self):
        d=H.decode(sample(2))
        self.assertEqual([i['key'] for i in d['data']['stores']['meta']],['inv.fx','inv.event','inv.asset'])
    def test_refuse(self):
        for b in [sample(3),sample(1,'B'),b'broken',sample()[:-500],b'',sample()+b'bad']:
            with self.subTest(n=len(b)),self.assertRaises(ValueError):H.decode(b)
    def test_deny_custom_schema(self):
        db=sqlite3.connect(':memory:')
        db.executescript('create table src(x); create view workspace as select x as header,1 as format,1 as singleton from src;')
        with self.assertRaises(ValueError):H.decode(db.serialize())
        db.close()
    def test_no_silent_overflow(self):
        with self.assertRaises(ValueError):H.unpack(zlib.compress(b' '*2000+b'{}'),limit=400)
        with self.assertRaises(ValueError):H.unpack('{"a":NaN}')
        with self.assertRaises(ValueError):H.unpack('{"a":1,"a":2}')
