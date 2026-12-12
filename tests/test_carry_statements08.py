"""Expected ledger and operating figures for a fixed two-deal case."""
import io, unittest, sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(root/'app'),str(root/'app/engines')]
import test_deal_mode08 as fixtures
import statement_files,core

class ReportCase(unittest.TestCase):
    setup=fixtures.Deals.setup
    call=fixtures.Deals.call
    data=fixtures.Deals.data
    event=fixtures.Deals.event
    month='2026-01'
    def pre(self):return self.call(1,'ledger',month=self.month,precheck=True)
    def close(self,pre):
        return self.call(1,'close',month=self.month,signature=pre['signature'],precheck=pre['precheck'],acceptWarnings=True)
    def test_no_bypass(self):
        self.setup()
        pre=self.pre()
        self.assertTrue(pre['hardStops'])
        with self.assertRaises(core.Error):self.close(pre)
        self.event('carry_accrual')
        pre=self.pre()
        self.assertFalse(pre['hardStops'])
        self.close(pre)
        self.assertFalse(self.call(1,'financials',month=self.month)['blockers'])
    def test_unassigned_no_bypass(self):
        self.setup(basis=False)
        pre=self.pre()
        self.assertTrue(pre['hardStops'])
        with self.assertRaises(core.Error):self.close(pre)
    def test_evidence(self):
        from openpyxl import load_workbook
        import pymupdf
        self.setup()
        self.event('carry_accrual')
        for lang in ['zh','en']:
            s=self.call(1,'financials',month=self.month,language=lang)
            appendix=s['carryDetail']
            rows=appendix['positions']
            self.assertEqual(sum(x['net'] for x in rows),265250000)
            self.assertEqual(sum(x['carry'] for x in rows),24750000)
            self.assertEqual(sum(x['booked'] for x in rows),24750000)
            self.assertEqual(sum(x['carryIn'] for x in rows),24750000)
            self.assertEqual(sum(x['delta'] for x in appendix['movements']),24750000)
            first=[x for x in rows if x['interest']==self.ids[0] and x['project']==self.a][0]
            self.assertEqual([r['carry'] for r in first['bands']],[3000000,6000000,9000000])
            self.assertTrue(any(x['override'] for x in rows))
            xlsx=statement_files.render(s,'xlsx')
            wb=load_workbook(io.BytesIO(xlsx),read_only=True,data_only=True)
            self.addCleanup(wb.close)
            self.assertTrue({'Carry pools','Carry positions','Carry terms','Carry tiers','Carry entries'}<=set(wb.sheetnames))
            self.assertEqual(sum(r[6] for r in list(wb['Carry positions'].values)[1:]),247500)
            with pymupdf.open(stream=statement_files.render(s,'pdf'),filetype='pdf') as pdf:
                rendered=''.join(p.get_text() for p in pdf)
                self.assertIn('Cobalt',rendered)
                self.assertIn('247,500.00',rendered)
                self.assertIn('SIDE-L2',rendered)
                self.assertIn('MOIC',rendered)
    def test_whole_fund_tiers(self):
        self.setup(policy=False,override=False,basis=False)
        s=self.call(1,'financials',month=self.month)
        self.assertEqual(s['carryDetail']['mode'],'whole')
        self.assertEqual(sum(x['carry'] for x in s['carryDetail']['positions']),8100000)

    def test_performance_actual_vs_remaining_tiers(self):
        from openpyxl import load_workbook
        self.setup()
        self.event('carry_accrual')
        self.event('distribution',amount='1500000',project=self.a)
        xlsx,_=self.call(0,'op_report',asof='2026-01-01')
        w=load_workbook(io.BytesIO(xlsx),read_only=True,data_only=True)
        self.addCleanup(w.close)
        self.assertEqual(sum(row[6] for row in list(w['Carry positions'].values)[1:]),195000)
        self.assertEqual(sum(row[9] for row in list(w['Declared tiers'].values)[1:]),52500)
        self.assertEqual(sum(row[7] for row in list(w['Carry entries'].values)[1:]),195000)
        self.assertEqual(set(x[-2] for x in list(w['Waterfall'].values)[1:]),{'Cobalt'})
