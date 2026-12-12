"""Security-level carrying amounts, dated mark approvals and sale releases.

All ledger values are integer cents. Releases are based on disposed units.
The conversion reference is separate from the original trading currency.
"""
import json,re
from decimal import Decimal,ROUND_HALF_UP
from fractions import Fraction
from accounts import SECURITY_FAIR as FAIR,SECURITY_PNL as PNL,REVALUED
from core import Error,audit,clean,encode,many,now,one,require,uid
from flow import listing,create,day
from je_workspace import load,vouchers,linked
from basis import economic,opening,stamp,MAX,minor
import ledger,carry

def link(v):
    return v.get('security') or v.get('reverse_security')

def source(v):
    return v.get('je') or v.get('reverse_je') or v.get('basis') or v.get('reverse_basis') or {}

def investment(v):
    return bool(source(v).get('inventory') or source(v).get('holdings'))

def marked(items,book):
    return [a for a in economic(items) if a['status']!='void' and
            (a['payload'].get('security') or {}).get('book')==book]

def guard_cost(items,book,dt):
    require(all(a['payload']['day']<dt and a['posted'] for a in marked(items,book)),
            'Valuation depends on cost / 已有证券估值依赖持仓或估值待处理，请先核对',409)

def guard_reversal(item,items,dt):
    v=item['payload']
    if investment(v):
        guard_cost(items,source(v)['book'],v['day'])
    if not v.get('security'):return
    book=v['security']['book']
    require(v['day']==dt,'Reverse at valuation date / 估值凭证须在原估值日冲销',409)
    for a in economic(items):
        x=a['payload']
        if a['status']=='void' or a['id']==item['id'] or x.get('original')==item['id']:continue
        if (source(x).get('book')==book and investment(x) or
                (link(x) or {}).get('book')==book) and x['day']>dt:
            require(False,'Later inventory activity / 请先逆序冲回该主体的后续估值或交易',409)

def signed(line,field='amount_cents'):
    return (1 if line['dr_cr']=='D' else -1)*line[field]

def posting(asset,delta,dispose=False):
    def leg(account,n):
        return dict(account=account,asset=asset,currency='CNY',amount_cents=abs(n),
                    dr_cr='D' if n>0 else 'C',fair_leg=True,release=dispose,
                    native_code='FV-CNY',native_currency='CNY',native_cents=0,usd_cents=0)
    return [leg(FAIR,delta),leg(PNL,-delta)] if delta else []

def adjustment(items,book,asset,dt,planned=()):
    total=0
    for a in items:
        v=a['payload']
        if not a.get('posted') or v['day']>dt or (link(v) or source(v)).get('book')!=book:continue
        total+=sum(signed(l) for l in v['lines'] if l.get('fair_leg') and
                   l['account']==FAIR and l['asset']==asset)
    for v in planned:
        if v['je']['book']==book and v['day']<=dt:
            total+=sum(signed(l) for l in v['lines'] if l.get('fair_leg') and
                       l['account']==FAIR and l['asset']==asset)
    return total

def release_for(row,position,items,planned=()):
    if position['kind']!='SELL':return 0
    value=adjustment(items,row['je']['book'],position['asset'],row['day'],planned)
    if not value:return 0
    w=position.get('wac') or {}
    try:qty,held=[Fraction(str(w[k])) for k in ('sold_qty','before_qty')]
    except (ValueError,KeyError,ZeroDivisionError):raise Error(409,'Missing quantities / 缺少处置数量')
    require(0<qty<=held,'Invalid disposal quantity / 处置数量与持仓不符',409)
    share=abs(value)*qty/held
    n=(2*share.numerator+share.denominator)//(2*share.denominator)
    return max(-abs(value),min(abs(value),n if value>0 else -n))

def prepare_trade(row,position,items,planned):
    inv=row['je'].get('inventory')
    if not inv:return
    guard_cost(items,row['je']['book'],row['day'])
    inv['quantity']=position.get('quantity')
    release=release_for(row,position,items,planned)
    if release:
        inv['releasedFV']=release
        row['lines'].extend(posting(position['asset'],-release,True))
        row['amount']=sum(l['amount_cents'] for l in row['lines'] if l['dr_cr']=='D')
        require(row['amount']<=MAX and ledger.balanced(row['lines']),
                'Invalid disposal / 估值转回超限或不平',409)

def validate_trade(row,index,items):
    inv=row['je'].get('inventory')
    if not inv:return
    guard_cost(items,row['je']['book'],row['day'])
    pos=index[row['je']['key']]['position']
    release=release_for(row,pos,items)
    require(inv.get('releasedFV',0)==release and
            [l for l in row['lines'] if l.get('fair_leg')]==posting(pos['asset'],-release,True),
            'Release changed / 处置对应的估值调整已变化，请重新试算',409)

def positions(items,book,dt,meta=None,index=None):
    """Compute from posted evidence only. Never treat the draft JE desk as the GL."""
    groups={}
    sources=[]
    names=meta or {}
    def pos(asset):
        g=names.get(asset,{})
        return groups.setdefault(asset,dict(key=stamp([book,asset])[:28],asset=asset,name=g.get('name') or str(asset),
             currency=g.get('ccy') or '',quantity=Decimal(0),code='',account='',usd=0,cny=0,adjustment=0))
    def cost(asset,code,account,ccy,qty,usd,cny,sg):
        r=pos(asset)
        if r['quantity'] is not None:
            if qty is None:r['quantity']=None
            else:r['quantity']+=Decimal(str(qty))*sg
        if not r['currency']:r['currency']=ccy
        if not r['code'] or sg>0:r.update(code=str(code),account=account)
        r['usd']+=sg*usd
        r['cny']+=sg*cny
    for a in sorted((a for a in items if a['posted'] and a['payload']['day']<=dt),
                    key=lambda x:(x['payload']['day'],x['posted'])):
        v=a['payload']
        ref=link(v) or source(v)
        if ref.get('book')!=book or not (investment(v) or link(v)):continue
        sources.append(a['id'])
        undo=-1 if v.get('original') else 1
        for x in ref.get('holdings',[]):
            cost(x['asset'],x['code'],x['account'],x['currency'],x['qty'],x['usd'],x['cny'],undo)
        inv=ref.get('inventory')
        if inv:
            qty=inv.get('quantity')
            if qty is None and index:qty=(index.get(ref['key'],{}).get('position') or {}).get('quantity')
            sg=(1 if inv['kind']=='BUY' else -1)*undo
            line=next((l for l in v['lines'] if l.get('stock_cost')),None)
            if line:
                cost(inv['asset'],line['native_code'],line['account'],line['native_currency'],qty,
                     line['usd_cents'],line['amount_cents'],sg)
            else:cost(inv['asset'],'','','',qty,0,0,sg)
        for l in v['lines']:
            if l['account']==FAIR and l.get('fair_leg'):pos(l['asset'])['adjustment']+=signed(l)
    records=[]
    for g in sorted(groups.values(),key=lambda x:str(x['asset'])):
        q=g['quantity']
        if not (q or g['usd'] or g['cny'] or g['adjustment']):continue
        g['quantity']=None if q is None else format(q.normalize(),'f')
        g['carrying']=g['cny']+g['adjustment']
        records.append(g)
    return records,stamp([dt,book,sorted(sources)])

def attested(db,f,book,dt,version):
    certs=many(db,"""select c.id,c.number,c.day,c.maker,c.submitted,c.payload,c.version_hash,c.signature,
               u.name author,v.name checker,d.accepted,d.note,d.decided
               from security_checks c join users u on c.maker=u.id
               left join security_decisions d on d.certificate=c.id
               left join users v on v.id=d.reviewer
               where c.fund=? and c.book=? and c.day=? order by c.rowid desc""",f,encode(book),dt)
    for c in certs:
        s=json.loads(c.pop('payload'))
        original=c.pop('version_hash')
        require(c['signature']==stamp([f,c['maker'],c['id'],s,original]),
                'Changed evidence / 证券估值证据已变更',409)
        c.update(status={None:'pending',0:'returned',1:'approved'}[c.pop('accepted')],
                 current=version==original,security=s['security'])
    return certs

def state(db,f,p,*,skip='',reader=False):
    dt=day(p['day'])
    data,ctrl=load(db,f)
    names=[b for b in data['stores']['books'] if str(b['id'])==str(p.get('book'))]
    require(len(names)==1,'Choose one entity / 请选择核算主体',404)
    entity=names[0]['name']
    book=names[0]['id']
    items=[x for x in listing(db,f) if x['id']!=skip]
    undo={x['payload'].get('original') for x in items if x['posted']}
    history=[dict(number=x['number'],day=x['payload']['day'],status=x['status'],posted=x['posted'],
                  amount=x['payload']['amount'],reversed=x['id'] in undo)
             for x in items if (x['payload'].get('security') or {}).get('book')==book]
    s=dict(day=dt,book=book,entity=entity,revision=data['_rev'],history=history,rows=[],issues=[],certificates=[])
    if reader:return s
    names={x['value']['key']:x['value'] for x in data['stores']['meta']
           if x.get('book_id')==book and x.get('key')=='inv.asset'}
    index=vouchers(data)
    rows,version=positions(items,book,dt,names,index)
    s['rows']=rows
    s['version']=version
    try:
        ledger.guard(db,f,dt)
        carry.protect(items,dt)
        require(rows,'No positions to value / 暂无可估值持仓',409)
        require(len(rows)<=3000 and all(r['cny']>=0 and r['usd']>=0 and r['carrying']>=0 and
                r['quantity'] is not None and Decimal(r['quantity'])>0 and r['account'] for r in rows),
                'Check securities and units / 请补核真实在仓数量、成本和估值调整',409)
        require(all(x['posted'] and x['payload']['day']<dt for x in marked(items,book)),
                'Valuation already in progress or posted / 该主体有在途或同日以后的证券估值',409)
        require(all(x['posted'] and x['payload']['day']<=dt for x in economic(items)
                    if x['status']!='void' and investment(x['payload']) and source(x['payload']).get('book')==book),
                'Pending or later investment / 请先处理在途或后期证券凭证',409)
        prior=opening(items,book)
        start=prior['payload']['day'] if prior else ''
        used=linked(items)
        require(all(r['book']!=book or r['family']!='investment' or r['historical'] or
                    not start<r['day']<=dt or (key in used and used[key]['posted']) for key,r in index.items()),
                'Unposted investment / 仍有未过账投资凭证',409)
        require(not external_marks(items,book,dt),
                'Existing fair value postings / 已存在独立估值调账，请核实并避免重复计量',409)
    except Error as exc:s['issues'].append(str(exc))
    s['signature']=stamp([f,s])
    s['certificates']=attested(db,f,book,dt,version)
    return s

def external_marks(items,book,dt):
    # Pre-existing unallocated fair value amounts must be cleared or attributed first.
    total=0
    for a in items:
        v=a['payload']
        if not a['posted'] or v['day']>dt or link(v) or source(v).get('book') not in (None,book):continue
        total+=sum(signed(l) for l in v['lines'] if l['account']=='公允价值调整')
    return total

def trial(s,p):
    require(not s['issues'],' | '.join(s['issues']),409)
    require(p.get('signature')==s['signature'],'Balances changed / 持仓已变化，请刷新',409)
    number=clean(p.get('number'),'Number / 编号',40)
    evidence=clean(p.get('source'),'Valuation source / 估值来源',160)
    rows=p.get('rows')
    require(type(rows)==list and len(rows)==len(s['rows']),'Check every position / 须逐项核对全部持仓')
    quoted={}
    for r in rows:
        require(type(r)==dict and r.keys()<={'key','method','value','rate','reason'} and
                all(type(v)==str for v in r.values()) and r.get('key') not in quoted,
                'Repeated or invalid quote / 估值行重复或字段错误',409)
        quoted[r.get('key')]=r
    totals=[];lines=[];common_rate=None
    for g in s['rows']:
        r=quoted.get(g['key'])
        require(r and r.get('method') in ('cost','cny','usd'),'Select a basis / 请选择估值方式')
        method=r['method'];raw=r.get('value','');fx=r.get('rate','')
        reason=clean(r['reason'],'Basis / 依据',160) if r.get('reason') else ''
        if method=='cost':
            require(not raw and not fx and reason,'Document the cost basis / 按成本计量须说明依据且不填价格和汇率')
            target=g['cny']
        else:
            amount=minor(raw)
            require(amount>=0 and (amount or reason),'Document a zero valuation / 市值不得为负，零市值须说明依据')
            if method=='usd':
                require(re.fullmatch(r'[0-9]{1,5}(?:\.[0-9]{1,8})?',fx) and Decimal(fx)>0,
                        'Positive USD/CNY rate required / 请输入有效的美元兑人民币汇率')
                rate=Decimal(fx)
                require(common_rate is None or common_rate==rate,'Conflicting USD/CNY rates / 同批美元估值汇率须一致')
                common_rate=rate
                target=int((amount*rate).to_integral_value(rounding=ROUND_HALF_UP))
            else:
                require(not fx,'No FX for CNY / 人民币估值无需填汇率')
                target=amount
        delta=target-g['carrying']
        require(0<=target<=MAX,'Target amount too large / 目标金额超限')
        totals.append(dict(g,method=method,value=raw,rate=fx,reason=reason,target=target,delta=delta))
        lines.extend(posting(g['asset'],delta))
    amount=sum(abs(r['delta']) for r in totals)
    require(amount<=MAX and (not lines or ledger.balanced(lines)),'Unbalanced or too large / 凭证不平或超限')
    ref={k:s[k] for k in ('day','book','entity','signature','revision')}
    ref.update(number=number,source=evidence,rows=totals)
    v=dict(security=ref,day=s['day'],amount=amount,memo='证券估值 / Securities · '+s['entity'],
           original=None,lines=lines,noEntry=not bool(lines))
    return dict(v,signature=stamp(v))

def validate(db,f,item):
    v=item['payload']
    ref=v['security']
    p=dict(ref,rows=[{k:r[k] for k in ('key','method','value','rate','reason')} for r in ref['rows']])
    result=trial(state(db,f,p,skip=item.get('id','')),p)
    require(stamp(result)==stamp(v),'Changed valuation basis / 证券估值依据已变化，请退回重制',409)

def submit(db,f,actor,s,v):
    ref=v['security']
    live=[c for c in s['certificates'] if c['current'] and c['status']!='returned']
    require(not any(c['status']=='pending' for c in live) and (not v['noEntry'] or not live),
            'Already submitted / 已有证券估值核对在途或生效',409)
    require(not one(db,'select 1 from security_checks where fund=? and number=?',f,ref['number']) and
            not one(db,"select 1 from actions where fund=? and kind='manual' and number=?",f,ref['number']),
            'Source number used / 编号已使用',409)
    if not v['noEntry']:return create(db,f,actor,'manual',ref['number'],v)
    ident=uid()
    sig=stamp([f,actor,ident,v,s['version']])
    db.execute('insert into security_checks values(?,?,?,?,?,?,?,?,?,?)',
               (ident,f,encode(s['book']),s['day'],ref['number'],actor,now(),s['version'],sig,encode(v)))
    audit(db,actor,'提交证券估值核对',ref['number'],f,sig)
    return dict(id=ident,signature=sig,status='pending',noEntry=True)

def decide(db,f,actor,p):
    a=one(db,'select * from security_checks where fund=? and id=?',f,p.get('id'))
    require(a,'Unknown security review / 证券核对不存在',404)
    require(a['maker']!=actor,'Cannot review your own valuation / 经办人不能自审',403)
    ok=p.get('accept')
    require(type(ok) is bool and a['signature']==p.get('signature') and
            not one(db,'select 1 from security_decisions where certificate=?',a['id']),
            'Review changed / 核对状态已变化',409)
    if ok:
        v=json.loads(a['payload'])
        require(a['signature']==stamp([f,a['maker'],a['id'],v,a['version_hash']]),
                'Evidence changed / 估值底稿已变化',409)
        validate(db,f,dict(payload=v))
        note=''
    else:note=clean(p.get('note'),'Reason / 退回原因',200)
    db.execute('insert into security_decisions values(?,?,?,?,?)',(a['id'],actor,int(ok),note,now()))
    audit(db,actor,'核准证券估值核对' if ok else '退回证券估值核对',a['number'],f,a['signature'])
    return dict(id=a['id'],status='approved' if ok else 'returned',noEntry=True)

def sheet(s,v):
    from openpyxl import Workbook
    wb=Workbook()
    out=wb.active
    out.title='Valuation'
    fields=['key','asset','name','code','account','currency','quantity','usd','cny','adjustment','carrying',
            'method','value','rate','reason','target','delta']
    ledger.append(out,fields)
    for row in (v['security'] if v else s)['rows']:ledger.append(out,[row.get(k) for k in fields])
    meta=wb.create_sheet('Evidence')
    for k in ('book','entity','day','revision','signature'):ledger.append(meta,[k,s[k]])
    ledger.append(meta,['Amounts','USD and CNY balances, carrying values, adjustments, target and delta in cents. Input value in major units.'])
    if v:
        for k in ('source','number'):ledger.append(meta,[k,v['security'][k]])
        ledger.append(meta,['Trial SHA-256',v['signature']])
        journal=wb.create_sheet('Entries')
        cols=('asset','account','dr_cr','amount_cents')
        ledger.append(journal,list(cols))
        for l in v['lines']:ledger.append(journal,[l[c] for c in cols])
    return ledger.excel(wb)

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review','read'),'Accounting only / 限账务岗位',403)
    require(path in ('mark_state','mark_preview','mark_excel','mark_submit','mark_decide'),
            'Unknown valuation request / 未知证券估值操作',404)
    actor=user['id']
    if path=='mark_decide':
        require(role=='review','Reviewer required / 仅复核人可核准',403)
        return decide(db,f,actor,p)
    if path in ('mark_preview','mark_submit'):require(role=='prepare','Preparer required / 仅经办可送审',403)
    if path=='mark_excel':require(role!='read','Download forbidden / 查询岗不可导出',403)
    s=state(db,f,p,reader=role=='read')
    if path=='mark_state':return s
    require(p.get('signature')==s['signature'],'Refresh valuation / 估值持仓已变更，请刷新',409)
    v=trial(s,p) if path!='mark_excel' or 'rows' in p else None
    if path=='mark_preview':return v
    if v:require(v['signature']==p.get('previewSignature'),'Recalculate valuation / 请重新试算证券估值',409)
    if path=='mark_submit':return submit(db,f,actor,s,v)
    audit(db,actor,'导出证券估值底稿',s['day'],f,(v or s)['signature'])
    return sheet(s,v),'FundHarbor-securities-'+s['day']+'.xlsx'

def checks(db,f,items,dt):
    """An FX close alone does not certify securities. Confirm prices at the reporting date."""
    prior=[a for a in items if a['posted'] and a['payload']['day']<=dt]
    entities={}
    for a in prior:
        v=a['payload']
        if not investment(v) and not link(v):continue
        meta=link(v) or source(v)
        entities[meta['book']]=meta.get('entity') or str(meta['book'])
    output=[]
    for b,entity in entities.items():
        rows,version=positions(prior,b,dt)
        if not rows:continue
        known=marked(prior,b)
        same=next((a for a in known if a['payload']['day']==dt),None)
        signed=next((a for a in attested(db,f,b,dt,version) if a['current'] and a['status']=='approved'),None)
        mark=same['payload']['security'] if same else signed['security'] if signed else {}
        required=bool(known) or bool(one(db,"""select 1 from security_checks c join security_decisions d
                on d.certificate=c.id and d.accepted=1 where c.fund=? and c.book=? and c.day<=?""",f,encode(b),dt))
        status='approved' if mark else 'missing'
        if external_marks(items,b,dt):status='conflict'
        accepted={r['key']:r for r in mark.get('rows',[])}
        if mark and ({r['key'] for r in rows}!=set(accepted) or
                   any(accepted[r['key']]['target']!=r['carrying'] for r in rows)):status='conflict'
        for row in rows:
            source_row=accepted.get(row['key'],{})
            row['method']=source_row.get('method','')
            if source_row:
                row['name']=source_row['name']
                row['quantity']=source_row['quantity']
                row['currency']=source_row['currency']
        msg=''
        if status=='missing':msg=f'Securities valuation required · {entity} · {dt} / 请完成证券估值或无差额核对 · {entity} · {dt}'
        if status=='conflict':msg=f'Securities adjustment conflict · {entity} / 存在独立估值余额或与签核金额不符 · {entity}'
        output.append(dict(entity=entity,status=status,issue=msg,required=required or status=='conflict',positions=rows,
                           version=version,number=mark.get('number',''),signature=same['payload']['signature'] if same else
                           signed['signature'] if signed else ''))
    return sorted(output,key=lambda x:(x['entity'],x['version']))

def require_values(db,f,items,dt):
    issues=[r['issue'] for r in checks(db,f,items,dt) if r['issue']]
    require(not issues,' | '.join(issues),409)
