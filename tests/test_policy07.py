"""Black-box contract and allocation checks. The published figures are in CNY fen."""
import unittest
import test_http

class PolicyCases(unittest.TestCase):
    def setUp(self):
        self.t=t=test_http.TestLocal()
        self.addCleanup(t.doCleanups)
        t.setUp()
        self.call=t.call()
        self.lp=t.lpids[0]
        self.date='2026-10-15'

    def event(self,kind,number,day,**kw):
        t=self.t
        data=dict(type=kind,number=number,day=day,ref='LPA exhibit A',**kw)
        estimate=t.prep.post('op_preview',fund=t.f,data=data)
        job=t.prep.post('op_submit',fund=t.f,data=data,signature=estimate['signature'])
        t.rev.post('op_review',fund=t.f,id=job['id'],version=1,accept=True)
        if estimate['lines']:
            t.rev.post('post',fund=t.f,id=job['id'],version=2)
        return job['id']

    def finance(self):
        t=self.t
        for no,n in [('R1','1100000'),('R2','2200000')]:
            item=t.approved('journal',capital=self.call['id'],interest=self.lp,source=no,amount=n,day=self.date)
            t.rev.post('post',fund=t.f,id=item,version=2)
        profit=t.approved('manual',day='2027-10-14',number='INC1',memo='Synthetic only',
            lines=[dict(side='D',account='银行存款',amount='700000'),
                   dict(side='C',account='投资收益',amount='700000')])
        t.rev.post('post',fund=t.f,id=profit,version=2)

    def terms(self,**kw):
        return self.event('terms','P-1',self.date,interest=self.lp,gp=self.t.lpids[2],hurdle='8',carry='20',catchup='0',**kw)

    def split(self):
        t=self.t
        result=t.prep.post('op_preview',fund=t.f,data=dict(type='distribution',number='D1',day='2027-10-15',
                     ref='Illustrative resolution',amount='4000000'))
        return next(r for r in result['rows'] if r['interest']==self.lp)

    def test_independent_bases(self):
        self.finance()
        key=self.terms(returnFees='yes',prefFees='no',repayOrder='pro_rata',dayCount='ACT365')
        row=self.split()
        self.assertEqual((row['principal'],row['preferred'],row['carry']), (330000000,24000000,9200000))
        self.assertEqual(row['terms'],key)
        self.assertEqual((row['paidInvestment'],row['paidFees'],row['prefBase']), (300000000,30000000,300000000))

    def test_fee_rule_slice(self):
        t=self.t
        self.event('fee_rule','MF-1','2026-11-01',interest=self.lp,rate='1',
                   dayCount='ACT365',base='commitment',paymentOrder='fee_first')
        kw=dict(fund=t.f,quarter='2026-Q4',due='2026-12-31',number='Q4',investment='1000000',
                fee=True,feeMode='contract',excluded=t.lpids[1:],exclusionReason='Excused by side letter')
        view=t.prep.post('preview',**kw)
        r,=view['rows']
        # Oct 31 days on the original exact-quarter convention, Nov-Dec 61 days at ACT/365.
        self.assertEqual([x['amount'] for x in r['feeSegments']],[10108696,10027397])
        self.assertEqual(r['fee'],20136093)
        self.assertEqual(r['paymentOrder'],'fee_first')
        entry=t.prep.post('capital',**kw,signature=view['signature'])
        t.rev.post('decision',fund=t.f,id=entry['id'],version=1,accept=True)
        receipt=t.approved('journal',capital=entry['id'],interest=self.lp,amount='210000',day=kw['due'],source='S-01')
        t.rev.post('post',fund=t.f,id=receipt,version=2)
        person=next(x for x in t.rev.post('ops',fund=t.f,asof=kw['due'])['people'] if x['id']==self.lp)
        self.assertEqual((person['paidInvestment'],person['paidFees']),(863907,20136093))

    def test_post_remeasure_and_clear(self):
        self.finance()
        self.terms(returnFees='yes',prefFees='no')
        t=self.t
        day='2027-10-15'
        def ops():
            return t.rev.post('ops',fund=t.f,asof=day)
        self.event('carry_accrual','CA-01',day)
        v=ops()
        self.assertEqual(v['carryBalance'],9200000)
        self.assertEqual(v['navBridge']['gross'],400000000)
        self.assertEqual(v['navBridge']['bookNet'],390800000)
        self.assertEqual(v['metrics'][0]['nav'],390800000)
        loss=t.approved('manual',day=day,number='AUD-1',memo='Synthetic cost',
                        lines=[dict(side='D',account='审计费',amount='100000'),
                               dict(side='C',account='应付费用',amount='100000')])
        t.rev.post('post',fund=t.f,id=loss,version=2)
        self.event('carry_accrual','CA-02',day)
        self.assertEqual(ops()['carryBalance'],7200000)
        self.event('distribution','DIST-ALL',day,amount='3900000')
        v=ops()
        self.assertEqual(v['carryBalance'],0)
        self.assertEqual(v['navBridge']['bookNet'],0)
        allocation=next(a for a in v['records'] if a['number']=='DIST-ALL')['payload']
        self.assertEqual(allocation['releaseCarry'],7200000)
        self.assertEqual((v['metrics'][0]['nav'],v['reserved']),(382800000,390000000))
