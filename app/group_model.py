"""Consolidation of normalized, pre-adjusted, single-currency trial balances.

All amounts are signed integer cents (debit positive). Each adjustment balances.
No database dependency, no posting, no automatic control or fair value judgment.
"""
from collections import Counter, defaultdict
from datetime import date
from fractions import Fraction
import re
from core import Error, require

MAX = 999_999_999_999_999
VERSION = 'FH-GROUP-1'
FIELDS = {
    'entities': 'code name mode parent percent acquired start day currency ref',
    'lines': 'entity account kind amount peer ref',
    'lots': 'seller buyer ref price cost',
}
COLUMNS = ('CASH ASSET INVENTORY FV_ASSET COST GOODWILL LIABILITY CAPITAL PRE_ACQ '
           'RETAINED NCI_OPEN DRAW REVENUE EXPENSE TAX').split()
RULES = {
    'CASH': ('CASH',1), 'ASSET': ('ASSET',1), 'INVENTORY': ('INVENTORY',1),
    'LIABILITY': ('LIABILITY',-1), 'CAPITAL': ('CAPITAL',-1), 'PRE_ACQ': ('PRE_ACQ',0),
    'RETAINED': ('RETAINED',0), 'REVENUE': ('REVENUE',-1), 'EXPENSE': ('EXPENSE',1),
    'TAX': ('TAX',0), 'DRAW': ('DRAW',1), 'COST': ('COST',1), 'FV_ASSET': ('FV_ASSET',1),
    'DUE_FROM': ('ASSET',1), 'DUE_TO': ('LIABILITY',-1),
    'LOAN_OUT': ('ASSET',1), 'LOAN_IN': ('LIABILITY',-1),
    'INT_EXP': ('EXPENSE',1), 'INT_REV': ('REVENUE',-1),
    'FEE_EXP': ('EXPENSE',1), 'FEE_REV': ('REVENUE',-1),
    'DIV_PAID': ('DRAW',1), 'DIV_INCOME': ('REVENUE',-1),
    'SALE': ('REVENUE',-1), 'SALE_COST': ('EXPENSE',1),
    'BUY_SOLD': ('EXPENSE',1), 'BUY_HELD': ('INVENTORY',1),
    'PRIOR_SOLD': ('EXPENSE',1), 'PRIOR_HELD': ('INVENTORY',1),
}
PAIRS = {'DUE_FROM':'DUE_TO', 'LOAN_OUT':'LOAN_IN', 'INT_EXP':'INT_REV',
         'FEE_EXP':'FEE_REV','DIV_PAID':'DIV_INCOME'}
STOCK = {'SALE','SALE_COST','BUY_SOLD','BUY_HELD'}
PRIOR = {'PRIOR_SOLD','PRIOR_HELD'}
PAIRED = set(PAIRS) | set(PAIRS.values()) | STOCK | PRIOR


def inventory(pair, ref, lots, post, profit, opening):
    previous = bool(set(pair) & PRIOR)
    allowed = PRIOR if previous else STOCK
    check(set(pair)<=allowed,'Conflicting trade references','交易编号冲突',ref)
    if previous:
        lot = lots.pop(ref,None)
        check(lot,'Missing opening lot','期初存货缺少上期依据',ref)
        seller,buyer,price,cost = (lot[key] for key in ('seller','buyer','price','cost'))
    else:
        check('SALE' in pair and 'SALE_COST' in pair,
              'Missing seller price or cost','缺少销售额或成本依据',ref)
        seller,buyer = pair['SALE']['entity'],pair['SALE']['peer']
        price,cost = -pair['SALE']['amount'],pair['SALE_COST']['amount']
    for kind,row in pair.items():
        parties = (seller,buyer) if kind in ('SALE','SALE_COST') else (buyer,seller)
        check((row['entity'],row['peer'])==parties,
              'Inventory counterparties differ','存货买卖双方不符',ref)
    prefix = 'PRIOR_' if previous else 'BUY_'
    held = pair.get(prefix+'HELD',{}).get('amount',0)
    sold = pair.get(prefix+'SOLD',{}).get('amount',0)
    check(held+sold==price and 0<=cost<=price,
          'Reconcile stock value or assess impairment','请核实存货去向合计及减值影响',ref)
    deferred = portion(price-cost,Fraction(held,price))
    release = 0
    if previous:
        release = price-cost-deferred
        opening[seller] -= price-cost
        profit[seller] += release
        post('PRIOR_STOCK',ref,seller,buyer,dict(RETAINED=price-cost, EXPENSE=-release, INVENTORY=-deferred))
    else:
        profit[seller] -= deferred
        post('INTERNAL_SALE',ref,seller,buyer,dict(REVENUE=price, EXPENSE=-price))
        post('DEFER_PROFIT',ref,seller,buyer,dict(EXPENSE=deferred, INVENTORY=-deferred))
    carry=dict(seller=seller,buyer=buyer,ref=ref,price=held,cost=held-deferred) if held else None
    return deferred, release, carry


def check(ok, en, zh, label=''):
    require(ok, en + ' / ' + zh + (' · ' + label if label else ''))


def fields(row, keys):
    check(type(row) is dict and set(row) == set(keys.split()),
          'Check all fields', '字段缺失或多余')


def clean(s, size=160, optional=False):
    check(isinstance(s, str) and (optional or s) and len(s) <= size and s == s.strip()
          and not re.search(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]', s),
          'Invalid text, length or whitespace', '请核实空值、长度和空白字符')
    return s


def code(s):
    check(re.fullmatch(r'[A-Z0-9][A-Z0-9_./-]*', clean(s,40)),
          'Use an uppercase code', '编号须为大写字母、数字及分隔符')
    return s


def day(s):
    try:
        if type(s) is str and re.fullmatch(r'(?:19|20)\d\d-\d\d-\d\d',s):
            return date.fromisoformat(s).isoformat()
    except ValueError:
        pass
    raise Error(422, 'Invalid date / 请按 YYYY-MM-DD 填真实日期')


def amount(v, marker):
    check(type(v) is int and 0 < abs(v) <= MAX,
          'Enter non-zero, exact cents', '请填非零的整数分金额', marker)
    return v


def portion(value, fraction):
    q = abs(value) * fraction
    return (1 if value >= 0 else -1) * int(q + Fraction(1,2))


def perimeter(data):
    fields(data,'number start day policy entities lines lots')
    code(data['number'])
    clean(data['policy'],500)
    check(day(data['start']) <= day(data['day']), 'Period reversed', '起止日期颠倒')
    for name,low,high in [('entities',2,100), ('lines',1,6000), ('lots',0,1000)]:
        rows = data[name]
        check(type(rows) is list and low <= len(rows) <= high,
              'Row count out of range', '数据行数超限或不足', name)
        for r in rows:
            fields(r, FIELDS[name])
    entities, children, rates, roots = {}, defaultdict(list), {}, []
    for e in data['entities']:
        k = code(e['code'])
        clean(e['name'])
        clean(e['ref'],300)
        check(k not in entities, 'Duplicate entity', '主体重复', k)
        check(e['start']==data['start'] and e['day']==data['day'] and e['currency']=='CNY',
              'Align period and CNY currency first', '须先统一期间并折算至人民币', k)
        pct = clean(e['percent'],12)
        check(re.fullmatch(r'[0-9]{1,3}(?:\.[0-9]{1,6})?',pct) and 0 < Fraction(pct) <= 100,
              'Invalid direct interest', '直接持股须大于零且不超过 100%，最多六位小数', k)
        rates[k] = Fraction(pct)/100
        entities[k] = e
        if e['mode']=='ROOT':
            check(e['parent']==e['acquired']=='' and rates[k]==1, 'Invalid root', '母公司设置有误', k)
            roots.append(k)
        else:
            check(e['mode'] in ('FULL','FV'), 'Unknown scope', '请指定合并或公允价值', k)
            check(day(e['acquired']) < data['start'], 'Only opening holdings supported',
                  '仅处理期初前取得且期内权益不变的持股', k)
            children[code(e['parent'])].append(k)
    check(len(roots)==1, 'One parent required', '须有且仅有一个根主体')
    order=[roots[0]]
    for k in order:
        check(not children[k] or entities[k]['mode']!='FV',
              'FV nodes must be terminal', '公允价值节点不得继续合并', k)
        order.extend(sorted(children[k]))
    check(len(order)==len(entities), 'Missing parent or cycle', '上级缺失或存在循环持股')
    active=[k for k in order if entities[k]['mode']!='FV']
    check(len(active)>1, 'Add a controlled subsidiary', '缺少纳入合并的子公司')
    return entities, children, rates, active


def calculate(data, *, prior=None):
    entities, children, rates, active = perimeter(data)
    root = active[0]
    unique, investments, trades = set(), {}, defaultdict(list)
    before, adj = Counter(), Counter()
    by = {k:Counter() for k in active}
    journal, interests = [], []
    gross = 0
    for r in data['lines']:
        k, kind = code(r['entity']), clean(r['kind'],25)
        account = clean(r['account'],80)
        marker = k+' '+account
        key = (k,account.casefold())
        check(k in by and key not in unique, 'Unknown entity or duplicate TB row',
              '主体未纳入或试算表行号重复', marker)
        unique.add(key)
        v = amount(r['amount'],marker)
        check(kind in RULES, 'Unknown line type', '未知行类别', marker)
        col, sign = RULES[kind]
        check(not sign or sign*v>0, 'Wrong debit or credit sign', '借贷方向有误',marker)
        peer, ref = r['peer'], r['ref']
        if kind in ('COST','FV_ASSET'):
            code(ref)
            check(code(peer) in children[k] and peer not in investments and
                  (entities[peer]['mode']=='FULL')==(kind=='COST'),
                  'Match one investment to each direct holding', '直接投资与合并范围不符或重复',marker)
            investments[peer] = r
        elif kind in PAIRED:
            check(code(peer) in by and peer!=k, 'Invalid counterparty', '对手须为纳入合并的其他主体',marker)
            trades[code(ref)].append(r)
        else:
            check(peer==ref=='', 'Remove pair fields', '普通项目请清空对手及配对编号',marker)
        check((kind!='DRAW' or k==root) and (kind!='PRE_ACQ' or k!=root),
              'Check parent and subsidiary equity', '请核实资本及股利所属主体',marker)
        before[col] += v
        by[k][col] += v
        gross += max(0,v)
    check(len(investments)==len(entities)-1, 'Missing investment balance', '有主体缺少直接投资余额')
    for k, tb in by.items():
        check(tb['CAPITAL']<0 and sum(tb.values())==0,
              'Missing capital or unbalanced TB', '缺少资本或单体试算不平',k)
    check(gross<=MAX, 'Reduce batch size', '合计超出精确计算范围')

    def post(kind,ref,seller,buyer,legs):
        legs={key:v for key,v in legs.items() if v}
        if not legs:
            return
        check(sum(legs.values())==0 and set(legs)<=set(COLUMNS),
              'Unbalanced elimination', '抵销分录不平',ref)
        adj.update(legs)
        journal.append(dict(kind=kind, ref=ref, seller=seller, buyer=buyer,
                            entries=[dict(column=c,amount=v) for c,v in legs.items()]))

    opening = {k:-tb['RETAINED'] for k,tb in by.items()}
    profit = {k:-tb['REVENUE']-tb['EXPENSE']-tb['TAX'] for k,tb in by.items()}
    dividends = Counter()
    unrealized = released = 0
    lots = {}
    stock_close = {}
    scope={k:dict(parent=e['parent'],mode=e['mode'],acquired=e['acquired'],percent=str(rates[k]),
             capital=by[k]['CAPITAL'] if k in by else 0,
             acquisition=by[k]['PRE_ACQ'] if k in by else 0,
             cost=investments[k]['amount'] if e['mode']=='FULL' else 0) for k,e in entities.items()}
    for lot in data['lots']:
        ref = code(lot['ref'])
        check(ref not in lots and code(lot['seller']) in by and code(lot['buyer']) in by,
              'Check opening lot references','请核实期初存货双方及唯一编号',ref)
        amount(lot['price'],ref)
        if not (type(lot['cost']) is int and lot['cost']==0):
            amount(lot['cost'],ref)
        lots[ref]=lot
    previous=prior['closing'] if prior is not None else None
    if previous is not None:
        check(previous['scope']==scope,'Scope or acquisition basis has changed',
              '持股、实收资本或取得日基础与上期不符')
        check(previous['lots']==lots,'Opening lots differ from approved prior close',
              '期初内部存货与上期核准结转不符')
    for ref, items in sorted(trades.items()):
        pair = {r['kind']:r for r in items}
        check(len(pair)==len(items),'Duplicate matched leg','配对行重复',ref)
        if set(pair) & (STOCK|PRIOR):
            pending, recognized, carry = inventory(pair,ref,lots,post,profit,opening)
            if carry:
                stock_close[ref]=carry
            unrealized += pending
            released += recognized
            continue
        dr = next((kind for kind in PAIRS if kind in pair),None)
        if dr=='DIV_PAID' and len(pair)==1:
            row=pair[dr]
            k=row['entity']
            if row['peer']==entities[k]['parent'] and portion(row['amount'],1-rates[k])==row['amount']:
                dividends[k]+=row['amount']
                continue
        check(dr and len(pair)==2 and PAIRS[dr] in pair,
              'Missing or inconsistent reciprocal line','未找到相符的双边明细',ref)
        cr = PAIRS[dr]
        a,b = pair[dr],pair[cr]
        left,right = a['entity'],b['entity']
        check(left==b['peer'] and right==a['peer'],'Counterparty mismatch','交易对手不一致',ref)
        due = a['amount']
        if dr=='DIV_PAID':
            check(entities[left]['parent']==right,'Dividend must flow to immediate parent',
                  '股利须指向直接上级',ref)
            external = portion(due,1-rates[left])
            dividends[left] += external
            due -= external
            profit[right] -= due
        check(due==-b['amount'],'Unmatched amount','双边金额或股利份额不一致',ref)
        post(dr,ref,left,right,{RULES[dr][0]:-due, RULES[cr][0]:due})
    check(not lots,'Unmatched opening lots','期初存货缺少对应结转明细')
    nci_open = nci_profit = nci_div = 0
    closing=dict(scope=scope,lots=stock_close,retained={},minority={})
    effective={root:Fraction(1)}
    for k in active[1:]:
        effective[k]=effective[entities[k]['parent']]*rates[k]
    for k in reversed(active[1:]):
        par, tb, inv = entities[k]['parent'], by[k], investments[k]
        net = -tb['CAPITAL']-tb['PRE_ACQ']
        minority = 1-rates[k]
        acq_nci = portion(net, minority)
        goodwill = inv['amount']-(net-acq_nci)
        check(net>0 and goodwill>=0,'Review acquisition basis or bargain purchase',
              '取得日净资产非正或负商誉须另行评估', k)
        post('INVESTMENT',inv['ref'],par,k,dict(CAPITAL=-tb['CAPITAL'], PRE_ACQ=-tb['PRE_ACQ'],
             GOODWILL=goodwill, COST=-inv['amount'], NCI_OPEN=-acq_nci))
        if previous is not None:
            check(previous['retained'][k]==opening[k],
                  'Opening retained earnings differ from prior close','期初留存与上期核准结转不符',k)
            retained=previous['minority'][k]
        else:
            retained=portion(opening[k],minority)
        earn = portion(profit[k],minority)
        paid = dividends[k]
        closing['retained'][k]=opening[k]+profit[k]-tb['DRAW']
        closing['minority'][k]=retained+earn-paid
        post('OPENING_NCI',inv['ref'],par,k,dict(RETAINED=retained, NCI_OPEN=-retained))
        opening[par] += opening[k]-retained
        profit[par] += profit[k]-earn
        nci_open += acq_nci+retained
        nci_profit += earn
        nci_div += paid
        interests.append(dict(entity=k,parent=par,percent=entities[k]['percent'],
            effective=str(effective[k]*100),netAssets=net,cost=inv['amount'],goodwill=goodwill,
            opening=acq_nci+retained, adjustedProfit=profit[k], nciProfit=earn,
            nciDividends=paid,closing=acq_nci+retained+earn-paid))
    closing['retained'][root]=opening[root]+profit[root]-by[root]['DRAW']
    if previous is not None:
        check(previous['retained'][root]==opening[root],
              'Opening retained earnings differ from prior close','期初留存与上期核准结转不符',root)
    after={key:before[key]+adj[key] for key in COLUMNS}
    trial=[dict(column=key,before=before[key],adjust=adj[key],after=after[key]) for key in COLUMNS]
    assets=sum(after[key] for key in COLUMNS[:6])
    liabilities=-after['LIABILITY']
    income=-after['REVENUE']-after['EXPENSE']-after['TAX']
    owner_open=-by[root]['CAPITAL']+opening[root]
    owner_close=owner_open+profit[root]-by[root]['DRAW']
    nci_close=nci_open+nci_profit-nci_div
    check(not sum(after.values()) and not after['COST'] and not after['PRE_ACQ']
          and -after['NCI_OPEN']==nci_open and income==profit[root]+nci_profit
          and after['DRAW']==by[root]['DRAW']+nci_div
          and assets-liabilities==owner_close+nci_close,
          'Group reconciliation failed', '试算、权益或损益未勾稽')
    summary=dict(assets=assets, liabilities=liabilities, equity=assets-liabilities, profit=income,
                 ownerOpening=owner_open, nciOpening=nci_open, ownerEquity=owner_close,
                 nciEquity=nci_close, ownerProfit=profit[root], nciProfit=nci_profit,
                 goodwill=after['GOODWILL'], unrealized=unrealized, released=released,
                 dividends=after['DRAW'], nciDividends=nci_div, entities=len(active),
                 excluded=len(entities)-len(active))
    debit=sum(max(0,l['amount']) for j in journal for l in j['entries'])
    check(max(gross,debit,*(abs(x) for x in summary.values()))<=MAX,
          'Reduce batch size', '合计超出精确计算范围')
    return dict(version=VERSION, root=root, summary=summary, trial=trial, journal=journal,
                interests=interests, closing=closing, exposure=max(gross,debit))
