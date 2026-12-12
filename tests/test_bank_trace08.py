"""Bank detail evidence must preserve the identity and sign of every included source flow."""
import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import bank_trace as b

class Trace(unittest.TestCase):
    def setUp(self):
        self.f=dict(id=1,book_id=1,currency='HKD',bank='Clearing',acct='TEST',date='2026-10-02',source_row=18,source_id=2)
        self.j=dict(id=9,no='V1',book_id=1,date='2026-10-01',source_ids=[1])
        self.bank=dict(institution='Clearing',account='TEST',currency='HKD',status='break',opening=1000,
            receipts=135,payments=25,closing=1111,diff=1,expected=1110,flows=2,ids=[1,2])
        self.s=dict(vouchers=[self.j],flows=[self.f,dict(self.f,id=2),dict(self.f,id=1,book_id=2)])
        self.books=[dict(id=1,vouchers=[dict(id='cash:9',no='V1')]),
                    dict(id=2,vouchers=[dict(id='cash:9',no='OTHER')])]
    def test_display_number_is_scoped_to_book_and_cash(self):
        self.books[0]['vouchers'][0]['no']='009-ABC'
        self.books[0]['vouchers'].append(dict(id='investment:9',no='INV'))
        self.assertEqual(self.get()[1][0]['Journal'],'009-ABC')
        self.assertEqual(self.j['no'],'V1')
    def get(self):
        proof=b.Evidence(self.s,'2026-10-01','2026-10-31',self.books)
        proof.add('Demo',1,1,self.bank,[135,-25])
        return dict(zip(b.GROUPS,proof.groups[0],strict=True)),[dict(zip(b.ACTIVITY,x,strict=True)) for x in proof.activity]
    def test_break_and_unlinked_are_different(self):
        r,x=self.get()
        self.assertEqual([t['Link'] for t in x],['linked','unlinked'])
        self.assertEqual((r['Delta cents'],r['Unlinked net cents'],r['Flow check']),(1,-25,'match'))
        self.assertEqual(x[0]['Journal'],'V1')
    def test_conflicting_vouchers_and_duplicate_link(self):
        self.s['vouchers'].append(dict(self.j,id=8,no='V2'))
        r,x=self.get()
        self.assertEqual((r['Ambiguous'],x[0]['Link']),(1,'ambiguous'))
        self.assertFalse(x[0]['Journal'])
    def test_cannot_link_voucher_without_unique_id(self):
        self.j['id']=' '
        self.assertEqual(self.get()[1][0]['Link'],'ambiguous')
        self.j['id']=9
        self.s['vouchers'].append(dict(self.j,no='V2',source_ids=[2]))
        self.assertEqual([a['Link'] for a in self.get()[1]],['ambiguous','ambiguous'])
    def test_repeated_id_in_book_never_used_for_link(self):
        self.s['flows'].append(dict(self.f))
        r,x=self.get()
        self.assertEqual(r['Flow check'],'gap')
        self.assertIsNone(x[0]['Amount cents'])
        self.assertEqual(x[0]['Link'],'ambiguous')
    def test_wrong_group_or_cross_period(self):
        self.j['date']='2026-09-30'
        self.assertEqual(self.get()[1][0]['Link'],'outside')
        self.f['currency']='USD'
        self.assertEqual(self.get()[1][0]['Link'],'ambiguous')
    def test_unlinked_status_retained(self):
        self.s['flows'][1].update(status='excluded',include=False)
        proof=b.Evidence(self.s,'2026-10-01','2026-10-31',self.books)
        proof.add('Demo',1,1,self.bank,[135,-25])
        self.assertEqual(proof.untied,{'excluded':1})
        self.assertEqual(proof.exceptions[0][-3:],['excluded',False,False])
        self.assertEqual(proof.exceptions[0][7],-25)
    def test_changed_receipt_or_missing_boundary(self):
        self.bank['receipts']=126
        self.assertEqual(self.get()[0]['Flow check'],'difference')
        self.bank.update(receipts=135,opening=None)
        self.assertIsNone(self.get()[0]['Expected cents'])
