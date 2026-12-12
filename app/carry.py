"""Reconcile posted LP-to-GP accruals against a hypothetical complete liquidation."""
from core import require
from accounts import PROVISION,CARRY_EXPENSE
import deals
EVENTS=('carry_accrual','carry_release')

def protect(rows,dt):
    require(not any(r['kind']=='op' and r['posted'] and r['payload']['type'] in EVENTS
                    and r['payload']['day']>dt for r in rows),
            'Later Carry entry / 已有后续 Carry 凭证，不可倒签改变计提基础',409)

def position(people,values):
    for line in values:
        a=people[line['interest']]
        if line.get('project'):
            a['carryAccrued']+=line['delta']
        else:
            a['carryAccrued']=line['target']
            a['accruedGP']=line['gp'] if line['target'] else ''

def bridge_status(s):
    b=s['navBridge']
    require(not b['unmapped'],'Unclassified ledger accounts / 请先完成未分类科目的映射',409)
    require(not b['missing'],'Missing valuation / 存在未估值的投资',409)
    require(b['complete'],'Ledger mismatch / 净值与总账勾稽不符',409)
    return b

def liquidation(s):
    b=bridge_status(s)
    require(any(a['paid']>0 for a in s['people']),'No paid-in capital / 无实缴，不能计提',409)
    return deals.estimate_by_owner(s)

def apply_entries(lines,v,debit):
    for r in lines:
        if not r['delta']:continue
        debit(CARRY_EXPENSE,r['delta'])
        debit(PROVISION,-r['delta'])
        for line in v['lines'][-2:]:
            line.update(interest=r['interest'],gp=r['gp'],contract=r['code'],terms=r.get('terms',''))
            if r.get('project'):line.update(project=r['project'],poolName=r['poolName'])

def calculate(s,v,items,debit):
    dt=v['day']
    require(not any(x['payload']['type'] in EVENTS and not x['posted'] for x in items),
            'Carry already in review / 另有 Carry 事项待核准或过账',409)
    require(not any(x['posted'] and x['payload']['day']>dt and x['payload']['type'] in ('distribution',*EVENTS)
                    for x in items),'A later allocation is fixed / 已有后续分配或计提',409)
    release=v['type']=='carry_release'
    require(not any(k in v['data'] for k in ('amount','target','delta','prior','pool')),
            'Carry is calculated / Carry 金额由系统计算')
    b=s['navBridge']
    require(not b['provisionDiff'],'Carry does not tie / 计提余额与总账不符',409)
    if s.get('dealPolicy'):return deals.accrue(s,v,debit,release)
    require(not v['data'].get('project'),'Whole fund election / 尚未启用逐项目口径',409)
    prior=s['carryBalance']
    calc={} if release else {r['interest']:r for r in liquidation(s)}
    rows=[]
    for a in s['people']:
        if a['kind']!='LP':continue
        r=calc.get(a['id'],{})
        old=a['carryAccrued']
        target=r.get('carry',0)
        if not old and not r:continue
        gp=r.get('gp',a.get('accruedGP'))
        require(not old or gp==a['accruedGP'],'GP changed / 请先冲回原受益人的计提',409)
        rows.append(dict(r,interest=a['id'],code=a['code'],name=a['name'],gp=gp,terms=a.get('termsId',''),
                         prior=old,target=target,delta=target-old))
    target=sum(x['target'] for x in rows)
    require(any(r['delta'] for r in rows),'No adjustment / 余额无变动，无需重复计提或冲回',409)
    v.update(rows=rows,prior=prior,target=target,delta=target-prior,amount=abs(target-prior),
             nav=b['gross'],snapshot=b['signature'],pool=None if release else max(0,b['gross']))
    apply_entries(rows,v,debit)

def crystal(s,v,debit):
    """Release only the matched liability. Any excess on a final liquidation is reversed."""
    if not s['carryBalance']:return
    if s.get('dealPolicy'):return deals.crystal(s,v,debit)
    b=bridge_status(s)
    full=v['amount']>=b['gross']
    crystallized={r['interest']:r['carry'] for r in v['rows']}
    adjustments=[]
    for person in s['people']:
        old=person['carryAccrued']
        if not old:continue
        k=person['id']
        use=old if full else min(old,crystallized.get(k,0))
        adjustments.append(dict(interest=k,code=person['code'],name=person['name'],gp=person['accruedGP'],
                                prior=old,delta=-use,target=old-use,terms=person.get('termsId','')))
    v.update(releaseCarry=-sum(x['delta'] for x in adjustments),carryMovement=adjustments,snapshot=b['signature'])
    apply_entries(adjustments,v,debit)
