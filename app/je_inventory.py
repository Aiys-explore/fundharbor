"""Fund-currency cost continuity for native investment journals."""
from collections import defaultdict
from core import require,digest,encode

def guard_unscoped(current,candidate):
    """Direct desktop saves must pass the same economic test as period generation."""
    def saved(data):
        return {(r['book_id'],r['value']['key']):r['value'] for r in data['stores']['meta'] if r.get('key')=='inv.journal'}
    old=saved(current);new=saved(candidate)
    changed={k for k,v in new.items() if old.get(k)!=v}
    if not changed:return
    from history_copy import replay
    dates=[new[k]['date'] for k in changed]
    replayed=replay(candidate,min(dates),max(dates))
    exact={(b['id'],v['key']) for b in replayed['books'] for v in b['investment'] if v['match'] and v['lines']}
    require(changed<=exact,'Source replay failed / 新增投资分录与交易来源重算不符，请按期间重新生成',422)

def stock(v):
    p=v.get('position') or {}
    if p.get('kind') in ('BUY','SELL') or any(x.get('role')=='cost' for x in v['lines']):
        return (v['book'],p['asset']) if p else None

def order(index,keys):
    require(all(k in index for k in keys),'Unknown voucher / 底稿已变化',409)
    if not any(stock(index[k]) for k in keys):return keys
    rank={key:i for i,key in enumerate(index)}
    # The desk orders same-day investments by the source trade order, regardless of storage or clicks.
    def sequence(key):
        v=index[key]
        pos=v.get('position') or {}
        n=pos.get('order')
        if n is None:return (v['day'],0,rank[key],'')
        return (v['day'],1,int(n),str(pos.get('event','')).casefold())
    return sorted(keys,key=sequence)

def costs(source,posted):
    lines=posted['lines']
    chosen=[(r,lines[i]) for i,r in enumerate(source['lines']) if r.get('role')=='cost']
    require(len(chosen)<=1,'Cost legs require reconciliation / 请核对同笔多行成本',409)
    return chosen[0] if chosen else (None,None)

def entries(items):
    return {x['payload']['original'] for x in items if x['payload'].get('original') and
            x['status'] not in ('void','returned')}

def signature(rows):
    return digest(encode([[j['je']['key'],j['je']['evidence'],j['je']['rate'],j['lines']] for j in rows]).encode())

def carry_in(history,pair):
    from basis import opening
    item=opening(history,pair[0])
    if not item:return '',{},''
    ref=item['payload']['basis']
    pos=next((p for p in ref['holdings'] if p['asset']==pair[1]),{})
    return item['payload']['day'],pos,digest(encode([item['id'],ref['signature'],pos]).encode())

def prepare(index,used,history,out,chart):
    """Release CNY in the same ratio as the rounded USD inventory cost, at its historical carrying amount."""
    selected=out['je']['key']
    v=index[selected]
    pair=stock(v)
    if not pair:return
    undone=entries(history)
    prior=[];seen=False
    dt,initial,stamp=carry_in(history,pair)
    for k in order(index,[k for k,x in index.items() if x['day']>dt and stock(x)==pair]):
        if k==selected:
            seen=True
            continue
        x=used.get(k)
        if seen:
            require(not x or x['id'] in undone,'Subsequent cost fixed / 不可补入已有后续成本结转的交易',409)
            continue
        require(x and x.get('posted') and x['id'] not in undone,
                'Missing earlier cost / 请先过账前序成本凭证，或将同一主体的前序交易一并送审',409)
        prior.append(x['payload'])
    ref=out['je']
    meta=v['position']
    ref['inventory']=dict(asset=meta['asset'],kind=meta['kind'],event=meta['event'],basis=signature(prior),
        sequence=[p['je']['key'] for p in prior])
    if stamp:ref['inventory']['carryIn']=stamp
    source,line=costs(v,out)
    if not line:
        require(not (meta.get('wac') or {}).get('usd_cents'),'Missing cost line / 缺成本结转行',409)
        return
    require(chart[line['account']]['category']=='asset' and not chart[line['account']].get('cash'),
            'Invalid cost account / 投资成本须映射到非现金资产科目',409)
    line['stock_cost']=True
    before_usd=initial.get('usd',0)
    before_cny=initial.get('cny',0)
    last_account=initial.get('account')
    for earlier in prior:
        old_src,old_line=costs(index[earlier['je']['key']],earlier)
        if not old_line:continue
        if before_usd or before_cny:
            require(old_line['account']==last_account,'Changed inventory account / 未平仓期间成本科目不可改变',409)
        last_account=old_line['account']
        sign=1 if old_src['dr_cr']=='D' else -1
        before_usd+=sign*old_src['usd_cents']
        before_cny+=sign*old_line['amount_cents']
        require(min(before_usd,before_cny)>=0,'Negative cost / 既往成本异常，请核对历史记录',409)
    if before_usd or before_cny:
        require(line['account']==last_account,'Changed inventory account / 未平仓期间成本科目不可改变',409)
    if source['dr_cr']=='D':return
    wac=meta.get('wac')
    require(wac and wac['before_usd_cents']==before_usd and 0<=source['usd_cents']<=before_usd,
            'Cost mismatch / 未过账的买入、期初成本或来源变更导致卖出成本不符',409)
    if wac['sold_qty']==wac['before_qty']:
        historical=before_cny
    elif before_usd:
        historical=(before_cny*source['usd_cents']*2+before_usd)//(2*before_usd)
    else:historical=0
    spot=line['amount_cents']
    diff=spot-historical
    ref['inventory'].update(usdBefore=before_usd,cnyBefore=before_cny,spotCost=spot,released=historical,fxDifference=diff)
    if diff:
        line['amount_cents']=historical
        out['lines'].append(dict(account='汇兑损益',dr_cr='C' if diff>0 else 'D',currency='CNY',
            amount_cents=abs(diff),native_currency='CNY',native_code='FX-CNY',native_cents=0,usd_cents=0,
            desc='投资历史成本折算差额 / Historical translation difference',translation=True))
    out['amount']=sum(l['amount_cents'] for l in out['lines'] if l['dr_cr']=='D')
    from ledger import balanced
    require(balanced(out['lines']),'Inventory translation not balanced / 成本折算后借贷不平',409)

def before_post(payload,history,index):
    inv=payload['je'].get('inventory')
    v=index[payload['je']['key']]
    if not stock(v):return
    require(inv,'Re-preview older investment / 旧版在途投资凭证须退回重新试算',409)
    earlier=[];undone=entries(history)
    used={x['payload']['je']['key']:x for x in history if x['payload'].get('je') and x.get('posted')}
    dt,initial,stamp=carry_in(history,stock(v))
    require(stamp==inv.get('carryIn',''),'Opening changed / 持仓期初已变更，请重新试算',409)
    for k in order(index,[k for k,x in index.items() if x['day']>dt and stock(x)==stock(v)]):
        if k==v['key']:break
        x=used.get(k)
        require(x and x['id'] not in undone,'Post earlier cost first / 请按交易顺序过账，前序凭证未入账或已申请冲销',409)
        earlier.append(x['payload'])
    require(signature(earlier)==inv['basis'],'Cost changed / 持仓成本依据变化，须重新试算',409)

def can_reverse(original,history,asof='9999-12-31'):
    ref=original.get('je',{})
    if ref.get('family')!='investment':return
    # A sale cancelled on its own trade date has no daily exposure. A cancellation
    # on a different date leaves the intervening closes dependent on this cost.
    days={x['id']:x['payload']['day'] for x in history if x.get('posted')}
    completed={x['payload']['original'] for x in history if x.get('posted') and x['payload'].get('original')
               and (x['payload']['day']<=asof or days.get(x['payload']['original'])==x['payload']['day'])}
    for x in history:
        if x['id'] in completed or x['status'] in ('void','returned'):continue
        inv=x['payload'].get('je',{}).get('inventory',{})
        require(ref['key'] not in inv.get('sequence',[]),
                'Dependent sale or purchase / 该笔成本已被后续凭证使用，请先自后向前处理',409)

def closing_issues(history,index,through):
    """Cost may never be negative at an interim close, even if later legs restore it."""
    movements=defaultdict(lambda:defaultdict(lambda:[0,0]))
    for a in history:
        if not a.get('posted'):continue
        v=a['payload'];dt=v['day']
        if dt>through:continue
        base=v.get('basis') or v.get('reverse_basis')
        if base:
            for p in base.get('holdings',[]):
                pair=(base['book'],p['asset'])
                delta=movements[dt][pair]
                sign=-1 if v.get('original') else 1
                delta[0]+=sign*p['usd'];delta[1]+=sign*p['cny']
            continue
        ref=v.get('je') or v.get('reverse_je')
        if not ref or ref.get('family')!='investment':continue
        source=index.get(ref['key'])
        if not source or not stock(source):continue
        value=movements[dt][stock(source)]
        for i,l in enumerate(source['lines']):
            if l.get('role')!='cost':continue
            line=v['lines'][i]
            sign=1 if line['dr_cr']=='D' else -1
            value[0]+=sign*l['usd_cents']
            value[1]+=sign*line['amount_cents']
    running=defaultdict(lambda:[0,0])
    issues=[]
    flagged=set()
    for dt in sorted(movements):
        for pair,amounts in movements[dt].items():
            level=running[pair]
            for i in (0,1):level[i]+=amounts[i]
            if min(level)<0 and pair not in flagged:
                issues.append('JE · '+dt+' · '+str(pair[1])+' · 投资成本为负 / Negative investment cost')
                flagged.add(pair)
    return issues
