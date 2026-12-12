"""Reviewed, non-destructive opening balances and period-end remeasurement for JE entities."""
import re
from datetime import date,timedelta
from calendar import monthrange
from collections import defaultdict
from decimal import Decimal,ROUND_HALF_UP
from core import require,Error,clean,digest,audit
from flow import day,listing,create
from je_workspace import load,canonical,vouchers,linked
import accounts,ledger,carry

MAX=9007199254740991
def stamp(x):return digest(canonical(x))
def minor(raw):
    require(isinstance(raw,str) and re.fullmatch(r'-?[0-9]{1,12}(?:\.[0-9]{1,2})?',raw),
            'Use signed amounts up to two decimals / 请输入最多两位小数的有符号金额')
    return int(Decimal(raw)*100)
def done(rows):
    return {a['payload']['original'] for a in rows if a.get('posted') and a['payload'].get('original')}
def economic(rows):
    # Eliminate an original/reversal pair for dependency tests only when both
    # posted on the same effective day. Keep the pair in the actual journal.
    by_id={x['id']:x for x in rows}
    ignored=set()
    for a in rows:
        old=by_id.get(a['payload'].get('original'))
        if old and old.get('posted') and a.get('posted') and old['payload']['day']==a['payload']['day']:
            ignored.update((old['id'],a['id']))
    return [a for a in rows if a['id'] not in ignored]

def active(rows,book,posted=True):
    undo=done(rows)
    return [a for a in rows if a['id'] not in undo and a['status']!='void' and (a.get('posted') or not posted)
            and a['payload'].get('basis',{}).get('book')==book]
def opening(rows,book):
    return next((x for x in active(rows,book) if x['payload']['basis']['kind']=='opening'),None)
def blocked_dates(rows,book,ignore=''):
    return [(x['payload']['day'],x['payload']['basis']['kind']) for x in active(rows,book,False) if x['id']!=ignore]
def check_day(rows,book,dt,ignore=''):
    require(all(cut<dt for cut,_ in blocked_dates(rows,book,ignore)),
            'Opening or close already in progress / 请先核对该主体已承接或重估的截止日，不可重复导入或倒签',409)
def relevant(v):
    return v.get('je') or v.get('reverse_je') or v.get('basis') or v.get('reverse_basis') or {}

def before_source(data,book,dt):
    """Hash economic inputs through the confirmed date. Later activity is allowed."""
    s=data['stores']
    rows=[(k,v['proof']) for k,v in vouchers(data).items() if v['book']==book and v['day']<=dt]
    meta=[x for x in s['meta'] if x.get('book_id')==book and (x['key']=='historical_opening_tb' or
          (x['key'] in ('inv.event','inv.journal') and (x['value'].get('date') or '')<=dt))]
    return stamp([sorted(rows),sorted(meta,key=stamp)])

def guard_source(fund_rows,current,candidate):
    for a in fund_rows:
        ref=a['payload'].get('basis')
        if not ref or a['status']=='void' or a['id'] in done(fund_rows):continue
        book=ref['book'];dt=a['payload']['day']
        require(any(x['id']==book for x in candidate['stores']['books']) and
                before_source(current,book,dt)==before_source(candidate,book,dt),
                'Accepted balances depend on this period / 已送审或过账的期初、汇兑引用了本期来源，禁止改写',409)

def balances(data,ctrl,book,dt):
    from native_books import trial
    following=(date.fromisoformat(dt)+timedelta(days=1)).isoformat()
    t=trial(dict(data,_book_locks=ctrl.get('book_locks',{})),book,following,following)
    require(t['basis']['date']==dt,'Verified opening or seal required / 请选用已验证的全科目 TB 日或已封存期末日',409)
    lines=[dict(code=r['code'],name=r['name'],usd=r['opening']) for r in t['rows'] if r['opening']]
    require(lines and sum(x['usd'] for x in lines)==0,'Nonzero balanced TB required / 请选择非空且借贷平衡的美元试算表',409)
    holdings=[]
    if any(m.get('book_id')==book and m['key'] in ('inv.asset','inv.event','inv.journal') for m in data['stores']['meta']):
        from history_copy import replay
        doc=replay(data,dt,dt)
        b=next(x for x in doc['books'] if x['id']==book)
        require('investment' not in b['issues'] and 'positions' in b,'Missing opening securities / 无法重放期初持仓',409)
        codes=defaultdict(set)
        for x in data['stores']['meta']:
            if x.get('book_id')==book and x['key']=='inv.journal' and x['value']['date']<=dt:
                r=x['value']
                codes[r['asset']].update(str(l['code']) for l in r['lines'] if l.get('role')=='cost')
        for p in b['positions']:
            require(not p['blocked'] and p['costU'] is not None and p['costU']>=0,
                    'Incomplete opening cost / 期初持仓有阻断或成本缺失，须先复核原件',409)
            if p['qty'] or p['costU']:
                require(p['qty']>0 and p['costU']>0,'Special opening position / 零成本或数量异常的持仓需单独核查',409)
                opts=codes[p['asset']]
                holdings.append(dict(asset=p['asset'],name=p['name'],qty=p['qty'],usd=p['costU'],currency=p['ccy'],
                                     code=next(iter(opts)) if len(opts)==1 else ''))
    return lines,holdings,t['basis']

def exposure(items,book,dt,chart):
    groups={}
    cost=set()
    for a in items:
        if not a.get('posted'):continue
        v=a['payload']
        if v['day']>dt:continue
        r=relevant(v)
        if r.get('book')!=book:continue
        cost.update(x['code'] for x in r.get('holdings',[]))
        for line in v['lines']:
            code=line.get('native_code');ccy=line.get('native_currency')
            name=line['account']
            if not code or not ccy or ccy=='CNY' or name in accounts.CONTROLLED:continue
            info=chart.get(name,{})
            if info.get('category') not in ('asset','liability'):continue
            if line.get('stock_cost') or (r.get('inventory') and info['category']=='asset' and not info.get('cash')
                                          and name in ('长期股权投资','交易性金融资产','证券投资成本')):
                cost.add(code)
            key=stamp([book,code,name,ccy])[:28]
            g=groups.setdefault(key,dict(key=key,code=code,account=name,currency=ccy,native=0,usd=0,cny=0,
                                         mandatory=bool(info.get('cash')),eligible=True))
            sign=1 if line['dr_cr']=='D' else -1
            for k,col in (('native','native_cents'),('usd','usd_cents'),('cny','amount_cents')):g[k]+=line[col]*sign
    return sorted((g for g in groups.values() if g['code'] not in cost and (g['native'] or g['cny'])),
                  key=lambda x:(x['code'],x['account'],x['currency']))

def state(db,f,p,*,skip=None,summary=False):
    dt=day(p['day']);kind=p.get('kind')
    event=p.get('eventDate',False)
    require(type(event) is bool and (not event or kind=='fx'),'Select FX date type / 请选择外币重估日期类型')
    require(kind in ('opening','fx'),'Choose a workflow / 请选择期初承接或外币重估')
    data,control=load(db,f)
    name=[b for b in data['stores']['books'] if str(b['id'])==str(p.get('book'))]
    require(len(name)==1,'Select an entity / 请选择唯一主体',404)
    bid=name[0]['id']
    items=[a for a in listing(db,f) if a['id']!=skip]
    verified=[a for a in items if a['payload'].get('basis',{}).get('book')==bid]
    history=[dict(number=a['number'],day=a['payload']['day'],kind=a['payload']['basis']['kind'],
                  status='reversed' if a['id'] in done(items) else a['status'],posted=a['posted'],amount=a['payload']['amount'])
             for a in verified]
    result=dict(book=bid,entity=name[0]['name'],day=dt,kind=kind,revision=data['_rev'],accounts=[],issues=[],
                rows=[],holdings=[],history=history)
    if event:result['eventDate']=True
    if summary:return result
    chart=accounts.categories(items,dt)
    result['accounts']=[a for a in chart.values() if a['name'] not in accounts.CONTROLLED]
    issues=result['issues']
    in_scope=[a for a in economic(items) if a['status']!='void' and relevant(a['payload']).get('book')==bid]
    try:
        ledger.guard(db,f,dt)
        carry.protect(items,dt)
        if kind=='opening':
            require(not in_scope,'Only one first booking / 该主体已提取或存在在途业务，不可重复建账',409)
            result['rows'],result['holdings'],result['anchor']=balances(data,control,bid,dt)
        else:
            require(event or int(dt[8:])==monthrange(int(dt[:4]),int(dt[5:7]))[1],
                    'Month end only / 请选月末最后一天')
            check_day(items,bid,dt)
            require(all(a['posted'] and a['payload']['day']<=dt for a in in_scope),
                    'Pending or later items / 本主体有在途或后期分录，请按顺序处理',409)
            anchor=opening(items,bid)
            start=anchor['payload']['day'] if anchor else ''
            used=linked(items)
            require(all(v['historical'] or v['book']!=bid or not start<v['day']<=dt or k in used
                        for k,v in vouchers(data).items()),'Unposted sources / 仍有本期 JE 凭证未过账',409)
            result['rows']=exposure(items,bid,dt,chart)
            require(result['rows'],'No eligible balances / 暂无可重估的外币余额',409)
    except Error as e:issues.append(str(e))
    result['signature']=stamp([f,result])
    return result

def make_line(account,amount,code,ccy,native=0,usd=0,**extra):
    return dict(account=account,dr_cr='D' if amount>0 else 'C',currency='CNY',amount_cents=abs(amount),
                native_code=code,native_currency=ccy,native_cents=abs(native),usd_cents=abs(usd),**extra)

def initial(s,rows,holdings):
    available={r['name']:r for r in s['accounts']}
    by_code={a['code']:a['usd'] for a in s['rows']}
    sums=defaultdict(int)
    base=defaultdict(int)
    mapping={};unique=set();lines=[]
    for r in rows:
        code=r.get('code');name=r.get('account');ccy=r.get('currency')
        require(type(code) is str and code in by_code and type(name) is str and name in available and
                type(ccy) is str and re.fullmatch('[A-Z]{3}',ccy),
                'Invalid opening mapping / 期初科目、币种或映射无效')
        require((code,ccy) not in unique and mapping.setdefault(code,name)==name,
                'Repeated currency or changed account / 同一原科目不可重复币种或映射至不同科目')
        unique.add((code,ccy))
        native,usd,cny=[minor(r.get(k)) for k in ('native','usd','cny')]
        require(min(n*by_code[code] for n in (native,usd,cny))>0 and
                (ccy!='USD' or native==usd) and (ccy!='CNY' or native==cny),
                'Inconsistent amount, side or currency / 同币金额、借贷方向或原币余额不一致')
        sums[code]+=usd;base[code]+=cny
        lines.append(make_line(name,cny,code,ccy,native,usd))
    require(dict(sums)==by_code and sum(base.values())==0 and len(set(mapping.values()))>1,
            'Reconcile USD accounts and CNY totals / 请逐科目核对美元、人民币借贷及映射')
    assets={r['asset']:r for r in s['holdings']}
    usd_cost=defaultdict(int);cny_cost=defaultdict(int);positions=[]
    for r in holdings:
        key=r.get('asset');code=r.get('code')
        require(isinstance(key,(str,int)) and key in assets and type(code) is str and code in mapping,
                'Unknown security or cost account / 持仓或成本科目无效')
        a=assets.pop(key)
        name=mapping[code];cny=minor(r.get('cny'))
        require(cny>0 and available[name]['category']=='asset' and not available[name].get('cash') and
                code==(a['code'] or code),'Verify investment cost / 请核对投资成本、原科目及基金科目')
        usd_cost[code]+=a['usd'];cny_cost[code]+=cny
        positions.append(dict(a,code=code,cny=cny,account=name))
    require(not assets and all(sums[k]==usd_cost[k] and base[k]==cny_cost[k] for k in usd_cost),
            'Position costs do not tie / 持仓须全部归属且美元、人民币成本须与科目逐项勾稽')
    return lines,positions

def remeasure(s,rows,confirm=False):
    by_key={r['key']:r for r in s['rows']}
    rates={};lines=[]
    for item in rows:
        key=item.get('key');yes=item.get('monetary')
        require(type(key)==str and key in by_key and type(yes)==bool,'Confirm every balance / 逐项确认货币性质且不得重复')
        g=by_key.pop(key)
        if not yes:
            require(not g['mandatory'] and not item.get('rate'),'Cash requires remeasurement / 现金必须重估，非货币项目无需汇率')
            clean(item.get('reasons'),'Exclusion / 排除依据',160)
            continue
        raw=item.get('rate')
        require(isinstance(raw,str) and re.fullmatch(r'[0-9]{1,5}(?:\.[0-9]{1,8})?',raw) and Decimal(raw)>0,
                'Enter a positive rate / 每单位原币兑人民币的汇率须为正数，最多八位小数')
        ccy=g['currency']
        rate=Decimal(raw)
        require(rates.setdefault(ccy,rate)==rate,'Conflicting rates / 同一币种汇率必须一致')
        target=int((Decimal(g['native'])*rate).to_integral_value(rounding=ROUND_HALF_UP))
        delta=target-g['cny']
        if not delta:continue
        lines.append(make_line(g['account'],delta,g['code'],ccy,reval=True,prior=g['cny'],target=target,
                               balance=g['native'],rate=raw))
        lines.append(make_line('汇兑损益',-delta,'FX-CNY','CNY',reval=True))
    require(not by_key,'Incomplete review / 须逐项确认，不能遗漏外币余额')
    require(lines or confirm,'No exchange difference / 无汇差，不生成零金额凭证',409)
    return lines,[]

def preview(db,f,p,*,skip=None):
    s=state(db,f,p,skip=skip)
    require(not s['issues'],' | '.join(s['issues']),409)
    require(s['signature']==p.get('signature'),'Balances changed / 余额、科目或版本已变，请刷新试算',409)
    rows=p.get('rows');holdings=p.get('holdings')
    source=clean(p.get('source'),'Evidence / 取数依据',160)
    no=clean(p.get('number'),'Source number / 来源编号',40)
    require(type(rows)==type(holdings)==list and 0<len(rows)<=2000 and len(holdings)<=5000
            and all(type(r)==dict for r in rows+holdings),'Invalid balance table / 数据行无效或超限')
    if s['kind']=='opening':
        lines,stock=initial(s,rows,holdings)
        memo='期初建账 / Opening'
    else:
        require(not holdings,'Holdings not required / 期末重估不录入持仓成本')
        lines,stock=remeasure(s,rows,p.get('confirmNoChange') is True)
        memo='业务日重估 / Event FX' if s.get('eventDate') else '期末重估 / Closing FX'
    amount=sum(l['amount_cents'] for l in lines if l['dr_cr']=='D')
    no_entry=s['kind']=='fx' and not lines and p.get('confirmNoChange') is True
    require(no_entry or 0<amount<=MAX and ledger.balanced(lines),'Check amounts / 凭证不平或金额超限')
    ref={k:s[k] for k in ('book','entity','kind','revision','signature')}
    if s.get('eventDate'):ref['eventDate']=True
    evidence={r['key']:r for r in s['rows']} if s['kind']=='fx' else {}
    keys=('key','rate','monetary','reasons') if s['kind']=='fx' else ('code','account','native','usd','cny','currency')
    require(all(r.keys()<=set(keys) for r in rows) and
            all(r.keys()<={'asset','code','cny'} for r in holdings),
            'Unexpected balance fields. Recalculate / 余额包含额外字段，请重新试算',409)
    canonical_rows=[{k:r.get(k,'') for k in keys} for r in rows]
    ref.update(holdings=stock,rows=canonical_rows,number=no,source=source,anchor=s.get('anchor'),evidence=evidence)
    out=dict(day=s['day'],memo=memo+' · '+s['entity'],lines=lines,amount=amount,original=None,basis=ref)
    if no_entry:out['noEntry']=True
    return dict(out,signature=stamp(out))

def validate(db,f,item):
    v=item['payload']
    ref=v['basis']
    p=dict(ref,day=v['day'],holdings=[{k:a[k] for k in ('asset','code','cny')} for a in ref['holdings']])
    for row in p['holdings']:row['cny']=format(Decimal(row['cny'])/100,'f')
    rebuilt=preview(db,f,p,skip=item['id'])
    require(stamp(rebuilt)==stamp(v),'Changed JE basis / 余额或依据改变，请撤回后重制',409)

def reverse_allowed(old,items,dt):
    v=old['payload']
    ref=relevant(v)
    if not ref:return
    book=ref['book']
    check_day(items,book,v['day'],ignore=old['id'])
    if not v.get('basis'):return
    require(dt==v['day'],'Reverse on original date / 期初和重估凭证须在未封存的原日冲销',409)
    require(not any(a['status']!='void' and a['id']!=old['id'] and a['payload'].get('original')!=old['id'] and
            relevant(a['payload']).get('book')==book and a['payload']['day']>v['day'] for a in economic(items)),
            'Dependent journals / 已有后期业务，请先逆序处理',409)

def excel(s):
    from openpyxl import Workbook
    wb=Workbook()
    wb.remove(wb.active)
    def sheet(name,head,keys,rows):
        sh=wb.create_sheet(name)
        ledger.append(sh,head)
        for a in rows:ledger.append(sh,[a.get(k) for k in keys])
        sh.auto_filter.ref=sh.dimensions
    sheet('Balances',['Code','Original account','Fund account','Currency','Native cents','USD cents','CNY cents','Cash'],
          ['code','name','account','currency','native','usd','cny','mandatory'],s['rows'])
    sheet('Holdings',['Asset','Name','Original code','Units','CCY','USD cents'],
          ['asset','name','code','qty','currency','usd'],s['holdings'])
    ev=wb.create_sheet('Evidence')
    for k in ('entity','book','kind','day','revision','signature'):ledger.append(ev,[k,s[k]])
    if s.get('eventDate'):ledger.append(ev,['Measurement','Event date'])
    for issue in s['issues']:ledger.append(ev,['Unresolved',issue])
    return ledger.excel(wb)

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review','read'),'Accounting role required / 仅限账务岗位',403)
    if path=='basis_decide':
        require(role=='review','Reviewer only / 仅复核岗可签核',403)
        from fx_control import decide
        return decide(db,f,user['id'],p)
    if path=='basis_state':
        s=state(db,f,p,summary=role=='read')
        if s['kind']=='fx' and role!='read':
            from fx_control import for_display
            s['certificates']=for_display(db,f,s['book'],s['day'])
        return s
    if path=='basis_excel':
        require(role!='read','No download permission / 只读不可导出',403)
        s=state(db,f,p)
        require(s['signature']==p.get('signature'),'Refresh and retry / 底稿已变化，请刷新',409)
        out=excel(s)
        audit(db,user['id'],'导出期初与重估底稿',s['day'],f,s['signature'])
        return out,'FundHarbor-'+s['kind']+'-'+s['day']+'.xlsx'
    require(path in ('basis_preview','basis_submit'),'Invalid action / 不支持的操作',404)
    require(role=='prepare','Preparer only / 仅经办可试算及送审',403)
    v=preview(db,f,p)
    if path=='basis_preview':return v
    require(p.get('previewSignature')==v['signature'],'Recalculate / 试算内容已变更',409)
    if v.get('noEntry'):
        from fx_control import submit
        return submit(db,f,user['id'],v)
    if v['basis']['kind']=='fx':
        from fx_control import for_display
        require(not any(c['current'] and c['status']=='pending' for c in for_display(db,f,v['basis']['book'],v['day'])),
                'Pending FX review / 请先处理待复核的无汇差核对',409)
    return create(db,f,user['id'],'manual',v['basis']['number'],v)
