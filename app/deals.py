"""Deal-by-deal attribution and separate, immutable cost/return histories. All values are minor units."""
from collections import defaultdict
from core import require,encode,digest
from contracts import policy,record_return
from flow import money
from performance import split,waterfall
import tiers,retention

RESERVE='@reserve'
REFUND='@refund'
CONFIG=('deal_policy','deal_basis','deal_terms')

def get(rows,key):
    out=next((r for r in rows if r['id']==key),None)
    require(out,'Unknown project or interest / 项目或合同不在该基金或尚未生效',409)
    return out

def terms(d):
    require(all(k in d for k in ('hurdle','carry','catchup')),'Enter all rates / 请明确全部费率')
    h,c,k=[money(d[x]) for x in ('hurdle','carry','catchup')]
    require(h<=10000 and c<10000 and (not k or c<k<=10000),
            'Check rates / 追补率须为零或高于 Carry，费率不能超限')
    return dict(gp=d['gp'],hurdle=h,carry=c,catchup=k,**policy(d),**tiers.parse(d),**retention.terms(d))

def person(a):
    return dict(id=a['id'],name=a['name'],code=a['code'],kind=a['kind'],terms=a.get('terms'),
        termsId=a.get('termsId',''),override=False,funding=[],returnHistory=[],basis=[],paid=0,paidInvestment=0,
        returned=0,returnedInvestment=0,paidFees=0,returnedFees=0,carryAccrued=0,accruedGP='',pref=0,catchLayer=0,caught=0)

def empty(p,people):
    return dict(id=p['id'],name=p['name'],number=p['number'],invested=p.get('invested',0),allocated=0,
        received=p.get('received',0),receivable=p.get('receivable',0),declared=0,value=p.get('value',0),
        raw=None,gross=None,expense=0,available=0,provision=0,ready=False,people=[person(a) for a in people])

def synthetic(pid,name,people):
    return empty(dict(id=pid,name=name,number=pid),people)

def receive(a,dt,n):
    a['funding'].append(dict(day=dt,investment=n,fee=0))
    a['paid']+=n
    a['paidInvestment']+=n

def distribute(a,r,dt):
    record_return(a,r,dt)
    a['returned']+=r['principal']
    a['pref']+=r['preferred']
    a['caught']+=r['catchup']
    a['catchLayer']+=r.get('layer',0)

def attach(s,actions):
    cfg=next((a for a in actions if a['payload']['type']=='deal_policy'),None)
    s.update(dealPolicy=None,pools=[])
    for lot in s['lots']:lot['assigned']=False
    for a in actions:
        v=a['payload']
        if v['type']=='buy':get(s['lots'],a['id'])['originalCost']=v['amount']
    if cfg is None:return s
    policy_value=cfg['payload']
    s['dealPolicy']=dict(id=cfg['id'],number=cfg['number'],day=policy_value['day'],expenseMode=policy_value['data']['expenseMode'])
    people=s['people']
    projects={p['id']:empty(p,people) for p in s['projects']}
    reserve=synthetic(RESERVE,'公共余额 / Common balance',people)
    refund=synthetic(REFUND,'回拨返还 / Carry refunds',people)
    pools={**projects,RESERVE:reserve,REFUND:refund}
    who={pid:{x['id']:x for x in p['people']} for pid,p in pools.items()}
    assigned=defaultdict(int)

    for action in actions:
        v=action['payload'];kind=v['type'];d=v['data'];dt=v['day']
        pid=v.get('project')
        if kind=='deal_basis':
            get(s['lots'],v['lot'])['assigned']=True
            for line in v['allocations']:
                k,n=line['interest'],line['amount']
                assigned[k]+=n
                pools[pid]['allocated']+=n
                receive(who[pid][k],line['day'],n)
        if kind=='deal_terms':
            who[pid][d['interest']].update(terms=v['terms'],termsId=action['id'],override=True)
        if kind=='distribution':
            pools[pid]['declared']+=v['amount']
            for r in v['rows']:
                if pid==REFUND:who[pid][r['interest']]['returned']+=r['gross']
                else:distribute(who[pid][r['interest']],r,dt)
        if kind=='clawback' and v.get('refunds'):
            for r in v['refunds']:
                receive(who[REFUND][r['interest']],dt,r['amount'])
                refund['received']+=r['amount']
        if kind in ('carry_accrual','carry_release','distribution'):
            movements=v.get('carryMovement',[]) if kind=='distribution' else v['rows']
            for r in movements:
                if not r.get('project'):continue
                member=who[r['project']][r['interest']]
                member.update(carryAccrued=r['target'],accruedGP=r['gp'] if r['target'] else '')
    for a in people:
        k=a['id']
        left=a['paidInvestment']-assigned[k]
        x=who[RESERVE][k]
        x.update(paidInvestment=left,paidFees=a['paidFees'],paid=left+a['paidFees'])
        require(left>=x['returnedInvestment'] and a['paidFees']>=x['returnedFees'],
                'Capital already assigned / 已归属或返还的资金超过实缴',409)
        a['assigned']=assigned[k]
        a['unassigned']=left-x['returnedInvestment']
    total=s['navBridge']['gross']
    for p in projects.values():
        p['ready']=p['allocated']==p['invested'] and all(x['terms'] for x in p['people'] if x['paid'] and x['kind']=='LP')
        p['provision']=sum(x['carryAccrued'] for x in p['people'])
        p['raw']=None if p['value'] is None else p['value']+p['receivable']+p['received']-p['declared']
        p['gross']=p['raw']
        require(p['raw'] is None or p['raw']>=0,'Overdrawn project / 项目已超额分配',409)
    require(sum(p['provision'] for p in projects.values())==s['carryBalance'],
            'Carry subledger mismatch / 分项目计提余额与总账不符',409)
    refund['gross']=refund['raw']=refund['received']-refund['declared']
    refund['ready']=True
    reserve['allocated']=reserve['invested']=sum(x['paid'] for x in reserve['people'])
    complete=all(p['ready'] for p in projects.values())
    reserve['ready']=complete
    if total is not None:
        residual=total-sum(p['raw'] for p in projects.values())-refund['gross']
        reserve['gross']=reserve['raw']=residual
        if residual<0 and s['dealPolicy']['expenseMode']=='net':
            weight=[p['raw'] for p in projects.values()]
            if sum(weight):
                amount=min(sum(weight),-residual)
                for p,share in zip(projects.values(),split(amount,weight)):
                    p['expense']=share
                    p['gross']-=share
                reserve['gross']+=amount
        for p in pools.values():
            cash=p['received']-p['declared'] if p!=reserve else p['gross']
            p['available']=max(0,min(cash,p['gross'],s['available'])) if complete else 0
    s['pools']=[*projects.values(),reserve]+([refund] if refund['received'] else [])
    return s

def validate_basis(s,v,final):
    d=v['data'];lot=get(s['lots'],d.get('lot'))
    pid=lot['project'];dt=lot['day'];p=get(s['pools'],pid)
    require(not lot['assigned'] and dt<=v['day'],'Already assigned / 批次已归属或尚未交割',409)
    require(not any(x['type'] in ('deal_basis','distribution') and x['day']>v['day'] for x in final),
            'Later allocation exists / 已有后续归属或分配，请按顺序登记',409)
    require(not p['provision'] and not p['declared'],
            'Fixed distribution or provision / 原项目已有分配或未冲回计提，不可重排权益',409)
    owners=s['people']
    # Bound capacity at trade date, including every later reservation. A later receipt cannot fund an earlier trade.
    caps=[]
    for a in owners:
        k=a['id']
        # A later call can restore capacity by the registration date while an
        # intermediate settlement would still have overdrawn this investor.
        movements=defaultdict(int)
        for m in a['funding']:movements[max(dt,m['day'])]+=m['investment']
        for x in final:
            if x['type']=='deal_basis':
                for line in x['allocations']:
                    if line['interest']==k:movements[max(dt,line['day'])]-=line['amount']
            elif x['type']=='distribution' and x.get('project')==RESERVE:
                for row in x['rows']:
                    if row['interest']==k:movements[max(dt,x['day'])]-=row['principalInvestment']
        balance=0
        limit=a['unassigned']
        movements.setdefault(dt,0)
        for day in sorted(movements):
            balance+=movements[day]
            limit=min(limit,balance)
        caps.append(max(0,limit))
    cost=lot['originalCost']
    require(sum(caps)>=cost,'Insufficient investment funding / 交割日可用投资实缴不足，费用实缴不可用于归属',409)
    if d.get('basisMode')=='auto':
        require('shares' not in d,'Remove manual amounts / 自动分摊请移除手填金额')
        amounts=split(cost,caps)
    else:
        require(d.get('basisMode')=='manual','Choose allocation method / 请选择出资归属方式')
        indexed={a['id']:i for i,a in enumerate(owners)}
        amounts=[0]*len(caps)
        for r in tiers.array(d.get('shares'),1000):
            k=r.get('interest')
            require(set(r)=={'interest','amount'} and type(k)==str and k in indexed and not amounts[indexed[k]],
                    'Invalid or repeated interest / 分摊合同无效或重复')
            amounts[indexed[k]]=money(r['amount'],True)
        require(sum(amounts)==cost and all(n<=m for n,m in zip(amounts,caps)),
                'Check cost and capacity / 归属合计不等于初始成本或超过该户实缴',409)
    lines=[dict(interest=a['id'],name=a['name'],code=a['code'],amount=n,day=dt) for a,n in zip(owners,amounts) if n]
    v.update(lot=lot['id'],project=pid,poolName=p['name'],amount=cost,allocations=lines)
    v['basisSignature']=digest(encode([s['dealPolicy']['id'],lot,[(a['id'],n) for a,n in zip(owners,caps)]]).encode())

def configure(s,v,final):
    t=v['type'];d=v['data']
    if t=='deal_policy':
        require(d.get('expenseMode') in ('net','separate'),'Choose expense treatment / 请选择共同费用口径')
        require(not any(x['type'] in ('deal_policy','distribution') for x in final) and not s['carryBalance'],
                'Pool election unavailable / 已启用、已分配或尚有计提余额，不能切换口径',409)
        require(not any(x['type'] in ('carry_accrual','carry_release') and x['day']>=v['day'] for x in final),
                'Choose a later effective date / 请从原计提冲回后下一日启用',409)
        return
    require(s['dealPolicy'],'Enable deal-by-deal first / 请先核准逐项目口径',409)
    if t=='deal_basis':return validate_basis(s,v,final)
    pid=d.get('project');p=get(s['pools'],pid)
    require(pid not in (RESERVE,REFUND),'Project only / 仅可设置投资项目')
    a=get(p['people'],d.get('interest'));gp=get(p['people'],d.get('gp'))
    require(a['kind']=='LP' and gp['kind']=='GP','Select LP and GP / 请核对 LP、GP')
    require(not a['carryAccrued'] and not any(x['type']=='distribution' and x.get('project')==pid for x in final),
            'Project terms fixed / 该项目已分配或该户已有计提，请核对',409)
    require(not any(x['type']==t and x['project']==pid and x['data']['interest']==a['id']
                    and x['day']>=v['day'] for x in final),'Use later date / 更新日须晚于上版条款',409)
    require(all(k in d for k in ('interestMode','dayCount')),
            'Confirm compounding and day count / 请明确项目计息方式及天数口径')
    require(not any(k in d for k in ('premium','returnFees','prefFees','repayOrder')),
            'Project investment capital only / 项目条款不含管理费或补偿款')
    v.update(project=pid,poolName=p['name'],name=a['name'],code=a['code'],terms=terms(d))

def reserve_rows(s,p,n):
    """Only unused funding earns a reserve return of principal. GP refunds go back to the charged LPs."""
    from contracts import apportioned
    refund=p['id']==REFUND
    owners=p['people']
    outstanding=[a['paid']-a['returned'] for a in owners]
    require(min(outstanding,default=0)>=0,'Reservation mismatch / 公共余额的未返本金异常',409)
    total=sum(outstanding)
    if refund:require(0<=n<=total,'Refund mismatch / 回拨返还金额与分户不符',409)
    first=min(total,max(n,0))
    principals=split(first,outstanding) if first else [0]*len(owners)
    rest=abs(n-first)
    weights={a['id']:a['paid'] for a in s['people']}
    extra=split(rest,[weights.get(a['id'],0) for a in owners]) if rest else [0]*len(owners)
    result=[]
    for a,own,surplus in zip(owners,principals,extra):
        gross=own+surplus*(1 if n>0 else -1)
        if not gross:continue
        i,fee=(0,0) if refund else apportioned(own,a['paidInvestment']-a['returnedInvestment'],
                                              a['paidFees']-a['returnedFees'],'pro_rata')
        result.append(dict(interest=a['id'],name=a['name'],code=a['code'],kind=a['kind'],gross=gross,
                       principal=i+fee,principalInvestment=i,principalFees=fee,prefReduction=0,preferred=0,
                       catchup=0,layer=0,residual=gross-i-fee,carry=0,carryIn=0,net=gross,due=gross))
    return result

def ready(s):
    require(all(p['ready'] for p in s['pools']),
            'Incomplete attribution or terms / 请补齐所有项目的交割归属与 LP 条款',409)
    require(s['navBridge']['gross'] is not None,'Valuation or ledger missing / 估值或总账勾稽不完整',409)

def tranche(s,p,n):
    if not n:return []
    rows=reserve_rows(s,p,n) if p['id'] in (RESERVE,REFUND) else waterfall(p['people'],n,s['asof'])
    for r in rows:r.update(project=p['id'],poolName=p['name'])
    return rows

def estimate(s):
    ready(s)
    result=[]
    for p in s['pools']:result.extend(tranche(s,p,p['gross']))
    require(sum(x['gross'] for x in result)==s['navBridge']['gross'],'Unreconciled pools / 各项目分配池与总账不符',409)
    return result

def consolidate(s,rows):
    index={a['id']:dict(interest=a['id'],gross=0,net=0,carry=0,carryIn=0,due=0) for a in s['people']}
    for r in rows:
        x=index[r['interest']]
        for key in ('gross','net','carry','carryIn','due'):x[key]+=r[key]
    require(sum(r['due'] for r in index.values())==s['navBridge']['gross'],'Investor total mismatch / 分户权益不勾稽',409)
    return list(index.values())

def estimate_by_owner(s):
    if s.get('dealPolicy'):return consolidate(s,estimate(s))
    return waterfall(s['people'],max(0,s['navBridge']['gross']),s['asof'])

def declaration(s,v,n):
    if not s.get('dealPolicy'):
        require(not v['data'].get('project'),'Whole fund election / 基金尚未启用逐项目口径',409)
        return waterfall(s['people'],n,s['asof'])
    ready(s)
    p=get(s['pools'],v['data'].get('project'))
    require(n<=p['available'],'Insufficient project cash / 金额超过该项目可分配现金或未结余额',409)
    v.update(project=p['id'],poolName=p['name'],policyId=s['dealPolicy']['id'],
             snapshot=s['navBridge']['signature'],pool=p['gross'],sharedCost=p['expense'])
    return tranche(s,p,n)

def accrue(s,v,debit,release):
    import carry
    selected=v['data'].get('project')
    pools=[p for p in s['pools'] if p['id'] not in (RESERVE,REFUND) and (not selected or p['id']==selected)]
    require(pools,'Select an investment / 未找到可计提的项目',409)
    if not release:
        carry.bridge_status(s)
        ready(s)
        require(s['navBridge']['gross']>=0,'Review negative NAV / 负净值请单独复核',409)
    entries=[]
    for p in pools:
        calc={} if release else {r['interest']:r for r in tranche(s,p,p['gross'])}
        for a in p['people']:
            if a['kind']!='LP':continue
            k=a['id'];r=calc.get(k,{})
            old=a['carryAccrued']
            target=r.get('carry',0)
            if not old and not r:continue
            gp=r.get('gp') or a['accruedGP']
            require(not old or gp==a['accruedGP'],'GP mismatch / 受益 GP 与原计提不符',409)
            entries.append(dict(r,project=p['id'],poolName=p['name'],interest=k,code=a['code'],name=a['name'],gp=gp,
                    terms=a['termsId'],prior=old,target=target,delta=target-old,sharedCost=p['expense']))
    require(any(r['delta'] for r in entries),'No adjustment / 余额无变动，无需重复计提或冲回',409)
    prior=sum(r['prior'] for r in entries);target=sum(r['target'] for r in entries)
    b=s['navBridge']
    v.update(rows=entries,prior=prior,target=target,delta=target-prior,amount=sum(abs(r['delta']) for r in entries),
             policyId=s['dealPolicy']['id'],nav=b['gross'],snapshot=b['signature'],
             pool=None if release else sum(p['gross'] for p in pools))
    if selected:v.update(project=selected,poolName=pools[0]['name'])
    carry.apply_entries(entries,v,debit)

def crystal(s,v,debit):
    import carry
    p=get(s['pools'],v['project'])
    if not p['provision']:return
    amounts={r['interest']:r['carry'] for r in v['rows']}
    adjustments=[]
    for a in p['people']:
        old=a['carryAccrued']
        if not old:continue
        use=old if v['amount']>=p['gross'] else min(old,amounts.get(a['id'],0))
        adjustments.append(dict(project=p['id'],poolName=p['name'],interest=a['id'],code=a['code'],name=a['name'],
                         gp=a['accruedGP'],prior=old,delta=-use,target=old-use,terms=a['termsId']))
    v.update(releaseCarry=-sum(x['delta'] for x in adjustments),carryMovement=adjustments)
    carry.apply_entries(adjustments,v,debit)

def clawback(s,v,batch,recipient,n,final):
    if not s.get('dealPolicy'):return
    paid=defaultdict(int)
    for x in final:
        if x['type']=='clawback' and x['data']['distribution']==batch['id']:
            for r in x['refunds']:paid[r['interest']]+=r['amount']
    rows=[r for r in batch['rows'] if r.get('gp')==recipient and r['carry']]
    caps=[r['carry']-paid[r['interest']] for r in rows]
    require(n<=sum(caps) and min(caps,default=0)>=0,'No eligible LP / 无可归属的回拨金额',409)
    v.update(project=batch['project'],poolName=batch['poolName'],refunds=[
        dict(interest=r['interest'],amount=amount,code=r['code']) for r,amount in zip(rows,split(n,caps)) if amount])
