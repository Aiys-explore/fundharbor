"""Document the current scope. A contract excluding fees requires a separate basis."""
import unittest
import test_http

class MixedBasis(unittest.TestCase):
    def test_call_fee_in_preferred_base_061(self):
        t=test_http.TestLocal()
        self.addCleanup(t.doCleanups)
        t.setUp()
        call=t.call()
        day='2026-10-15'
        i=t.lpids[0]
        receipt=t.approved('journal',capital=call['id'],interest=i,source='SYN-MIX',
                           amount='3300000',day=day)
        t.rev.post('post',fund=t.f,id=receipt,version=2)
        gain=t.approved('manual',day='2027-10-14',number='SYN-GAIN',memo='Synthetic profit',
                        lines=[dict(side='D',account='银行存款',amount='700000'),
                               dict(side='C',account='投资收益',amount='700000')])
        t.rev.post('post',fund=t.f,id=gain,version=2)
        terms=dict(type='terms',number='SYN-TERM',ref='Synthetic agreement',day=day,
                   interest=i,gp=t.lpids[2],hurdle='8',carry='20',catchup='0')
        sig=t.prep.post('op_preview',fund=t.f,data=terms)['signature']
        rec=t.prep.post('op_submit',fund=t.f,data=terms,signature=sig)
        t.rev.post('op_review',fund=t.f,id=rec['id'],version=1,accept=True)
        preview=t.prep.post('op_preview',fund=t.f,data=dict(type='distribution',number='SYN-DIST',
                            amount='4000000',day='2027-10-15',ref='Synthetic only'))
        row=next(r for r in preview['rows'] if r['interest']==i)
        # Only LP0 paid in. 3,000,000 investment plus 300,000 management fee.
        self.assertEqual((row['principal'],row['preferred'],row['carry']),
                         (3300000*100,264000*100,87200*100))
        print('Mixed call (CNY):', {k:row[k]/100 for k in ('principal','preferred','carry')})
