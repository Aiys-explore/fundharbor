"""RMB quarterly capital calls. Store all amounts in fen and rates in basis points."""
import json
import re
from datetime import date
from decimal import Decimal,ROUND_HALF_UP
from core import Error,require,clean,now,uid,audit,one,many,encode,digest

LABEL={'op':'运营事项','interest':'合同要素','capital':'缴款通知','journal':'收款凭证','manual':'记账凭证'}

def money(v, positive=False):
    require(isinstance(v,str) and re.fullmatch(r'\d{1,12}(?:\.\d{1,2})?',v),'请输入最多 12 位整数和 2 位小数的非负数')
    amount=int(Decimal(v)*100)
    require(not positive or amount>0,'金额需大于零')
    return amount

def day(s):
    require(isinstance(s,str) and re.fullmatch(r'\d{4}-\d\d-\d\d',s),'日期格式应为 YYYY-MM-DD')
    return date.fromisoformat(s).isoformat()

def interest(p):
    kind=p['kind']
    require(kind in ('LP','GP'),'投资关系类别错误')
    rate=money(p['rate'])
    require(rate<=10000,'费率不得超过 100%')
    return dict(name=clean(p['name'],'投资者'),code=clean(p['code'],'合同编号',40),kind=kind,
                commit=money(p['commit'],True),rate=rate,clause=clean(p['clause'],'合同依据',220),
                effective=day(p['effective']))

def unpack(row):
    a=dict(row)
    a['payload']=json.loads(a['payload'])
    return a

def find(db,f,i):
    row=one(db,'select * from actions where id=? and fund=?',i,f)
    require(row,'该记录不存在于当前基金',404)
    return unpack(row)

def listing(db,f):
    return [unpack(r) for r in many(db,'''select a.*,u.name as author,r.name as checker,
        (select seq from postings z where z.item=a.id) as posted from actions a
        join users u on a.creator=u.id left join users r on a.reviewer=r.id
        where a.fund=? order by a.rowid desc''',f)]

def preview(db,f,p):
    number=clean(p.get('number'),'缴款编号',40)
    quarter=p.get('quarter','')
    require(type(quarter) is str and re.fullmatch(r'20\d\d-Q[1-4]',quarter),'请填写正确季度')
    start=f"{quarter[:4]}-{1+3*(int(quarter[-1])-1):02d}-01"
    due=day(p.get('due'))
    amount=money(p.get('investment'))
    fee=p.get('fee')
    require(type(fee) is bool and (amount or fee),'至少选择一种缴款用途')
    from contracts import next_quarter,rules_index,rule_at,fee_schedule,allocations
    from operations import checks,admissible
    entries=listing(db,f)
    approved=[a for a in entries if a['kind']=='interest' and a['status']=='approved' and a['payload']['effective']<=due]
    eligible=checks(entries,due)
    approved.reverse()
    require(approved,'请先录入并复核生效的投资关系')
    excluded=p.get('excluded',[])
    require(type(excluded)==list and all(type(x)==str for x in excluded) and
            len(set(excluded))==len(excluded) and set(excluded)<={a['id'] for a in approved},'Check exclusions / 请核对排除的合同')
    reason=clean(p.get('exclusionReason'),'Exclusion terms / 排除依据',350) if excluded else ''
    rules=rules_index(entries)
    stop=next_quarter(start)
    require(p.get('feeMode','quarter') in ('quarter','contract'),'Check fee mode / 费用模式错误')
    segmented=p.get('feeMode')=='contract' or any(r['day']<stop for group in rules.values() for r in group)
    receipts=allocations(entries,stop).values() if fee and segmented else ()
    rows=[]
    for a in approved:
        if a['id'] in excluded:continue
        v=a['payload']
        require(not fee or segmented or v['effective']<=start,'本季中途生效的合同需分段计费，当前版请单独核对')
        require(admissible(eligible.get(a['id']),due),'KYC missing or expired / 存在未准入、暂停或已到期合同，请核对缴款日',409)
        row=dict(v,interest=a['id'],version=a['version'],fee=0)
        group=rules.get(a['id'],[])
        if segmented or group:
            rule=rule_at(row,group,due)
            row.update(paymentOrder=rule['paymentOrder'],paymentRule=rule['id'])
        if fee and segmented:
            parts=fee_schedule(row,group,receipts,start,stop)
            row.update(feeSegments=parts,fee=sum(r['amount'] for r in parts))
        elif fee:
            row['fee']=(v['commit']*v['rate']+20000)//40000
        rows.append(row)
    require(rows,'到期日无已生效的投资关系')
    total=sum(r['commit'] for r in rows)
    require(total<=9000000000000000,'认缴合计超出当前版支持范围')
    existing={}
    in_scope={r['interest'] for r in rows}
    for a in listing(db,f):
        if a['kind']!='capital' or a['status']=='void' or a['number'].casefold()==number.casefold():
            continue
        x=a['payload']
        require(not (fee and x['fee'] and x['quarter']==quarter and any(r['interest'] in in_scope for r in x['rows'])), '本季已有管理费批次，不能重复调用',409)
        for line in x['rows']:
            i=line['interest']
            existing[i]=existing.get(i,0)+line['investment']
    # Largest remainder method, equal fractions break by contract sequence.
    splits=[divmod(amount*r['commit'],total) for r in rows]
    left=amount-sum(q for q,_ in splits)
    plus=set(sorted(range(len(rows)),key=lambda i:-splits[i][1])[:left])
    for i,r in enumerate(rows):
        r['investment']=splits[i][0]+int(i in plus)
        r['due']=r['investment']+r['fee']
        require(r['investment']+existing.get(r['interest'],0)<=r['commit'],r['name']+' 超出系统内登记的剩余认缴额度')
    net=sum(r['due'] for r in rows)
    require(0<net<=9000000000000000,'应缴总数为零或超出范围')
    result=dict(number=number,quarter=quarter,due=due,investment=amount,fee=fee,rows=rows,total=net)
    if segmented:result['feeMode']='contract'
    if excluded:result.update(excluded=excluded,exclusionReason=reason)
    result['signature']=digest(encode(result).encode())
    return result

def snapshot(db,item):
    db.execute('insert into revisions values(?,?,?)',(item['id'],item['version'],encode(item)))

def create(db,f,actor,kind,number,payload):
    i=uid()
    db.execute('insert into actions(id,fund,kind,number,payload,creator,dt) values(?,?,?,?,?,?,?)',
               (i,f,kind,number,encode(payload),actor,now()))
    item=find(db,f,i)
    snapshot(db,item)
    audit(db,actor,'提交'+LABEL[kind],number,f,'R1')
    return item

def change(db,f,actor,role,path,p,*,je_index=None):
    item=find(db,f,p['id'])
    require(item['kind']!='op','Use the operations review / 请在运营页面复核',403)
    v=item['version']
    require(type(p.get('version')) is int and p['version']==v,'记录已更新，请刷新后核对',409)
    reviewer=None
    if path=='journal_return':
        require(role=='review' and actor!=item['creator'],'Independent reviewer required / 仅独立复核人可退回',403)
        require(item['kind'] in ('manual','journal') and item['status']=='approved' and
                not one(db,'select 1 from postings where item=?',item['id']),
                'Only unposted approvals can be returned / 只能退回已核准未过账的凭证',409)
        status,reviewer,message,note='returned',actor,'过账前退回',clean(p.get('note'),'退回原因',200)
    elif path=='decision':
        require(role=='review' and actor!=item['creator'],'必须由另一名复核人操作',403)
        require(item['status']=='pending','该版本已处理',409)
        require(type(p['accept']) is bool,'决策无效')
        if p['accept'] and item['payload'].get('security'):
            from security_marks import validate
            validate(db,f,item)
        if p['accept'] and item['payload'].get('original'):
            from security_marks import guard_reversal
            guard_reversal(find(db,f,item['payload']['original']),listing(db,f),item['payload']['day'])
        if p['accept'] and (item['payload'].get('reverse_je') or item['payload'].get('reverse_basis')):
            from basis import reverse_allowed
            reverse_allowed(find(db,f,item['payload']['original']),listing(db,f),item['payload']['day'])
        if p['accept'] and item['payload'].get('reverse_je'):
            from je_inventory import can_reverse
            can_reverse(dict(je=item['payload']['reverse_je']),listing(db,f),item['payload']['day'])
        if p['accept'] and item['payload'].get('basis'):
            from basis import validate
            validate(db,f,item)
        if p['accept'] and item['payload'].get('je'):
            from je_workspace import current
            current(db,f,item['payload'],je_index)
        if p['accept'] and item['kind']=='journal':
            check_contribution(listing(db,f),item['payload'],item['id'])
        if p['accept'] and item['kind']=='capital':
            x=item['payload']
            current=preview(db,f,dict(x,investment=str(Decimal(x['investment'])/100)))
            require(current['signature']==x['signature'],'合同范围已变化，请退回并由经办人撤销后重新试算',409)
        status='approved' if p['accept'] else 'returned'
        reviewer=actor
        message='通过' if p['accept'] else '退回'
        note='' if p['accept'] else clean(p.get('note'),'退回原因',200)
    else:
        require(role=='prepare' and actor==item['creator'],'仅原经办可重提或撤回',403)
        if path=='void':
            require(item['status'] in ('pending','returned'),'已生效的记录不可撤销',409)
            status,message,note='void','撤销',clean(p.get('note'),'原因',200)
        else:
            require(item['status']=='returned','仅退回记录可重提',409)
            status,message,note='pending','重提',clean(p.get('note','原资料重新确认'),'重提说明',200)
            if path=='correct':
                require(item['kind']=='journal','仅支持更正退回的收款')
                note=clean(p.get('note'),'更正说明',200)
                payload=journal_payload(db,f,p,item)
                db.execute('update actions set payload=? where id=?',(encode(payload),item['id']))
                message='更正并重提'
    db.execute('update actions set status=?,version=version+1,note=?,reviewer=? where id=? and version=?',
               (status,note,reviewer,item['id'],v))
    updated=find(db,f,item['id'])
    snapshot(db,updated)
    audit(db,actor,message+LABEL[item['kind']],item['number'],f,'R'+str(v+1)+' '+note)
    return updated

def balances(items):
    result={}
    for a in items:
        if a['kind']=='capital' and a['status']=='approved':
            result[a['id']]={r['interest']:dict(cleared=0,pending=0,remaining=r['due']) for r in a['payload']['rows']}
    reversed_ids={a['payload']['original'] for a in items if a.get('posted') and a['payload'].get('original')}
    for a in items:
        if a['kind']=='journal' and a['status']!='void' and a['id'] not in reversed_ids:
            v=a['payload']
            line=result[v['capital']][v['interest']]
            line['cleared' if a['status']=='approved' else 'pending']+=v['amount']
            line['remaining']-=v['amount']
    return result

def check_contribution(items,v,ignore=None):
    """Reserve all unsettled receipts. A reversal frees capacity only on its posting day."""
    key=v['capital'],v['interest']
    cap=next(r['due'] for a in items if a['id']==key[0] for r in a['payload']['rows'] if r['interest']==key[1])
    changes={v['day']:v['amount']}
    for a in items:
        x=a['payload']
        if a['id']==ignore or (x.get('capital'),x.get('interest'))!=key:continue
        if a['kind']=='journal' and a['status']!='void':n=x['amount']
        elif x.get('original') and a.get('posted'):n=-x['amount']
        else:continue
        changes[x['day']]=changes.get(x['day'],0)+n
    running=0
    for dt,n in sorted(changes.items()):
        running+=n
        require(0<=running<=cap,'Contribution exceeds capacity on '+dt+' / 该日实缴超过可匹配额度，请核对收款与冲销日期',409)

def journal_payload(db,f,p,old=None):
    from je0092 import close_balanced
    source=clean(p.get('source'),'银行流水编号',64).upper()
    if old:
        require(source==old['number'],'更正时须保留原始银行流水编号')
    else:
        require(not one(db,"select id from actions where fund=? and kind='journal' and number=?",f,source),
                '该笔银行流水编号已被登记',409)
    from ledger import guard
    guard(db,f,day(p['day']))
    from operations import guard_receipt
    guard_receipt(db,f,p['day'])
    require(not any(a['kind']=='op' and a['status'] not in ('returned','void') and a['payload'].get('bank')==source for a in listing(db,f)),
            '该笔银行流水编号已被登记',409)
    amount=money(p['amount'],True)
    call=find(db,f,p['capital'])
    require(call['kind']=='capital' and call['status']=='approved','请先完成缴款复核')
    interest_id=p['interest']
    line=next((r for r in call['payload']['rows'] if r['interest']==interest_id),None)
    require(line,'该户不属于当前批次')
    records=[r for r in listing(db,f) if not old or r['id']!=old['id']]
    bal=balances(records)[call['id']][interest_id]
    require(amount<=bal['remaining'],'本次金额超过可匹配余额，请先核对未决款项')
    # RMB-only candidate. No FX rates or USD figures are posted or persisted.
    lines=[dict(dr_cr=side,currency='CNY',amount_cents=amount,account=account)
           for side,account in (('D','银行存款'),('C','投资人来款待分配'))]
    require(close_balanced({'lines':[dict(line,usd_cents=0) for line in lines]}),'凭证不平')
    v=dict(capital=call['id'],call=call['number'],interest=interest_id,code=line['code'],
           name=line['name'],source=source,day=day(p['day']),amount=amount,lines=lines)
    check_contribution(records,v)
    return v

def request(db,user,role,f,path,p,*,scope='all'):
    actor=user['id']
    if path in ('ops','op_report','op_preview','op_submit','op_review','op_void','op_return'):
        from operations import handle
        return handle(db,user,role,f,path,p,scope=scope)
    if path=='financials' or path.startswith('financial_'):
        from financials import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('group_'):
        from consolidation import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('equity_'):
        from equity_compare import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('mark_'):
        from security_marks import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('vehicle_'):
        from vehicles import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('signing_'):
        from signing import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('bank_'):
        from bank_match import handle
        result=handle(db,user,role,f,path,p)
        if path in ('bank_submit','bank_review'):
            action='提交对账批次' if path=='bank_submit' else '核签对账批次' if p['accept'] else '退回对账批次'
            audit(db,actor,action,result['id'],f,result['signature'])
        if path=='bank_excel':
            audit(db,actor,'导出对账批次',p['id'],f,p['signature'])
        return result
    if path in ('shadow_preview','shadow_book','shadow_mapping','shadow_template'):
        from shadow import handle
        return handle(db,user,role,f,path,p)
    if path.startswith('basis_'):
        from basis import handle
        return handle(db,user,role,f,path,p)
    if path in ('native_trial','native_excel'):
        from native_books import handle
        return handle(db,user,role,f,path,p)
    if path=='je_workspace':
        from je_workspace import handle
        return handle(db,user,role,f,p)
    if path.startswith('je_'):
        from je_link import handle
        return handle(db,user,role,f,path,p)
    if path in ('ledger','post','close','book','manual','reverse'):
        from ledger import handle
        return handle(db,user,role,f,path,p)
    if path.startswith(('batch_','mail_')):
        from delivery import handle
        return handle(db,user,role,f,path,p)
    if path in ('sheet','template','assemble','artifact','sign','convert','outlook','draft_check','draft_decision'):
        from packets import handle
        return handle(db,user,role,f,path,p)
    if path=='export':
        from exports import export
        return export(db,f,user,role,p)
    if path=='state':
        items=listing(db,f)
        from team import domain
        ledger=scope in ('all','ledger')
        delivery=scope in ('all','delivery')
        operations=scope in ('all','investor','operations','ledger')
        distributions=[dict(id=a['id'],number=a['number'],day=a['payload']['day'],rows=a['payload']['rows'])
            for a in items if a['kind']=='op' and a['posted'] and a['payload']['type']=='distribution']
        opsPending=sum(1 for a in items if a['kind']=='op' and scope in ('all',domain(a)) and
                       (a['status']=='pending' or (a['status']=='approved' and a['payload']['lines'] and not a['posted'])))
        linkedJournals=[]
        if ledger and role!='ir':
            for a in items:
                if a['kind']!='op' or a['status']!='approved' or not a['payload']['lines']:continue
                summary={k:a['payload'][k] for k in ('memo','lines','day','type')}
                summary['amount']=sum(l['amount_cents'] for l in summary['lines'] if l['dr_cr']=='D')
                linkedJournals.append(dict(a,payload=summary))
        from operations import checks,admissible
        at=date.today().isoformat()
        checked=checks(items,at)
        all_balances=balances(items)
        reversed_ids={a['payload']['original'] for a in items if a['posted'] and a['payload'].get('original')}
        items=[a for a in items if a['kind']!='op' and not (role=='ir' and a['kind']=='manual')]
        if scope!='all':
            # A posting or document preparer needs approved calls, never the full investor queue.
            items=[a for a in items if domain(a)==scope or
                   (scope in ('ledger','delivery') and a['kind']=='capital' and a['status']=='approved')]
            if scope not in ('ledger','investor','delivery'):all_balances={}
        if role=='read':
            for item in items:
                if item['kind']!='manual':continue
                item['payload'].pop('signature',None)
                item['payload'].pop('basis',None)
                item['payload'].pop('reverse_basis',None)
                item['payload'].pop('security',None)
                item['payload'].pop('reverse_security',None)
                for field in ('je','reverse_je'):
                    if field in item['payload']:
                        ref=item['payload'][field]
                        item['payload'][field]={k:ref[k] for k in ('key','number','entity','rate')}
        for a in items:
            if a['kind']=='interest':
                a['admitted']=bool(a['payload']['effective']<=at and admissible(checked.get(a['id']),at))

        for item in items:item['reversed']=item['id'] in reversed_ids
        histories={}
        for row in many(db,"""select r.id,r.snapshot from revisions r join actions a on a.id=r.id
                    where a.fund=? and a.kind='journal' and r.version<a.version order by r.version desc""",f) if ledger else ():
            old=json.loads(row['snapshot'])
            v=old['payload']
            histories.setdefault(row['id'],[]).append(dict(version=old['version'],status=old['status'],note=old['note'],
                day=v['day'],call=v['call'],code=v['code'],name=v['name'],amount=v['amount']))
        periods=many(db,'select cutoff,signature,dt from periods where fund=? order by cutoff desc',f) if ledger or delivery or scope=='reporting' else []
        from packets import overview
        return dict(user,fund=f,role=role,items=items,balances=all_balances,histories=histories,periods=periods,
                    linkedJournals=linkedJournals,opsPending=opsPending if operations and role in ('prepare','review') else 0,
                    distributions=distributions if delivery and role in ('prepare','review') else [],
                    packets=overview(db,f,role) if delivery else [])
    if path in ('decision','resubmit','void','correct','journal_return'):
        return change(db,f,actor,role,path,p)
    require(role=='prepare','当前用户不是本基金经办人',403)
    if path=='journal':
        v=journal_payload(db,f,p)
        return create(db,f,actor,path,v['source'],v)
    if path=='interest':
        v=interest(p)
        return create(db,f,actor,path,v['code'],v)
    if path in ('capital','preview'):
        v=preview(db,f,p)
        if path=='preview':return v
        require(v['signature']==p.get('signature'),'取数或分摊发生变化，请重新试算',409)
        return create(db,f,actor,path,v['number'],v)
    raise Error(404,'操作不存在')

