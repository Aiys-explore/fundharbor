"""One signed base-currency balance per account, shared by NAV, JE and reporting."""
from collections import defaultdict
from core import require,encode,digest
ACCOUNT_TYPES=('asset','liability','capital','income','expense')
DEFAULTS={
    'asset':('银行存款','现金','库存现金','证券结算款','其他货币资金','应收利息','应收股利','应收退出款','其他应收款',
             '预付费用','长期股权投资','交易性金融资产','公允价值调整','应收清算款','存出保证金','固定资产','证券投资成本'),
    'liability':('预提费用','应付费用','应付管理费','其他应付款','应付清算款','应交税费','短期借款','应付投资人分配',
                 '应付业绩报酬','预提业绩报酬','应付托管费','应付利息','应付审计费','托管留存款','代收补偿利息'),
    'capital':('投资人来款待分配','实收资本','合伙人资本','实收基金','资本公积','未分配利润','利润分配','本年利润','期初权益'),
    'income':('投资收益','公允价值变动损益','利息收入','股利收入','汇兑损益','其他收益','其他收入','分红收入','汇兑收益'),
    'expense':('审计费','管理费','托管费','手续费','银行手续费','交易费用','财务费用','所得税费用','税费','业绩报酬费用','其他费用'),
}
BASE={name:dict(name=name,category=k,code=str(n*1000+i),cash=name in ('银行存款','现金','库存现金','证券结算款','其他货币资金'))
      for n,(k,names) in enumerate(DEFAULTS.items(),1) for i,name in enumerate(names,1)}
SECURITY_FAIR='证券估值调整'
SECURITY_PNL='证券公允价值变动损益'
REVALUED=frozenset((SECURITY_FAIR,SECURITY_PNL))
for label,kind,code in ((SECURITY_FAIR,'asset','1088'),(SECURITY_PNL,'income','4088'),('应付业绩报酬留存','liability','2088')):
    BASE[label]=dict(name=label,category=kind,cash=False,code=code)
PROVISION='预提业绩报酬'
CARRY_EXPENSE='业绩报酬费用'

def categories(rows,at):
    chart=dict(BASE)
    for r in reversed(rows):
        v=r['payload']
        if r['status']!='approved' or r['kind']!='op' or v['day']>at:continue
        if v['type']=='account_rule':chart[v['account']['name']]=v['account']
    return chart

def classification(chart,name):
    if name in chart:return chart[name]
    if name.startswith('费用 · '):return dict(name=name,category='expense',cash=False,code='5900')
    return dict(name=name,category='unmapped',cash=False,code='')

def raw_balances(rows,at):
    signed=defaultdict(int)
    for a in rows:
        if not a['posted'] or a['payload']['day']>at:continue
        for l in a['payload']['lines']:
            signed[l['account']]+=l['amount_cents']*(1 if l['dr_cr']=='D' else -1)
    return signed

def bridge(rows,at,projects,provision,extra_fair=0):
    chart=categories(rows,at)
    signed=raw_balances(rows,at)
    detail=[]
    for name in sorted(signed):
        item=dict(classification(chart,name))
        item.update(balance=signed[name])
        detail.append(item)
    sums={k:sum(x['balance'] for x in detail if x['category']==k) for k in ACCOUNT_TYPES}
    missing=[p['name'] for p in projects if p['value'] is None]
    unmapped=[x['name'] for x in detail if x['category']=='unmapped' and x['balance']]
    unrealized=sum(p['value']-p['cost'] for p in projects if p['value'] is not None)+extra_fair
    assets=sums['asset']
    owed=-sums['liability']
    net=assets-owed
    equity=-sums['capital']
    result=-sums['income']-sums['expense']
    difference=net-equity-result
    cash=sum(x['balance'] for x in detail if x.get('cash'))
    provisionDiff=provision+signed.get(PROVISION,0)
    complete=not (missing or unmapped or provisionDiff or difference)
    gross=net+unrealized+provision if complete else None
    stamp=[(a['posted'],a['id'],a['version']) for a in rows if a['posted'] and a['payload']['day']<=at]
    return dict(assets=assets,liabilities=owed,capital=equity,income=-sums['income'],expenses=sums['expense'],
                result=result,cash=cash,accounts=detail,book=net,unrealized=unrealized,missing=missing,
                bookNet=net+unrealized if complete else None,gross=gross,carryBalance=provision,
                diff=difference,provisionDiff=provisionDiff,unmapped=unmapped,complete=complete,
                signature=digest(encode([at,stamp,detail,unrealized,provision]).encode()))
# These balances have named beneficiaries in their respective subledgers.
ALLOCATED=frozenset(('应付投资人分配','应付业绩报酬','代收补偿利息','应付业绩报酬留存'))
CONTROLLED=ALLOCATED.union((PROVISION,CARRY_EXPENSE),REVALUED)

def settlement_tie(bridge,people,distributions,held):
    balances={r['name']:r['balance'] for r in bridge['accounts']}
    expected={'应付投资人分配':sum(p['unpaid'] for p in people),
              '应付业绩报酬':sum(r['carryRemaining']-r.get('retained',0) for b in distributions for r in b['rows']),
              '应付业绩报酬留存':sum(r.get('retained',0) for b in distributions for r in b['rows']),
              '代收补偿利息':held}
    gaps={k:v+balances.get(k,0) for k,v in expected.items() if v+balances.get(k,0)}
    bridge['payableDiff']=gaps
    if gaps:bridge.update(complete=False,gross=None,bookNet=None)

def guard_cash(rows,v):
    """At posting time, check the proposed reversal against every affected daily balance."""
    start=v['day']
    prior=[a['payload'] for a in rows if a.get('posted')]
    if not v.get('original') and not any(l['account'] in ALLOCATED for x in prior for l in x['lines']):return
    movements=defaultdict(lambda:defaultdict(int))
    for entry in prior:
        target=movements[max(entry['day'],start)]
        for l in entry['lines']:
            target[l['account']]+=l['amount_cents']*(1 if l['dr_cr']=='D' else -1)
    movements[start]
    ledger=defaultdict(int)
    for dt,day in sorted(movements.items()):
        chart=categories(rows,dt)
        for k,n in day.items():ledger[k]+=n
        def is_cash(k):return chart.get(k,{}).get('cash',False)
        delta=sum(l['amount_cents']*(1 if l['dr_cr']=='D' else -1) for l in v['lines'] if is_cash(l['account']))
        if delta>=0:continue
        after=sum(n for k,n in ledger.items() if is_cash(k))+delta
        reserved=sum(max(0,-ledger.get(k,0)) for k in ALLOCATED)
        if v.get('original') or reserved:
            require(after>=reserved,'Cash below protected balance / 过账将导致现金不足或占用预留款 · '+dt,409)
