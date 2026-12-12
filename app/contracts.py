"""Contract-level recognition rules. Amounts never pass through floating point."""
from calendar import isleap
from datetime import date
from decimal import Decimal, ROUND_HALF_UP, localcontext
from fractions import Fraction
from core import require

ORDERS=('pro_rata','fee_first','investment_first')
DAYS=('ACT365','ACT360','ACTACT')

def option(d,k,allowed,default):
    value=d.get(k,default)
    require(value in allowed, 'Invalid contract option / 无效合同选项 '+k)
    return value

def policy(d):
    return dict(returnFees=option(d,'returnFees',('yes','no'),'yes'),
                prefFees=option(d,'prefFees',('yes','no'),'yes'),
                repayOrder=option(d,'repayOrder',ORDERS,'pro_rata'),
                dayCount=option(d,'dayCount',DAYS,'ACT365'),
                interestMode=option(d,'interestMode',('simple','compound'),'simple'))

def rounded(n):
    return (n.numerator*2+n.denominator)//(n.denominator*2)

def fraction(start,end,convention):
    """Start included, end excluded. ACT/ACT splits at calendar year boundaries."""
    a=date.fromisoformat(start)
    b=date.fromisoformat(end)
    require(b>=a,'Check dates / 计息结束早于起始')
    if convention in ('ACT365','ACT360'):
        return Fraction((b-a).days,365 if convention=='ACT365' else 360)
    require(convention=='ACTACT','Check day count / 请核对计日基础')
    result=Fraction()
    while a<b:
        nxt=min(b,date(a.year+1,1,1))
        result+=Fraction((nxt-a).days,366 if isleap(a.year) else 365)
        a=nxt
    return result

def apportioned(n,investment,fees,order):
    """Cumulative split, so partial payment, final cent and reversal agree."""
    require(0<=n<=investment+fees and min(investment,fees)>=0,
            'Invalid contribution balance / 实缴与用途金额不符',409)
    if order=='investment_first':inv=min(investment,n)
    elif order=='fee_first':inv=max(0,n-fees)
    elif order=='pro_rata':inv=rounded(Fraction(n*investment,investment+fees)) if n else 0
    else:require(False,'Unknown priority / 无效用途顺序')
    return inv,n-inv

def allocations(rows,asof):
    calls={(a['id'],r['interest']):r for a in rows if a['kind']=='capital' and a['status']=='approved'
           for r in a['payload']['rows']}
    totals={}
    result={}
    entries=sorted((a for a in rows if a['posted'] and a['payload']['day']<=asof and
                    (a['kind']=='journal' or a['payload'].get('original') and a['payload'].get('interest'))),
                   key=lambda a:(a['payload']['day'],a['posted']))
    days={a['id']:a['payload']['day'] for a in entries}
    neutral={a['payload']['original'] for a in entries if a['payload'].get('original')
             and days.get(a['payload']['original'])==a['payload']['day']}
    # Use net day-end capacity. Same-day round-trips retain both audit legs but no exposure.
    entries.sort(key=lambda a:(a['payload']['day'],not bool(a['payload'].get('original')),a['posted']))
    for a in entries:
        v=a['payload']
        key=(v['capital'],v['interest'])
        line=calls[key]
        old=totals.get(key,0)
        move=v['amount']*(-1 if v.get('original') else 1)
        order=line.get('paymentOrder','pro_rata')
        if a['id'] in neutral or v.get('original') in neutral:
            amount=apportioned(abs(move),line['investment'],line['fee'],order)[0]*(1 if move>0 else -1)
            result[a['id']]=dict(day=v['day'],investment=amount,fee=move-amount,order=order,
                                 call=v['call'],number=a['number'],interest=v['interest'])
            continue
        before=apportioned(old,line['investment'],line['fee'],order)[0]
        after=apportioned(old+move,line['investment'],line['fee'],order)[0]
        totals[key]=old+move
        result[a['id']]=dict(day=v['day'],investment=after-before,fee=move-after+before,order=order,
                             call=v['call'],number=a['number'],interest=v['interest'])
    return result

def record_return(a,r,dt):
    if 'gross' in r:
        from tiers import remember
        remember(a,r,dt)
    inv=r.get('principalInvestment')
    if inv is None:
        # Legacy distributions had a single principal line. Apply the cumulative
        # allocation over the funding actually received on the declaration date.
        inv0=sum(x['investment'] for x in a['funding'] if x['day']<=dt)-a['returnedInvestment']
        fee0=sum(x['fee'] for x in a['funding'] if x['day']<=dt)-a['returnedFees']
        inv=apportioned(r['principal'],inv0,fee0,'pro_rata')[0]
    a['returnedInvestment']+=inv
    a['returnedFees']+=r['principal']-inv
    a['returnHistory'].append(dict(day=dt,preferred=r['preferred'],reduction=r.get('prefReduction',r['principal'])))

def preferred(a,t,asof):
    """Total earned to date, including amounts already distributed."""
    cnt=t.get('dayCount','ACT365')
    if 'funding' not in a:
        return rounded(sum((amt*fraction(d,asof,cnt)*t['hurdle']/10000 for d,amt in a['basis']),Fraction()))
    changes={}
    for r in a['funding']:
        b=changes.setdefault(r['day'],[0,0])
        b[0]+=r['investment']+(r['fee'] if t.get('prefFees','yes')=='yes' else 0)
    for r in a['returnHistory']:
        b=changes.setdefault(r['day'],[0,0])
        b[0]-=r['reduction']
        b[1]+=r['preferred']
    changes.setdefault(asof,[0,0])
    last=min(changes)
    basis=0
    interest=Fraction()
    paid=0
    compound=t.get('interestMode')=='compound'
    with localcontext() as ctx:
        ctx.prec=42
        if compound:interest=Decimal(0)
        for dt,(diff,distribution) in sorted(changes.items()):
            span=fraction(last,dt,cnt)
            if compound:
                growth=(1+Decimal(t['hurdle'])/10000)**(Decimal(span.numerator)/span.denominator)-1
                interest+=(basis+max(interest-paid,0))*growth
            else:
                interest+=basis*t['hurdle']*span/10000
            basis+=diff
            require(basis>=0,'Negative preference base / 优先收益基数为负',409)
            paid+=distribution
            last=dt
        return int(interest.to_integral_value(rounding=ROUND_HALF_UP)) if compound else rounded(interest)

def layers(a,t,gross,asof):
    inv=a.get('paidInvestment',a['paid'])-a.get('returnedInvestment',a['returned'])
    fees=a.get('paidFees',0)-a.get('returnedFees',0)
    can_return=t.get('returnFees','yes')=='yes'
    earns=t.get('prefFees','yes')=='yes'
    capital=inv+(fees if can_return else 0)
    paid=min(capital,gross)
    i,f=apportioned(paid,inv,fees if can_return else 0,t.get('repayOrder','pro_rata'))
    # When fees earn a return but are nonreturnable, their notional rolls off
    # proportionally with outstanding investment principal.
    pref_base=inv+(fees if earns else 0)
    reduction=i+(f if earns else 0)
    if earns and not can_return:
        remaining=a.get('paidFees',0)-sum(h['reduction'] for h in a.get('returnHistory',[]))+a.get('returnedInvestment',0)
        pref_base=inv+remaining
        if inv:reduction+=rounded(Fraction(remaining*i,inv))
    return dict(paidInvestment=a.get('paidInvestment',a['paid']),paidFees=a.get('paidFees',0),
                principalInvestment=i,principalFees=f,prefBase=pref_base,prefReduction=reduction,
                basis=capital,principal=paid,accrued=preferred(a,t,asof),policy=policy(t))

def next_quarter(start):
    a=date.fromisoformat(start)
    require(a.month in (1,4,7,10) and a.day==1,'Invalid quarter / 季度起点无效')
    return date(a.year+(a.month==10),1 if a.month==10 else a.month+3,1).isoformat()

def fee_rule(d,rate):
    require(0<=rate<=10000,'Fee rate out of range / 管理费率须在 0% 至 100% 之间')
    return dict(rate=rate,base=option(d,'base',('commitment','invested','unfunded'),'commitment'),
                dayCount=option(d,'dayCount',(*DAYS,'QUARTER'),'QUARTER'),
                paymentOrder=option(d,'paymentOrder',ORDERS,'pro_rata'))

def rules_index(entries):
    policies={}
    for item in entries:
        value=item['payload']
        if item['kind']=='op' and item['status']=='approved' and value['type']=='fee_rule':
            policies.setdefault(value['data']['interest'],[]).append(dict(value['rule'],id=item['id'],
                day=value['day'],number=item['number'],ref=value['data']['ref']))
    for group in policies.values():group.sort(key=lambda v:v['day'])
    return policies

def rule_at(contract,group,at):
    return next((r for r in reversed(group) if r['day']<=at),
        dict(id=contract['interest'],number=contract['code'],rate=contract['rate'],day=contract['effective'],
             dayCount='QUARTER',base='commitment',paymentOrder='pro_rata',ref=contract['clause']))

def fee_schedule(contract,group,receipts,start,stop):
    """Intervals have inclusive start and exclusive stop. Round each rate segment once."""
    from datetime import timedelta
    first=max(start,contract['effective'])
    if first>=stop:return []
    boundaries={first,stop}
    boundaries.update(r['day'] for r in group if first<r['day']<stop)
    moves=[r for r in receipts if r['interest']==contract['interest'] and r['investment']]
    net={}
    for r in moves:net[r['day']]=net.get(r['day'],0)+r['investment']
    boundaries.update(d for d,n in net.items() if n and first<d<stop and rule_at(contract,group,d)['base']!='commitment')
    cuts=sorted(boundaries)
    parts=[]
    for a,b in zip(cuts,cuts[1:]):
        rule=rule_at(contract,group,a)
        funded=sum(r['investment'] for r in moves if r['day']<=a)
        base={'commitment':contract['commit'],'invested':funded,'unfunded':contract['commit']-funded}[rule['base']]
        days=(date.fromisoformat(b)-date.fromisoformat(a)).days
        span=Fraction(days,4*(date.fromisoformat(stop)-date.fromisoformat(start)).days) if rule['dayCount']=='QUARTER' else fraction(a,b,rule['dayCount'])
        charge=rounded(base*rule['rate']*span/10000)
        parts.append(dict(start=a,end=(date.fromisoformat(b)-timedelta(days=1)).isoformat(),days=days,
            principal=base,amount=charge,rate=rule['rate'],dayCount=rule['dayCount'],base=rule['base'],
            rule=rule['id'],number=rule['number'],ref=rule['ref']))
    return parts
