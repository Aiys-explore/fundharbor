"""J07: source references must identify the original sheet, row and content, within one book."""
from pathlib import Path
import sys,unittest
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app'/'engines')]
from je_workspace import vouchers

class JointEvidence(unittest.TestCase):
    def setUp(self):
        self.s=dict(books=[dict(id=b,name=b) for b in ('A','B')],flows=[],meta=[],vouchers=[])
    def one(self):
        return next(iter(vouchers({'stores':self.s}).values()))
    def test_investment_origin_bound_to_version(self):
        event=dict(key='buy-1',kind='BUY',date='2026-04-01',sheet_name='Executed trades',
                   source_row=35,source_id='f'*64,qty='10',price='2',ccy='USD')
        entry=dict(key=event['key'],date=event['date'],kind='BUY',lines=[],no='IV001')
        self.s['meta']=[dict(id=4,key='inv.event',book_id='A',value=event),
                        dict(id=6,key='inv.event',book_id='B',value=dict(event,source_row=27)),
                        dict(id=9,key='inv.journal',book_id='A',value=entry)]
        row=self.one()
        self.assertEqual([(x['source_sheet'],x['source_row'],x['source_id']) for x in row['sourceRows']],
                          [('Executed trades',35,'f'*64)])
        event['source_row']=36
        self.assertNotEqual(self.one()['evidence'],row['evidence'])
        event['source_row']=35
        event['qty']='11'
        self.assertNotEqual(self.one()['evidence'],row['evidence'])
    def test_cash_book_and_sheet_alias(self):
        a=dict(id=1,book_id='A',amount=20,date='2026-04-01',sheet_name='Bank',source_row=3,source_id='0'*64)
        self.s['flows']=[a,dict(a,book_id='B',source_row=4)]
        self.s['vouchers']=[dict(book_id='A',id='cash',source_ids=[1],lines=[])]
        proof=self.one()['sourceRows']
        self.assertEqual([(x['book_id'],x['source_row'],x['source_sheet']) for x in proof],[('A',3,'Bank')])
    def test_business_event_changes_are_bound(self):
        self.s['meta']=[dict(id='x',book_id='A',key='biz.event',value=dict(kind='dividend',date='2026-01-02',amount=10))]
        self.s['vouchers']=[dict(id='b',book_id='A',biz_event_id='x',source_ids=[],lines=[])]
        old=self.one()['evidence']
        self.s['meta'][0]['value']['amount']=20
        self.assertNotEqual(self.one()['evidence'],old)
