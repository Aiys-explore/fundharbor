"""FX end-of-period gates and reconciliation. Independent examples in currency cents."""
import sys,unittest
from pathlib import Path
from io import BytesIO
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app/engines'),str(ROOT/'tests')]
import test_opening08,core,financials,statement_files
from openpyxl import load_workbook
from copy import deepcopy

JAN='2026-01'
FEB='2026-02'

class FxReview(unittest.TestCase):
    def setUp(self):
        fixture=self.fx=test_opening08.Opening()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.call=fixture.call
        fixture.setup_opening()
    def gl(self,month=JAN):
        return self.call(1,'ledger',month=month,precheck=True)
    def close(self,pre):
        return self.call(1,'close',month=pre['month'],signature=pre['signature'],precheck=pre['precheck'],acceptWarnings=True)
    def report(self,month=JAN,span='month'):
        return financials.financials(self.fx.db,self.fx.f,dict(month=month,span=span,language='en'))
    def change(self,day='2026-01-31',rate='7.2',number='FX1'):
        return self.fx.approve(self.fx.submit(self.fx.fx(day,rate,number)))
    def test_fx_and_accepted_opening_are_not_cash_receipts(self):
        self.change()
        for span,op,brought in [('month',7000,0),('itd',0,7000)]:
            result=self.report(span=span)
            cash=result['cash']
            self.assertEqual((cash['opening'],cash['netFlows'],cash['closing'],cash['diff']),(op,0,7200,0))
            self.assertEqual(cash['openingTransfer'],brought)
            self.assertEqual(cash['fxEffect'],200)
            self.assertEqual(cash['change'],200+brought)
            self.assertEqual(cash['details'],[])
            self.assertEqual(sum(r['amount'] for r in cash['bridge']),brought+200)
            x=load_workbook(BytesIO(statement_files.render(result,'xlsx')),read_only=True)
            self.addCleanup(x.close)
            tab={a[0]:a[1] for a in x['Cash flows'].values}
            self.assertEqual(tab['Exchange rate effect'],2)
            self.assertEqual(tab['Net cash flows'],0)
            self.assertEqual(tab['Opening balances transferred'],brought/100)
        self.change('2026-02-28','6.9','FX2')
        cash=self.report(FEB)['cash']
        self.assertEqual((cash['netFlows'],cash['fxEffect'],cash['closing'],cash['diff']),(0,-300,6900,0))
        self.assertEqual(self.report(FEB,'year')['cash']['fxEffect'],-100)
    def test_report_keeps_receipt_and_fx_distinct(self):
        entry=self.call(0,'manual',number='CASH-1',day='2026-01-02',memo='Synthetic cash',
                        lines=[dict(side='D',account='银行存款',amount='4.26'),
                               dict(side='C',account='利息收入',amount='4.26')])
        self.fx.approve(entry)
        self.change()
        change=self.report()['cash']
        self.assertEqual((change['opening'],change['netFlows'],change['closing'],change['diff']),(7000,426,7626,0))
        self.assertEqual(change['change'],626)
        self.assertEqual(len(change['details']),1)
        self.assertEqual(change['details'][0]['number'],'CASH-1')
    def test_close_with_foreign_opening_requires_fx(self):
        pre=self.gl()
        self.assertTrue(any('FX' in s for s in pre['hardStops']))
        with self.assertRaises(core.Error):self.close(pre)
        self.change()
        self.assertFalse(self.gl()['hardStops'])
        self.close(self.gl())
        self.assertTrue(self.gl(FEB)['hardStops'])
        with self.assertRaises(core.Error):self.close(self.gl(FEB))

    def zero(self,rate='7.00',no='NO-GAIN'):
        p=dict(self.fx.fx(rate=rate,number=no),confirmNoChange=True)
        trial=self.call(0,'basis_preview',**p)
        self.assertEqual((trial['lines'],trial['amount'],trial['noEntry']),([],0,True))
        return dict(p,previewSignature=trial['signature'])
    def decide(self,obj,actor=1,accept=True,reason=''):
        return self.call(actor,'basis_decide',id=obj['id'],signature=obj['signature'],accept=accept,note=reason)
    def test_exact_rate_approval_without_journal(self):
        pre=self.gl()
        a=self.call(0,'basis_submit',**self.zero())
        self.assertTrue(self.gl()['hardStops'])
        for wrong in (0,2,3,4):
            with self.assertRaises(core.Error):self.decide(a,wrong)
        with self.assertRaises(core.Error):self.decide(dict(a,signature='expired'))
        self.assertFalse(self.fx.state('fx','2026-01-31',2).get('certificates'))
        visible=self.fx.state('fx','2026-01-31',1)['certificates'][0]
        self.assertEqual(visible['basis']['rows'][0]['rate'],'7.00')
        self.assertEqual(visible['status'],'pending')
        self.decide(a)
        with self.assertRaises(core.Error):self.decide(a)
        self.assertFalse(self.gl()['hardStops'])
        self.assertEqual(len(self.gl()['entries']),0)
        self.assertEqual(self.gl()['signature'],pre['signature'])
        self.assertNotEqual(self.gl()['precheck'],pre['precheck'])
        with self.assertRaises(core.Error):self.close(pre)
        self.close(self.gl())
        self.assertFalse(any('FX' in x for x in self.report()['blockers']))
        self.assertTrue(self.gl(FEB)['hardStops'])
    def test_rejection_and_replacement_and_force_zero(self):
        p=self.zero()
        q=deepcopy(p)
        q['rows'][0]['rate']='7.01'
        with self.assertRaises(core.Error):self.call(0,'basis_submit',**q)
        a=self.call(0,'basis_submit',**p)
        with self.assertRaises(core.Error):self.call(0,'basis_submit',**p)
        with self.assertRaises(core.Error):self.decide(a,accept=False)
        self.decide(a,accept=False,reason='Incorrect source')
        self.assertTrue(self.gl()['hardStops'])
        self.change()
        self.assertFalse(self.gl()['hardStops'])
        self.assertEqual(len(self.gl()['entries']),1)
    def test_original_cannot_be_invalidated_after_close(self):
        pending=self.zero(no='X')
        a=self.call(0,'basis_submit',**self.zero())
        self.decide(a)
        self.close(self.gl())
        with self.assertRaises(core.Error):self.call(0,'basis_submit',**pending)
    def test_unchanged_certificate_must_match_ledger(self):
        a=self.call(0,'basis_submit',**self.zero())
        self.decide(a)
        self.assertFalse(self.gl()['hardStops'])
        anchor=self.call(1,'ledger',month='2025-12')['entries'][0]['item']
        self.fx.approve(self.call(0,'reverse',original=anchor,number='UNDONE',day='2025-12-31',memo='Alternate document'))
        p=self.fx.payload(number='UPDATED')
        p['rows'][0]['cny']='72'
        p['rows'][1]['cny']='-72'
        self.fx.approve(self.fx.submit(p))
        self.assertTrue(self.gl()['hardStops'])
        self.assertFalse(self.fx.state('fx','2026-01-31',1)['certificates'][0]['current'])
        n=self.call(0,'basis_submit',**self.zero(rate='7.20',no='NEW-RATE'))
        self.decide(n)
        self.assertFalse(self.gl()['hardStops'])
