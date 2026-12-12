"""A point-in-time bridge from gross deal proceeds to LP capital, GP shares and journal references."""
from deals import RESERVE, REFUND, estimate
from performance import waterfall

def make(s,actions,start,end):
    policy=s.get('dealPolicy')
    owners=s['people']
    if not policy and not any((a.get('terms') or {}).get('tiers') for a in owners):
        return None
    bridge=s['navBridge']
    labels={a['id']:a['code'] for a in owners}
    refs={v['id']:v['number'] for v in actions}
    issues=[]
    detail=dict(mode=policy['expenseMode'] if policy else 'whole',election=policy['number'] if policy else '',
                hardStops=issues,pools=[],positions=[],movements=[])
    if policy:
        pools=s['pools']
        if any(p['invested']!=p['allocated'] for p in pools):
            issues.append('Unassigned deals / 有交割成本尚未完成分户归属')
        if any(not x['terms'] and x['kind']=='LP' and x['paid'] for p in pools
               if p['id'] not in (RESERVE,REFUND) for x in p['people']):
            issues.append('Missing deal terms / 未核准相关项目的 LP 条款')
    else:
        pools=[dict(id='',name='',number='',raw=bridge['gross'],gross=bridge['gross'],people=owners,
                    expense=0,allocated=sum(a['paid'] for a in owners),provision=s['carryBalance'],ready=True)]
    known=bridge['estimatedCarry'] is not None
    if not known:issues.append('Liquidation incomplete / 缺少可用的模拟清算结果')
    rows=[]
    if known:
        if policy:rows=estimate(s)
        elif bridge['gross']:rows=waterfall(owners,bridge['gross'],s['asof'])
    indexed={(r.get('project',''),r['interest']):r for r in rows}
    difference=False
    for pool in pools:
        pid=pool['id']
        pool_info={k:pool[k] for k in ('id','number','name','raw','expense','gross','allocated','provision','ready')}
        pool_info.update(target=0 if known else None)
        detail['pools'].append(pool_info)
        for a in pool['people']:
            key=a['id']
            row=indexed.get((pid,key),{})
            current=a['carryAccrued']
            if not (a['paid'] or current or row):continue
            terms=(a.get('terms') or {}) if pid not in (RESERVE,REFUND) and a['kind']=='LP' else {}
            gp=terms.get('gp')
            target=row.get('carry',0) if known else None
            if known:
                pool_info['target']+=target
                if current!=target or (current and a.get('accruedGP')!=gp):difference=True
            pos=dict(project=pid,number=pool['number'],pool=pool['name'],interest=key,code=a['code'],
                     kind=a['kind'],paid=a['paid'],gp=labels.get(gp,''),booked=current,
                     bookedGP=labels.get(a.get('accruedGP'),'') if current else '',
                     contract=refs.get(a.get('termsId'),'') if terms else '',override=a.get('override',False),
                     basis=terms,bands=row.get('bands',[]))
            for k in ('gross','principal','preferred','catchup','residual','net','carry','carryIn','due'):
                pos[k]=row.get(k,0) if known else None
            detail['positions'].append(pos)
    if difference:issues.append('Rebook by deal, LP and GP / 项目、LP 或受益 GP 的逐项计提与估算不符')
    if known:
        for key,value in (('gross',bridge['gross']),('net',bridge['net']),('carry',bridge['estimatedCarry']),
                          ('carryIn',bridge['estimatedCarry']),('booked',s['carryBalance'])):
            if sum(r[key] for r in detail['positions'])!=value:
                issues.append('Carry roll-up mismatch / 计提附表与总账或分户不一致')
                break
    for action in sorted(actions,key=lambda a:a['posted'] or 0):
        v=action['payload']
        if not action['posted'] or not start<=v['day']<=end:continue
        kind=v.get('type')
        moves=v['rows'] if kind in ('carry_accrual','carry_release') else v.get('carryMovement',[])
        for r in moves:
            if not r['delta']:continue
            detail['movements'].append(dict(seq=action['posted'],source=action['number'],day=v['day'],kind=kind,
                  project=r.get('project',''),pool=r.get('poolName',''),code=r['code'],gp=labels.get(r['gp'],''),
                  contract=refs.get(r.get('terms'),''),prior=r['prior'],delta=r['delta'],target=r['target']))
    return detail

SHEETS={
    'Carry pools':('项目分配池',[1.2,1.6,1.45,1.45,1.25,1.45,1.3,1.3]),
    'Carry positions':('项目分户权益',[1.25,1,1.2,1.2,1,1,1,1.2,1,1.2]),
    'Carry terms':('合同与受益方',[1.2,.75,1.4,.95,.85,.85,1,1,1,1,1.1]),
    'Carry tiers':('分档分成测算',[1.3,.8,.85,.95,1.2,.9,1.7,1.7,1.15]),
    'Carry entries':('计提变动凭证',[1.3,1.1,1.45,1.1,.8,.8,1.1,1.3,1.1])
}

def sheets(d,t,unit):
    def head(cn,en):return [tuple(t(cn,en).split('|'))]
    def pct(n):return f'{n/100:.2f}%'
    def basis(n):return str(n) if n is not None else '—'
    def label(pid,no):
        if not pid:return t('整基金','Whole fund')
        if pid==RESERVE:return t('公共余额','Common')
        if pid==REFUND:return t('回拨返还','Refunds')
        return no
    a=head('项目号|项目名称|归属本金|分摊前余额|分摊费用|毛额|已计提|应计提',
           'Project|Name|Attributed|Pre-cost|Shared costs|Gross|Booked|Target')
    names={}
    for p in d['pools']:
        code=label(p['id'],p['number'])
        names[p['id']]=code
        a.append((code,p['name'] if code==p['number'] else code,*[unit(p[k]) for k in ('allocated','raw','expense','gross','provision','target')]))
    b=head('项目号|合同号|归属实缴|模拟毛额|优先|已计提|应计提|净权益|获分 Carry|含获分合计',
           'Project|Interest|Paid in|Gross|Pref.|Booked|Target|Net NAV|GP Carry|Incl. GP')
    c=head('项目号|合同号|条款号|来源|GP|账面 GP|优先率|首档|追补率|计息|日计数',
           'Project|Interest|Terms|Scope|GP|Booked GP|Hurdle|Base rate|Catch-up|Accrual|Basis')
    e=head('项目号|合同号|依据|档次|起点|比例|历次基数（分）|本次基数（分）|本档分成',
           'Project|Interest|Metric|Tier|From|Rate|Prior (fen)|Base (fen)|Carry')
    for pos in d['positions']:
        code=names[pos['project']]
        b.append((code,pos['code'],*[unit(pos[k]) for k in ('paid','gross','preferred','booked','carry','net','carryIn','due')]))
        term=pos['basis']
        if not term:continue
        c.append((code,pos['code'],pos['contract'],t('项目','Deal') if pos['override'] else t('基金','Fund'),
                  pos['gp'],pos['bookedGP'],pct(term['hurdle']),pct(term['carry']),pct(term['catchup']),
                  term.get('interestMode','simple'),term.get('dayCount','ACT365')))
        metric=term.get('tierMetric','').upper()
        used={r['index']:r for r in pos['bands']}
        for i,band in enumerate([dict(at=0,rate=term['carry'])]+term.get('tiers',[])):
            start=t('剩余','Residual') if not i else (f"{band['at']/10000:g}x" if metric=='MOIC' else pct(band['at']))
            r=used.get(i,{})
            if not metric and pos['carry'] is not None:
                r=dict(exactBase=pos['residual'],carry=pos['carry']-pos['catchup'])
            e.append((code,pos['code'],metric or t('单档','Flat'),i+1,start,pct(band['rate']),
                      basis(r.get('exactPrior')),basis(r.get('exactBase',0 if pos['carry'] is not None else None)),
                      unit(r.get('carry',0) if pos['carry'] is not None else None)))
    f=head('凭证号|日期|业务编号|项目号|合同号|GP|调整前|本次变动|调整后',
           'Journal|Date|Source|Project|Interest|GP|Before|Movement|After')
    for r in d['movements']:
        f.append(('JE-%06d'%r['seq'],r['day'],r['source'],names[r['project']],r['code'],r['gp'],
                  unit(r['prior']),unit(r['delta']),unit(r['target'])))
    return dict(zip(SHEETS,(a,b,c,e,f)))
