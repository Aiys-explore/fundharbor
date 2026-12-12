"""Authenticated transfer from 0092 into the fund journal, with USD and original-currency evidence."""
import re
from decimal import Decimal,ROUND_HALF_UP
from core import require,one,clean,digest,audit
from flow import listing,find,day,create,change
import accounts,ledger,carry
from je_workspace import load,vouchers,linked,canonical,engine

def overview(db,f,role):
    data,ctrl=load(db,f)
    rows=listing(db,f)
    used=linked(rows)
    source=vouchers(data)
    mappings={}
    rates={}
    for a in reversed(list(used.values())):
        v=a['payload']
        mappings.setdefault(v['je']['book'],{}).update({str(l['native_code']):l['account'] for l in v['lines']
                                                       if not l.get('fair_leg') and not l.get('translation')})
        rates[v['day']]=dict(rate=v['je']['rate'],source=v['je']['source'])
    from basis import opening
    cut={b['id']:a['payload']['day'] for b in data['stores']['books'] if (a:=opening(rows,b['id']))}
    for key,v in source.items():
        a=used.get(key)
        v.update(status=a['status'] if a else 'available',posted=a['posted'] if a else None,
                 item=a['id'] if a else '',version=a['version'] if a else 0,
                 total=sum(l['usd_cents'] for l in v['lines'] if l['dr_cr']=='D'))
        if not a and (v.get('historical') or v['day']<=cut.get(v['book'],'')):v['status']='archived'
        if a:
            v.update(base=a['payload']['amount'],author=a['author'],checker=a['checker'],
                     converted=a['payload']['lines'],sourceRevision=a['payload']['je']['revision'],rate=a['payload']['je']['rate'],rateSource=a['payload']['je']['source'])
        if role=='read':
            for field in ('sourceRows','refs','reason','evidence','proof','position','rateSource','memo'):v.pop(field,None)
            fields=('dr_cr','code','account','currency','amount_cents','usd_cents','native_code','native_currency','native_cents')
            for key2 in ('lines','converted'):
                if key2 in v:v[key2]=[{k:l[k] for k in fields if k in l} for l in v[key2]]
    chart=accounts.categories(rows,'9999-12-31')
    stores=data['stores']
    return dict(revision=data['_rev'],books=[dict(id=b['id'],name=b['name'],period=b.get('period_kind',''),
             locked=ctrl.get('book_locks',{}).get(b['id'],{}).get('cutoff','')) for b in stores['books']],
        chart=[x for k,x in chart.items() if k not in accounts.CONTROLLED],
        coa=[dict(book=x['book_id'],code=str(x['code']),name=x.get('name','')) for x in stores['coa']],
        vouchers=list(source.values()),rates={} if role=='read' else rates,mappings=mappings,
        mapping=mappings.get(stores['books'][0]['id'],{}) if len(stores['books'])==1 else {},cutoff=ledger.cutoff(db,f),
        sources=len(stores['sources']),flows=len(stores['flows']),investments=len(engine.investment_rows(data)),
        qualityIssues=len(stores['quality_issues']))

def translate(original,rate,mapping,chart):
    require(engine.close_balanced(dict(lines=original)),'Original JE not balanced / 原币或美元借贷不平',409)
    result=[]
    for l in original:
        code=str(l['code'])
        name=mapping.get(code)
        require(isinstance(name,str) and name in chart,'Missing mapping / 请映射已生效科目 '+code)
        require(name not in accounts.CONTROLLED,'Use linked transactions / 计提、分配应付和补偿款须经分户业务生成',409)
        require(l['currency']!='USD' or l['amount_cents']==l['usd_cents'],'USD amount mismatch / 美元原币金额错误')
        require(l['amount_cents'] or l['usd_cents'],'Empty JE line / 原分录金额为空')
        result.append(dict(account=name,currency='CNY',dr_cr=l['dr_cr'],amount_cents=0,
            native_code=code,native_currency=l['currency'],native_cents=l['amount_cents'],usd_cents=l['usd_cents'],
            desc=str(l.get('desc',''))[:500]))
    for side in ('D','C'):
        group=[l for l in result if l['dr_cr']==side]
        exact=[l['usd_cents']*rate for l in group]
        target=int(sum(exact,Decimal(0)).quantize(1,rounding=ROUND_HALF_UP))
        require(0<=target<=9007199254740991,'CNY out of range / 折算金额超出范围')
        for l,n in zip(group,exact):l['amount_cents']=int(n)
        left=target-sum(int(x) for x in exact)
        for i in sorted(range(len(group)),key=lambda i:-(exact[i]%1))[:left]:group[i]['amount_cents']+=1
    require(ledger.balanced(result),'Translated JE not balanced / 人民币折算不平',409)
    require(len({l['account'] for l in result})>1,
            'Mapping collision / 借贷全部映射到同一科目，请核对科目映射',409)
    return result

def preview(db,f,p):
    data,_=load(db,f)
    require(type(p.get('revision')) is int and p['revision']==data['_rev'],'JE version changed / JE 版本已变化',409)
    ids=p.get('keys')
    require(type(ids) is list and 1<=len(ids)<=500 and all(type(k) is str for k in ids) and len(set(ids))==len(ids),
            'Select 1–500 distinct vouchers / 请选择 1–500 张不重复凭证')
    mapping=p.get('mapping')
    require(type(mapping) is dict and isinstance(p.get('rates'),list),'Missing FX or chart / 未提供汇率或科目')
    rates={}
    for r in p['rates']:
        dt=day(r['day'])
        require(dt not in rates and isinstance(r['rate'],str) and re.fullmatch(r'[0-9]{1,5}(\.[0-9]{1,8})?',r['rate'])
                and Decimal(r['rate'])>0,'Invalid or duplicate rate / 每日汇率须唯一且为正数，最多 8 位小数')
        rates[dt]=(Decimal(r['rate']),clean(r['source'],'FX source / 汇率依据',160))
    items=listing(db,f)
    used=linked(items)
    allv=vouchers(data)
    out=[]
    books=set()
    charts={}
    existing_rates={}
    for prior in used.values():
        old=prior['payload']
        existing_rates.setdefault(old['day'],set()).add(Decimal(old['je']['rate']))
    import je_inventory
    for key in je_inventory.order(allv,ids):
        require(key in allv,'Unknown JE voucher / 原账套中无此凭证',409)
        require(key not in used,'Already submitted / 凭证已送审或已过账',409)
        v=allv[key]
        books.add(v['book'])
        require(not v['historical'],'Historical reference only / 历史参考凭证不得二次导入',409)
        dt=day(v['day'])
        from basis import check_day
        check_day(items,v['book'],dt)
        if dt not in charts:
            ledger.guard(db,f,dt)
            carry.protect(items,dt)
            charts[dt]=accounts.categories(items,dt)

        require(dt in rates,'Missing daily FX / 缺少当日汇率 '+dt)
        rate,source=rates[dt]
        if dt in existing_rates:
            require(existing_rates[dt]=={rate},'Conflicting FX / 与同日已送审汇率冲突',409)

        converted=translate(v['lines'],rate,mapping,charts[dt])
        amount=sum(x['amount_cents'] for x in converted if x['dr_cr']=='D')
        ref={k:v[k] for k in ('key','book','entity','number','family','evidence','refs','reason','sourceRows')}
        ref.update(rate=format(rate,'f'),source=source,revision=data['_rev'],proof=v['proof'])
        row=dict(je=ref,day=dt,memo=str(v['memo'])[:500],lines=converted,amount=amount,original=None)
        je_inventory.prepare(allv,used,items,row,charts[dt])
        if row['je'].get('inventory'):
            from security_marks import prepare_trade
            prepare_trade(row,v['position'],items,out)
        out.append(row)
        used[key]=dict(payload=row,posted=True,id='preview:'+key)
    require(len(books)==1,'One entity at a time / 每批仅可选择同一核算主体')
    return dict(rows=out,debit=sum(v['amount'] for v in out),credit=sum(l['amount_cents'] for v in out for l in v['lines'] if l['dr_cr']=='C'),
                signature=digest(canonical([f,data['_rev'],out])))

def issues(db,f,through):
    data,control=load(db,f)
    from basis import opening
    history=listing(db,f)
    used=linked(history)
    anchors={x['id']:a['payload']['day'] for x in data['stores']['books'] if (a:=opening(history,x['id']))}
    from je_inventory import closing_issues
    idx=vouchers(data)
    problems=['JE 0092 · '+v['number'] for k,v in idx.items()
              if anchors.get(v['book'],'')<v['day']<=through and not v['historical'] and k not in used]
    problems.extend(closing_issues(history,idx,through))
    # Source-based books require the desk's own reconciliation and review first.
    # Pure manual work is controlled by the fund's reviewer and posting guard.
    for book in data['stores']['books']:
        bid=book['id']
        seal=control.get('book_locks',{}).get(bid,{}).get('cutoff','')
        if seal>=through:continue
        source=engine.period_rows(data,bid,through)
        rows=source['flows']+source['checkpoints']+[x['value'] for x in source['meta'] if x['key']!='inv.fx']
        if any(not engine.investment_date(x.get('date')) or x['date']>seal and
               x['date']>=book.get('operating_start','') for x in rows):
            problems.append('JE 0092 · '+book['name']+' · 原账套待封存 / Reconcile and close source book')
    return problems

def book(db,f,m):
    from openpyxl import Workbook
    s=ledger.view(db,f,m)
    w=Workbook()
    a=w.active
    a.title='原币与本位币'
    ledger.append(a,['基金凭证','主体','原编号','日期','分录','原科目','科目','方向','币种','原币','USD','人民币汇率','人民币','汇率依据','原版次','凭证指纹','原件行','经办','复核','过账','流水内部 ID','原表','原文件 SHA-256'])
    tb=w.create_sheet('试算平衡')
    ledger.append(tb,['科目','期初','借','贷','期末'])
    for x in s['accounts']:ledger.append(tb,[x['name'],*[x[k]/100 for k in ('opening','debit','credit','closing')]])
    ledger.append(tb,['合计',0,s['debit']/100,s['credit']/100,0])
    totals={}
    for entry in s['entries']:
        ref=entry.get('je') or entry.get('basis') or entry.get('security') or {}
        for i,l in enumerate(entry['lines'],1):
            cur=l.get('native_currency','CNY')
            n=l.get('native_cents',l['amount_cents'])
            usd=l.get('usd_cents')
            ledger.append(a,['JE-%06d'%entry['seq'],ref.get('entity',''),ref.get('number',entry['source']),entry['day'],i,
               l.get('native_code'),l['account'],l['dr_cr'],cur,n/100,None if usd is None else usd/100,
               float(ref['rate']) if 'rate' in ref else None,l['amount_cents']/100,ref.get('source'),ref.get('revision'),ref.get('evidence') or ref.get('signature'),
               ', '.join(str(x.get('source_row') or x.get('row') or '') for x in ref.get('sourceRows',[])),
               entry['maker'],entry['reviewer'],entry['operator'],', '.join(ref.get('refs',[])),
               ', '.join(str(x.get('source_sheet') or '') for x in ref.get('sourceRows',[])),
               ', '.join(str(x.get('source_id') or '') for x in ref.get('sourceRows',[]))])
            key=(l['account'],cur)
            totals.setdefault(key,[0]*6)
            for j,x in enumerate((n,usd or 0,l['amount_cents'])):totals[key][2*j+int(l['dr_cr']=='C')]+=x
    c=w.create_sheet('币种发生额')
    ledger.append(c,['基金科目','币种','原币借','原币贷','美元借','美元贷','人民币借','人民币贷'])
    for (account,ccy),row in sorted(totals.items()):ledger.append(c,[account,ccy,*[x/100 for x in row]])
    g=w.create_sheet('核对')
    for x in [('期间',s['month']),('取数指纹',s['signature']),('范围','已过账凭证。运营模块人民币发生额不虚构美元数。'),
              ('折算','美元分 × 当日人民币汇率，借贷两方分别按合计四舍五入，尾差按余数从大到小分配。'),
              ('成本','投资处置按结转美元成本占账面美元成本的比例转出人民币历史成本，清仓全部转出。折算差额单列汇兑损益。')]:
        ledger.append(g,list(x))
    return ledger.excel(w)

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review','read'),'No accounting access / 无账务权限',403)
    if path=='je_overview':return overview(db,f,role)
    if path=='je_book':
        require(role!='read','Read only / 只读不可导出',403)
        out=book(db,f,p['month'])
        audit(db,user['id'],'JE 多币种导出',p['month'],f,digest(out))
        return out,'JE-0092-'+p['month']+'.xlsx'
    if path in ('je_preview','je_submit'):
        require(role=='prepare','Preparer required / 仅经办岗可送审',403)
        s=preview(db,f,p)
        if path=='je_preview':return s
        require(s['signature']==p.get('signature'),'Preview changed / 请重新试算核对',409)
        result=[]
        for v in s['rows']:
            ref=v['je']
            no='J92-'+ref['key'][:12].upper()+'-'+str(one(db,
                "select count(*) c from actions where fund=? and kind='manual' and number like ?",f,'J92-'+ref['key'][:12]+'-%')['c']+1)
            result.append(create(db,f,user['id'],'manual',no,v))
        return dict(items=result,signature=s['signature'])
    require(role=='review','Reviewer required / 只允许复核岗',403)
    require(path in ('je_review','je_post'),'Unknown JE request / JE 操作不受支持',404)
    records=p.get('records')
    require(type(records) is list and 1<=len(records)<=500 and len({r['id'] for r in records})==len(records),'Invalid batch / 批次无效')
    # Local to this write transaction. JE sources cannot change between these decisions.
    index=vouchers(load(db,f)[0]) if path=='je_post' or p.get('accept') is True else None
    history=listing(db,f) if path=='je_post' else None
    by_id={a['id']:a for a in history} if history is not None else {}
    if history is not None:
        import je_inventory
        selected={}
        for r in records:
            item=by_id.get(r.get('id'))
            ref=item and item['payload'].get('je')
            require(ref and ref['key'] not in selected,'Duplicate or unknown source / 重复或未知的 JE 来源',409)
            selected[ref['key']]=r
        records=[selected[k] for k in je_inventory.order(index,list(selected))]
    result=[]
    for r in records:
        a=find(db,f,r['id'])
        require(a['kind']=='manual' and a['payload'].get('je'),'JE items only / 仅限 JE 原版凭证',409)
        if path=='je_review':
            decision=dict(id=r['id'],version=r['version'],accept=p.get('accept'),note=p.get('note'))
            result.append(change(db,f,user['id'],role,'decision',decision,je_index=index))
        else:
            posted=ledger.handle(db,user,role,f,'post',dict(id=r['id'],version=r['version']),
                                 je_index=index,prior_rows=history)
            by_id[a['id']]['posted']=posted['seq']  # cash controls include earlier posts in this batch
            result.append(posted)
    return dict(items=result)
