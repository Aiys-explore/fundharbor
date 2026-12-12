"""Contractual GP holdbacks. Releasing a reserve never moves cash."""
from core import require
from flow import money,day
from performance import rounded,split

ACCOUNT='应付业绩报酬留存'

def terms(d):
    if not d.get('holdPct') and not d.get('releaseAfter'):return {}
    rate=money(d.get('holdPct','0'))
    if not rate and not d.get('releaseAfter'):return {}
    after=day(d.get('releaseAfter'))
    require(0<rate<=10000 and d['day']<=after and after[:4]<='2099',
            'Check holdback percentage and release date / 留存比例须在 0 到 100% 之间，解付日不得早于合同生效')
    return dict(holdPct=rate,releaseAfter=after)

def index(rows):
    return {r['interest']:r for r in rows}

def declare(s,v):
    people=s['people']
    if 'project' in v:people=next(p['people'] for p in s['pools'] if p['id']==v['project'])
    by_id={p['id']:p for p in people}
    by=index(v['rows'])
    held=0
    for row in v['rows']:
        if not row['carry']:continue
        a=by_id[row['interest']]
        terms=a.get('terms') or {}
        rate=terms.get('holdPct')
        if not rate:continue
        # Partition each LP's earned carry at cumulative precision. A split declaration
        # cannot turn a half-cent into two separate one-cent retentions.
        prior=sum(r['carry'] for b in s['distributions'] if b.get('project')==v.get('project')
                  for r in b['rows'] if r['interest']==row['interest'] and r.get('terms')==row.get('terms'))
        amount=rounded((prior+row['carry'])*rate,10000)-rounded(prior*rate,10000)
        require(0<=amount<=row['carry'],'Retention exceeds carry / 留存金额超过当次计提',409)
        row.update(holdPct=rate,heldFrom=amount,releaseAfter=terms['releaseAfter'])
        gp=by[row['gp']]
        gp['carryHeld']=gp.get('carryHeld',0)+amount
        held+=amount
    if held:
        v.update(carryHeld=held,distributable=v['amount']-held)
        require(sum(r.get('carryHeld',0) for r in v['rows'])==held and
                all(r['carryIn']>=r.get('carryHeld',0) for r in v['rows']),
                'Incomplete allocation / 留存归属不平',409)
    return held

def initial(v,b):
    if not v.get('carryHeld'):return
    b['carryHeld']=b['heldBalance']=v['carryHeld']
    for r in b['rows']:
        r.update(retained=r.get('carryHeld',0),sourceHeld=r.get('heldFrom',0),fundedCarry=0,refundPaid=0)
        r['payableNow']=r['remaining']-r['retained']

def apply(batch,v):
    if 'heldBalance' not in batch:return
    by=index(batch['rows'])
    n=v['amount']
    if v['type'] in ('hold_release','hold_return'):
        lp=by[v['data']['interest']]
        gp=by[lp['gp']]
        lp['sourceHeld']-=n
        gp['retained']-=n
        batch['heldBalance']-=n
        if v['type']=='hold_return':
            # Transfer the named payable without changing the original declaration.
            lp['transferred']=lp.get('transferred',0)+n
            lp['remaining']+=n
            gp['redirected']=gp.get('redirected',0)+n
            gp['remaining']-=n
            gp['carryRemaining']-=n
        require(min(lp['sourceHeld'],gp['retained'],batch['heldBalance'])>=0,'Holdback underflow / 留存不可为负',409)
    for piece in v.get('carrySources',[]):
        by[piece['interest']]['fundedCarry']+=piece['amount']
    for piece in v.get('refunds',[]):
        by[piece['interest']]['refundPaid']+=piece['amount']
    require(len(by)==len(batch['rows']) and sum(r['remaining'] for r in by.values())==batch['remaining'],
            'Payable total mismatch / 各户应付余额与分配批次不符',409)
    # Reconcile the named recipient on every replay, even when aggregate debits and credits agree.
    trace={}
    for src in by.values():
        if not (src['carry'] or src.get('transferred')):continue
        gp=src.get('gp')
        require(gp in by,'Missing GP / 留存缺少受益 GP',409)
        balances=trace.setdefault(gp,dict(retained=0,redirected=0,recoverable=0,carryRemaining=0))
        moved=src.get('transferred',0)
        balances['retained']+=src['sourceHeld']
        balances['redirected']+=moved
        balances['recoverable']+=src['fundedCarry']-src['refundPaid']
        balances['carryRemaining']+=src['carry']-moved-src['fundedCarry']
    for k,r in by.items():
        require(all(r.get(key,0)==trace.get(k,{}).get(key,0)
                    for key in ('retained','redirected','recoverable','carryRemaining')),
                'GP balance mismatch / GP 余额与分户留存、转付或实收记录不符',409)
        require(0<=r['retained']<=r['carryRemaining']<=r['remaining'] and
                0<=r['refundPaid']<=r['fundedCarry']<=r['carry']-r['sourceHeld']-r.get('transferred',0),
                'Holdback allocation mismatch / 留存来源与已付金额不一致',409)
        r['payableNow']=r['remaining']-r['retained']
    require(sum(r['retained'] for r in by.values())==sum(r['sourceHeld'] for r in by.values())==batch['heldBalance'],
            'Holdback balance mismatch / LP 来源金额与 GP 留存不符',409)

def sources(batch,gp,n,refund=False):
    eligible=[x for x in batch['rows'] if x.get('gp')==gp and x.get('carry')]
    if refund:
        caps=[x['fundedCarry']-x['refundPaid'] for x in eligible]
    else:caps=[x['carry']-x['sourceHeld']-x.get('transferred',0)-x['fundedCarry'] for x in eligible]
    require(0<n<=sum(caps) and min(caps,default=0)>=0,'Unfunded Carry / 各户已解付或实付金额不足',409)
    return [dict(interest=r['interest'],code=r['code'],amount=m)
            for r,m in zip(eligible,split(n,caps)) if m]

def ordered(batch,dt,active):
    require(not any(x['type'] in ('hold_release','hold_return','payout','clawback') and
                    x['data']['distribution']==batch['id'] and x['day']>dt for x in active),
            'Later settlement / 该留存批次有后续解付、付款或回拨，请按入账日期处理',409)

def release(s,v,active,debit,lookup):
    d=v['data'];dt=v['day']
    b=lookup(s['distributions'],d.get('distribution'))
    ordered(b,dt,active)
    source=index(b['rows']).get(d.get('interest'))
    require(source and source.get('sourceHeld'),'No eligible provision / 该户没有可解付的留存',409)
    require(not d.get('bank') and dt>=source['releaseAfter'],
            'No cash entry. Check earliest release date / 解付不涉及现金，且须达到约定日期',409)
    n=money(d.get('amount'),True)
    require(n<=source['sourceHeld'],'Above retained amount / 超过该投资人的留存余额',409)
    gp=lookup(s['people'],source['gp'])
    redirect=v['type']=='hold_return'
    recipient=lookup(s['people'],source['interest']) if redirect else gp
    require(recipient['status']=='admitted','Check recipient KYC / 请先确认受益人准入',409)
    if redirect:require(recipient['kind']=='LP','LP required / 需指定留存来源 LP',409)
    v.update(amount=n,beneficiary=recipient['id'],name=recipient['name'],code=recipient['code'],charged=source['code'],
             remaining=source['sourceHeld']-n,releaseAfter=source['releaseAfter'],terms=source.get('terms',''))
    if b.get('project'):v.update(project=b['project'],poolName=b['poolName'])
    if redirect:v.update(fromGP=gp['code'],batch=b['number'])
    debit(ACCOUNT,n);debit('应付投资人分配' if redirect else '应付业绩报酬',-n)

def balances(s):
    rows=[]
    for batch in s['distributions']:
        by=index(batch['rows'])
        for r in batch['rows']:
            if not r.get('heldFrom'):continue
            rows.append(dict(number=batch['number'],day=batch['day'],project=batch.get('poolName',''),
                             lp=r['code'],gp=by[r['gp']]['code'],held=r['heldFrom'],outstanding=r['sourceHeld'],
                             released=r['heldFrom']-r['sourceHeld']-r.get('transferred',0),
                             transferred=r.get('transferred',0),earliest=r['releaseAfter'],
                             ready=s['asof']>=r['releaseAfter'] and r['sourceHeld']>0))
    if rows:return dict(rows=rows,total=sum(x['outstanding'] for x in rows))

def table(s,t,unit):
    return [(t('批次','Batch'),t('决议日','Declared'),'LP','GP',t('原留存','Retained'),
             t('累计解付','Released'),t('未解付','Outstanding'),t('最早解付','Earliest release'),t('项目','Project'),t('转付 LP','To LP'))]+[
        (x['number'],x['day'],x['lp'],x['gp'],unit(x['held']),unit(x['released']),unit(x['outstanding']),
         x['earliest'],x['project'],unit(x['transferred'])) for x in s['retention']['rows']]
