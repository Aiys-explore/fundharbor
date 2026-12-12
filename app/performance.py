"""CNY minor units. ACT/365, explicit signed flows, no implied valuation."""
from collections import defaultdict
from datetime import date
from math import exp, expm1, fsum
from core import require

def days(a,b):
    return (date.fromisoformat(b)-date.fromisoformat(a)).days

def rounded(x,d):
    return (2*x+d)//(2*d)

def split(n,weights):
    if not weights:return []
    total=sum(weights)
    require(total>0,'No funded interests / 无已出资份额')
    pairs=[divmod(n*w,total) for w in weights]
    left=n-sum(x for x,_ in pairs)
    extra=set(sorted(range(len(weights)),key=lambda i:-pairs[i][1])[:left])
    return [x+int(i in extra) for i,(x,_) in enumerate(pairs)]

def xirr(flows):
    """Find all roots in log(1+r) in [-18,18], isolating extrema recursively."""
    cash=defaultdict(int)
    for d,n in flows:cash[d]+=n
    data=[(d,n) for d,n in sorted(cash.items()) if n]
    def out(s,x=None):return dict(status=s,rate=x)
    if not data:return out('indeterminate')
    if len({n>0 for d,n in data})<2:return out('no_sign_change')
    terms=[(days(data[0][0],d)/365,n) for d,n in data]
    def solve(terms,depth):
        if len(terms)<2:return []
        changes=sum(a*b<0 for (_,a),(_,b) in zip(terms,terms[1:]))
        if not changes:return []
        if depth>80:raise ArithmeticError()
        base=terms[0][0]
        scale=max(abs(n) for t,n in terms)
        terms=[(t-base,n/scale) for t,n in terms]
        def val(x):
            edge=0 if x>=0 else terms[-1][0]
            vals=[n*exp((edge-t)*x) for t,n in terms]
            return fsum(vals)/(fsum(map(abs,vals)) or 1)
        # With one sign change there is at most one positive discount factor.
        mid=solve([(t,-t*n) for t,n in terms[1:]],depth+1) if changes>1 else []
        grid=[-18,*mid,18]
        values=[val(x) for x in grid]
        roots=[]
        for i,(x,f) in enumerate(zip(grid,values)):
            if abs(f)<1e-12:roots.append(x)
            if not i or abs(f)<1e-12 or abs(values[i-1])<1e-12 or f*values[i-1]>=0:continue
            a,b=grid[i-1],x
            for _ in range(90):
                m=(a+b)/2
                if val(m)*f>0:b=m
                else:a=m
            roots.append((a+b)/2)
        return sorted(roots)
    try:roots=solve(terms,0)
    except ArithmeticError:return out('unresolved')
    if not roots:return out('no_root_in_range')
    if len(roots)>1:return dict(out('multiple'),roots=[expm1(x) for x in roots])
    return out('ok',expm1(roots[0]))

def waterfall(people,pool,day):
    """Whole fund. Gross entitlement is weighted by cumulative funded capital.
    A return of capital stops future simple preference on the amount returned.
    Paid preference and catch-up from earlier declarations survive partial rounds.
    """
    owners=[a for a in people if a['paid']>0]
    require(owners,'No funded interests / 无已出资份额')
    parts=split(pool,[a['paid'] for a in owners])
    rows={}
    for a in people:
        rows[a['id']]=dict(interest=a['id'],name=a['name'],code=a['code'],kind=a['kind'],
           gross=0,principal=0,preferred=0,catchup=0,residual=0,carry=0,carryIn=0,net=0,due=0)
    for a,gross in zip(owners,parts):
        t=a.get('terms')
        if a['kind']=='GP':t=dict(gp=a['id'],hurdle=0,carry=0,catchup=0)
        require(t and t['gp'] in rows,'Missing approved Carry terms / 缺少已核准的 Carry 条款')
        from contracts import layers
        base=layers(a,t,gross,day)
        principal=base['principal']
        accrued=base['accrued']
        pref=min(gross-principal,max(0,accrued-a['pref']))
        rest=gross-principal-pref
        c=t['carry']
        share=t['catchup']
        catch=0
        if c and share:
            # GP fraction of the catch-up layer. Solve for the target carried share.
            ceiling=rounded((a['pref']+pref)*c,share-c)
            layer=min(rest,max(0,ceiling-a['catchLayer']))
            catch=max(0,rounded((a['catchLayer']+layer)*share,10000)-a['caught'])
            require(catch<=layer,'Prior catch-up discrepancy / 既往追补尾差超过本次追补层，请复核',409)
        else:layer=0
        residue=rest-layer
        if t.get('tiers'):
            from tiers import calculate
            layers_info=calculate(a,t,day,gross,residue)
            rows[a['id']].update(layers_info)
            carry=catch+sum(x['carry'] for x in layers_info['bands'])
        else:
            amount=rounded((a.get('residualDistributed',0)+residue)*c,10000)
            carry=catch+max(0,amount-a.get('residualCharged',0))
        require(carry<=rest and carry<=gross,'Review prior rounding / 累计分成尾差超过可用收益，请复核分配金额',409)
        rows[a['id']].update(gross=gross,preferred=pref,catchup=catch,layer=layer,
            residual=residue,carry=carry,net=gross-carry,gp=t['gp'],hurdle=t['hurdle'],rate=c,catchRate=share,
            **base,priorPref=a['pref'],priorReturned=a['returned'],terms=a.get('termsId',''))
        rows[t['gp']]['carryIn']+=carry
    for r in rows.values():r['due']=r['net']+r['carryIn']
    result=[r for r in rows.values() if r['gross'] or r['carryIn']]
    require(sum(r['due'] for r in result)==pool,'Allocation mismatch / 分户合计不符')
    return result

def metric(name,kind,flows,nav,asof,key,reason=''):
    inc=sum(n for d,n,s in flows if n>0)
    cost=-sum(n for d,n,s in flows if n<0)
    full=sorted(flows+([(asof,nav,'NAV')] if nav else []))
    irr=xirr([(d,n) for d,n,s in full]) if nav is not None else dict(rate=None,status=reason or 'missing_value')
    return dict(name=name,scope=kind,id=key,flows=full,paid=cost,received=inc,nav=nav,irr=irr,
        dpi=inc/cost if cost else None,rvpi=nav/cost if cost and nav is not None else None,
        tvpi=(inc+nav)/cost if cost and nav is not None else None,
        moic=(inc+nav)/cost if cost and nav is not None else None)

def measures(s):
    asof=s['asof']
    result=[]
    missing=False
    assets=s['cash']+s['prepaid']-s['feesDue']-s['reserved']
    for p in s['projects']:
        nav=p['value']
        if nav is None:missing=True
        else:nav+=p['receivable'];assets+=nav
        result.append(metric(p['name'],'project',p['flows'],nav,asof,p['id']))
    bridge=s.get('navBridge')
    if bridge:
        missing=not bridge['complete']
        assets=bridge['gross'] if not missing else 0
    flows=[flow for a in s['people'] for flow in a['flows']]
    by={}
    reason='missing_value'
    if not missing and assets>=0 and any(a['paid'] for a in s['people']):
        from core import Error
        try:
            from deals import estimate_by_owner
            by={r['interest']:r for r in (estimate_by_owner(s) if bridge else waterfall(s['people'],assets,asof))}
        except Error:reason='missing_terms'
    elif assets<0:reason='negative_nav'
    for a in s['people']:
        val=by.get(a['id'],{}).get('net',0)+a['unpaid'] if by or (assets==0 and not missing) else None
        result.append(metric(a['name'],a['kind'],a['flows'],val,asof,a['id'],reason))
    if bridge:
        bridge['estimatedCarry']=sum(r['carry'] for r in by.values()) if by or not missing and assets==0 and not s.get('dealPolicy') else None
        bridge['net']=assets-bridge['estimatedCarry'] if bridge['estimatedCarry'] is not None else None
        bridge['adjustment']=bridge['estimatedCarry']-s['carryBalance'] if bridge['estimatedCarry'] is not None else None
    values=[r['nav'] for r in result if r['scope'] in ('LP','GP')]
    nav=sum(values) if values and None not in values else None
    result.insert(0,metric(s['fundName'],'fund',flows,nav,asof,'fund',reason))
    return result
