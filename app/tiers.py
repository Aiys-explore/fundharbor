"""Gross marginal distribution schedules, separated from the first catch-up layer."""
import json,re
from datetime import date
from decimal import Decimal,localcontext,ROUND_HALF_UP
from core import require

def pairs(items):
    result=dict(items)
    require(len(result)==len(items),'Duplicate field / 条款或分摊含重复字段')
    return result

def array(value,limit):
    try:rows=json.loads(value,object_pairs_hook=pairs)
    except (ValueError,TypeError,RecursionError):
        rows=None
    require(type(rows)==list and 1<=len(rows)<=limit and all(type(r)==dict for r in rows),
            'Invalid rows / 请检查明细行及数量')
    return rows

def scaled(value,decimals):
    require(type(value)==str and re.fullmatch(r'[0-9]{1,5}(?:\.[0-9]{1,'+str(decimals)+'})?',value),
            'Invalid tier input / 档位仅接受有限位数的非负小数')
    return int(Decimal(value)*(10**decimals))

def parse(d):
    if 'tierMetric' not in d and 'tiers' not in d:return {}
    metric=d.get('tierMetric')
    require(metric in ('moic','irr'),'Choose a tier measure / 请选择分档依据')
    moic=metric=='moic'
    prev=10000 if moic else 0
    result=[]
    for r in array(d.get('tiers'),6):
        require(set(r)=={'at','rate'},'Invalid tier / 每档须有门槛及费率')
        at=scaled(r['at'],4 if moic else 2)
        rate=scaled(r['rate'],2)
        require(prev<at<=(100000000 if moic else 100000) and rate<10000,
                'Check ascending tiers / 门槛须严格递增，倍数大于 1，年化门槛大于 0，费率小于 100%')
        result.append(dict(at=at,rate=rate))
        prev=at
    return dict(tierMetric=metric,tiers=result)

def boundaries(a,t,asof):
    """XNPV(r)=0 solved for the additional current gross distribution. Dates are ACT/365."""
    prior=a.get('grossHistory',[])
    total=sum(n for _,n in prior)
    if t['tierMetric']=='moic':
        # Fixed point in 1/10000 of a minor unit. Round fees, never the contractual breakpoint.
        return [a['paid']*r['at'] for r in t['tiers']]
    flows=[(m['day'],m['investment']+m['fee']) for m in a['funding']]+[(dt,-n) for dt,n in prior]
    now=date.fromisoformat(asof)
    result=[]
    with localcontext() as ctx:
        ctx.prec=60
        spans=[(Decimal((now-date.fromisoformat(dt)).days)/365,n) for dt,n in flows if n]
        for item in t['tiers']:
            factor=Decimal(1)+Decimal(item['at'])/10000
            remaining=sum((n*factor**days for days,n in spans),Decimal())
            # Keep the same sub-cent precision as MOIC, including a half-cent IRR hurdle.
            limit=max(0,int((remaining*10000).to_integral_value(rounding=ROUND_HALF_UP)))
            threshold=total*10000+limit
            require(not result or threshold>=result[-1],
                    'Crossing IRR thresholds / 现金流导致年化门槛交叉，请复核分配条件',409)
            result.append(threshold)
    return result

def calculate(a,t,asof,gross,residue):
    thresholds=boundaries(a,t,asof)
    history=sum(n for _,n in a.get('grossHistory',[]))
    start=(history+gross-residue)*10000
    end=(history+gross)*10000
    def exact(n):
        return str(n//10000) if not n%10000 else (str(n//10000)+'.'+str(n%10000).zfill(4).rstrip('0'))
    def units(n):return (n+5000)//10000
    rows=[]
    used=a.get('bandsUsed',[])
    for i,rate in enumerate([t['carry']]+[r['rate'] for r in t['tiers']]):
        lo=max(start,thresholds[i-1] if i else 0)
        hi=min(end,thresholds[i]) if i<len(thresholds) else end
        if hi<=lo:continue
        base=hi-lo
        prior=used[i] if i<len(used) else 0
        accrued=lambda n:(n*rate+50000000)//100000000
        amount=accrued(prior+base)-accrued(prior)
        rows.append({'index':i,'rate':rate,'from':units(lo),'through':units(hi),'base':units(hi)-units(lo),
                     'prior':units(prior),'carry':amount,'exactBase':exact(base),'exactPrior':exact(prior)})
    require(sum(r['base'] for r in rows)==residue,'Tier split failed / 分档基数未勾稽',409)
    return dict(bands=rows,tierMetric=t['tierMetric'],tiers=t['tiers'],priorGross=history)

def remember(a,r,dt):
    a.setdefault('grossHistory',[]).append((dt,r['gross']))
    a['residualDistributed']=a.get('residualDistributed',0)+r.get('residual',0)
    a['residualCharged']=a.get('residualCharged',0)+r.get('carry',0)-r.get('catchup',0)
    used=a.setdefault('bandsUsed',[])
    for band in r.get('bands',[]):
        i=band['index']
        while len(used)<=i:used.append(0)
        used[i]+=int(Decimal(band.get('exactBase',band['base']))*10000)
