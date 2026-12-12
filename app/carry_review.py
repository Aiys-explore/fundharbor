"""Non-posting deal-to-whole comparison. Gross entitlement, GP cash and reserves are distinct."""
from collections import defaultdict
from decimal import Decimal
from core import Error,require
import deals
from performance import waterfall

MONEY=('whole','declared','residual','projected','refunded','excess','paid','paidRisk','held','heldRisk')
def total(rows,key):
    if any(x[key] is None for x in rows):return None
    return sum(x[key] for x in rows)

def simulate(owner,history,remaining,end,labels):
    """Replay actual dated gross awards to this LP under the baseline fund contract."""
    a=deals.person(owner)
    policy=a['terms'] or {}
    gp=policy.get('gp')
    require(gp and gp in labels,'Whole-fund agreement missing / 缺少整基金 LP 对应合同或 GP',409)
    require(remaining>=0,'Unallocated loss / 该户模拟清算余额为负，请先核对亏损归属',409)
    g=dict(id=gp,kind='GP',name=labels[gp],code=labels[gp],paid=0)
    links=[]
    for dt,number,n in [*history,(end,'Residual',remaining)]:
        if n==0:continue
        require(n>0,'Negative gross distribution / 毛分配为负，须人工复核',409)
        a['funding']=[x for x in owner['funding'] if x['day']<=dt]
        a['paidInvestment']=sum(x['investment'] for x in a['funding'])
        a['paidFees']=sum(x['fee'] for x in a['funding'])
        a['paid']=a['paidInvestment']+a['paidFees']
        require(a['paid']>0 and a['paidInvestment']>=a['returnedInvestment'] and a['paidFees']>=a['returnedFees'],
                'Unfunded prior award / 实缴不足以重放该户历史分配',409)
        r=next(x for x in waterfall([a,g],n,dt) if x['interest']==a['id'])
        deals.distribute(a,r,dt)
        links.append(dict(day=dt,batch=number,code=a['code'],gp=labels[gp],funded=a['paid'],
                     **{k:r[k] for k in ('gross','principal','preferred','catchup','residual','carry')}))
    return links

def evaluate(db,f,s,items):
    """Incomplete evidence disables comparisons instead of substituting zero for an unknown."""
    result=dict(asof=s['asof'],rows=[],trace=[],totals=None,issues=[])
    try:
        from fx_control import valuation_evidence
        valuation_evidence(db,f,items,s['asof'])
        run(s,items,result)
    except Error as e:
        result.update(rows=[],trace=[],totals=None)
        result['issues'].append(str(e))
    return result

def run(s,items,out):
    require(s['navBridge'].get('estimatedCarry') is not None,'Need current marks and terms / 请先补齐估值、条款及出资归属',409)
    gross=defaultdict(int);future=defaultdict(int)
    for row in deals.estimate(s):
        # Paid clawbacks held for LPs are not a new investment distribution.
        if row['project']==deals.REFUND:continue
        gross[row['interest']]+=row['gross']
        future[row['interest']]+=row['carry']
    history=defaultdict(list);gp_by_lp=defaultdict(set)
    actual=defaultdict(int);returns=defaultdict(int);paid=defaultdict(int);held=defaultdict(int)
    uncertain=set()
    recovered=defaultdict(int)
    for a in items:
        if a.get('kind')!='op' or not a.get('posted'):continue
        v=a['payload']
        if v['type']=='clawback' and v['day']<=s['asof']:
            for piece in v.get('refunds',[]):
                recovered[v['data']['distribution'],piece['interest']]+=piece['amount']
    for b in s['distributions']:
        if b.get('project')==deals.REFUND:continue
        by={r['interest']:r for r in b['rows']}
        sources=defaultdict(list)
        for r in by.values():
            if r['carry']:sources[r['gp']].append(r)
        for recipient,charged in sources.items():
            g=by[recipient]
            require(sum(x['carry'] for x in charged)==g['carryIn'],'GP allocation mismatch / GP 获配来源不完整',409)
            for x in charged:
                k=x['interest']
                n=recovered[b['id'],k]
                returns[k]+=n+x.get('transferred',0)
                held[k]+=x.get('sourceHeld',0)
                if 'fundedCarry' in x:
                    paid[k]+=x['fundedCarry']-x['refundPaid']
                elif not g['recoverable']:continue
                elif not g['carryRemaining']:paid[k]+=x['carry']-n
                elif len(charged)==1:paid[k]+=g['recoverable']
                else:uncertain.add(k)
        for r in by.values():
            k=r['interest']
            history[k].append((b['day'],b['number'],r['gross']))
            if r['carry']:gp_by_lp[k].add(r['gp'])
            actual[k]+=r['carry']
    labels={a['id']:a['code'] for a in s['people']}
    for owner in s['people']:
        if owner['kind']!='LP' or not owner['paid']:continue
        k=owner['id']
        links=simulate(owner,history[k],gross[k],s['asof'],labels)
        out['trace'].extend(links)
        cap=sum(r['carry'] for r in links)
        net=actual[k]-returns[k]
        require(0<=held[k]<=net and 0<=paid[k]<=net-held[k],
                'Incorrect settlement evidence / GP 实付、留存或累计回拨无法勾稽',409)
        delta=max(0,net-cap)
        recipient=owner['terms']['gp']
        mixed=bool(gp_by_lp[k]-{recipient})
        if mixed:uncertain.add(k)
        cash=None if k in uncertain else paid[k]
        out['rows'].append(dict(id=k,code=owner['code'],fundGP=labels[recipient],gp=sorted(labels[i] for i in gp_by_lp[k]),
            whole=cap,declared=actual[k],residual=future[k],projected=net+future[k],refunded=returns[k],
            excess=delta,paid=cash,paidRisk=None if cash is None else max(0,cash-cap),
            held=held[k],heldRisk=min(delta,held[k]),mixed=mixed))
    require(out['rows'],'Missing LPs / 缺少实缴 LP',409)
    if uncertain:out['issues'].append('Partial shared payment or GP mismatch. Verify attribution. / 多户部分付款或 GP 不一致，须补核受益归属。')
    out['totals']={key:total(out['rows'],key) for key in MONEY}
    require(out['totals']['residual']==s['navBridge']['estimatedCarry'],'Accrual mismatch / 剩余计提金额不符',409)
    if not uncertain:
        require(out['totals']['paid']==sum(x['carryPaid'] for x in s['people']),
                'Cash attribution mismatch / 付款来源未与 GP 实收勾稽',409)

def add_sheets(w,review):
    from ledger import append
    def yuan(x):return Decimal(x)/100 if x is not None else None
    summary=w.create_sheet('Carry review')
    append(summary,['LP','Fund GP','Deal GP','Whole-fund scenario','Declared','Remaining target',
                    'Deal scenario net','Returned or redirected','Declared excess','GP paid net',
                    'Paid above scenario','Held','Held within excess'])
    for x in review['rows']:
        append(summary,[x['code'],x['fundGP'],', '.join(x['gp']),*[yuan(x[k]) for k in MONEY]])
    if review['totals']:append(summary,['Total','','',*[yuan(review['totals'][k]) for k in MONEY]])
    detail=w.create_sheet('Whole fund replay')
    append(detail,['LP','GP','Day','Gross source','Paid-in','Gross','Capital','Preference','Catch-up','Residual base','Carry'])
    for x in review['trace']:
        append(detail,[x['code'],x['gp'],x['day'],x['batch'],*[yuan(x[k]) for k in
                      ('funded','gross','principal','preferred','catchup','residual','carry')]])
    note=w.create_sheet('Review basis')
    for row in [('As of',review['asof']),('Unit','CNY. Empty amounts require evidence.'),
                ('Case','Hypothetical liquidation. No automatic claim or posting.'),
                ('Whole fund','Replay each LP gross award on its declaration date, then remaining gross at cutoff.'),
                ('Fees','Fund contract at cutoff. No tax gross-up, interest or statutory caps.'),
                ('Returns','Recovered GP cash and reserves directed to LPs reduce declared Carry.'),
                ('Excess','Positive net declared less whole-fund scenario per LP. No LP offsets.'),
                ('Paid risk','Positive paid Carry net of recoveries less scenario per LP, only if attributable.'),
                ('Held within excess','First compare held cash with declared excess. Not a payment instruction.')]:
        append(note,row)
    for issue in review['issues']:append(note,['Review',issue])
