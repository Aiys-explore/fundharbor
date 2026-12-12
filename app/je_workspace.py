"""A v4 JE working copy per fund with immutable revisions. No external paths or identities."""
import base64,copy,json,re,zlib
from types import SimpleNamespace
from urllib.parse import quote
from core import Error,require,one,many,encode,digest,audit,now,clean
from flow import listing
from ledger import cutoff
import je_guard as engine

def canonical(o):
    return json.dumps(o,sort_keys=True,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode()

def load(db,f,rev=None,sources=False):
    row=one(db,'select * from je_versions where fund=? and revision=?',f,rev) if rev is not None else one(
        db,'select * from je_versions where fund=? order by revision desc limit 1',f)
    if not row:
        require(rev is None or rev==0,'JE revision not found / 未找到该版本',404)
        return engine.migrate_database(dict(_ver=4,_rev=0,stores={})),dict(format=1,audit=[],book_locks={},closure_format=2,business_format=1)
    raw=zlib.decompress(row['payload'])
    require(digest(raw)==row['checksum'],'Damaged JE snapshot / JE 存档校验失败',409)
    data,ctrl=json.loads(raw)
    if sources:
        for r in data['stores']['sources']:
            item=one(db,'select content from je_sources where fund=? and digest=?',f,r['id'])
            require(item and digest(item['content'])==r['id'],'JE source mismatch / 原件校验失败',409)
            r['content_b64']=base64.b64encode(item['content']).decode()
    return data,ctrl

def save(db,f,actor,data,control,what):
    for r in data['stores']['sources']:
        value=r.pop('content_b64',None)
        if value is not None:
            content=base64.b64decode(value,validate=True)
            require(digest(content)==r['id'],'Invalid source / 原件校验失败',409)
            db.execute('insert or ignore into je_sources values(?,?,?)',(f,r['id'],content))
        else:require(one(db,'select 1 from je_sources where fund=? and digest=?',f,r['id']),'Missing original / 原件缺失',409)
        r.update(content_b64=None,stored_on_server=True)
    raw=encode([data,control]).encode()
    checksum=digest(raw)
    db.execute('insert into je_versions values(?,?,?,?,?,?)',(f,data['_rev'],actor,now(),checksum,zlib.compress(raw,3)))
    audit(db,actor,what,'JE 0092 · R'+str(data['_rev']),f,checksum)

def operator(user):
    # JE's policy editor is local to this preparer's staging area. FH alone controls final approval.
    return dict(login=user['id'],full_name=user['user'],role='admin')

def vouchers(data):
    stores=data['stores']
    books={b['id']:b['name'] for b in stores['books']}
    flows={(x.get('book_id'),str(x['id'])):x for x in stores['flows']}
    events={(x['book_id'],x['value'].get('key')):x for x in stores['meta'] if x['key']=='inv.event'}
    activities={(x['book_id'],str(x['id'])):x for x in stores['meta'] if x['key']=='biz.event'}
    def source(x,book,ref):
        row={k:x.get(k) for k in ('date','amount','bank','acct','source_id','source_row','description','usd')}
        row.update(id=ref,book_id=book,currency=x.get('currency') or x.get('ccy'),
                   source_sheet=x.get('source_sheet') or x.get('sheet_name'),
                   source_row=x.get('source_row') or x.get('row'))
        return row
    seen=set()
    result={}
    for family,rows in [('cash',stores['vouchers']),('investment',engine.journals(data))]:
        for raw in rows:
            v=raw if family=='cash' else raw['value']
            book=raw['book_id']
            number=str(v.get('no') or v.get('key') or v.get('id') or raw['id'])
            key=digest(canonical([book,family,v.get('key') or raw['id']]))[:32]
            require(key not in result and (book,number) not in seen,'Duplicate JE identity / JE 原凭证编号重复',409)
            seen.add((book,number))
            refs=[str(x) for x in v.get('source_ids',[])]
            details=[source(x,book,x['id']) for ref in refs if (x:=flows.get((book,ref)))]
            event=(events.get((book,v.get('key'))) if family=='investment' else
                   activities.get((book,str(v.get('biz_event_id')))) if v.get('biz_event_id') is not None else None)
            financial={k:x for k,x in v.items() if k not in ('_trace','updated_at','created_at')}
            evidence=[book,books[book],financial,details]
            if event:
                record=event['value']
                details.append(source(record,book,event['id']))
                evidence.append({k:x for k,x in record.items() if k not in ('_trace','updated_at','created_at')})
            elif family=='investment' and v.get('source_id'):
                details.append(source(v,book,raw['id']))
            fingerprint=digest(canonical(evidence))
            # Preserve 0.7 evidence identifiers. Separately bind every material source field, including FX.
            inputs=[{k:v for k,v in flows[(book,key)].items() if k not in ('_trace','created_at','updated_at')}
                    for key in refs if (book,key) in flows]
            proof=digest(canonical([fingerprint,inputs]))
            position=None
            if family=='investment' and v.get('asset'):
                position=dict(asset=v['asset'],event=v['key'],kind=v.get('kind'),wac=v.get('wac'),
                              quantity=event['value'].get('qty') if event else None,ordinal=len(result),
                              order=(event['value'].get('order') or 0) if event else None)
            result[key]=dict(key=key,family=family,book=book,entity=books[book],number=number,day=v.get('date',''),
                memo=v.get('description') or v.get('summary') or number,lines=v.get('lines',[]),evidence=fingerprint,
                reason=v.get('manual_reason',''),refs=refs,sourceRows=details,historical=bool(v.get('historical_import')),
                proof=proof,position=position)
    return result

def linked(rows):
    return {r['payload']['je']['key']:r for r in rows if r['kind']=='manual' and r['status']!='void' and r['payload'].get('je')}

def protect(db,f,current,newdata):
    before=vouchers(current)
    after=vouchers(newdata)
    locked=cutoff(db,f)
    items=listing(db,f)
    from basis import guard_source
    guard_source(items,current,newdata)
    for key,r in linked(items).items():
        v=r['payload']['je']
        require(after.get(key,{}).get('evidence')==v['evidence'] and
                after[key]['proof']==v.get('proof',before.get(key,{}).get('proof')),
            'JE voucher already submitted / 已送审的 JE 原件或分录不可改写，请先处理在途凭证',409)
    if locked:
        def source_period(snapshot):
            entries=[]
            for book in snapshot['stores']['books']:
                rows=engine.period_rows(snapshot,book['id'],locked)
                for group in ('flows','checkpoints','meta'):
                    for row in rows[group]:
                        entries.append(canonical([book['id'],group,{k:v for k,v in row.items()
                                          if k not in ('updated_at','_trace')}]))
            return sorted(entries)
        require(source_period(current)==source_period(newdata),
                'Closed source period / 基金总账已锁期，不可增删或改写期间原始流水',409)
        period=lambda a:{k:v['evidence'] for k,v in a.items() if v['day']<=locked}
        require(period(before)==period(after),'Closed FH period / 不可改变已锁定期间的 JE 凭证',409)

def current(db,f,payload,source_index=None):
    ref=payload['je']
    if source_index is None:source_index=vouchers(load(db,f)[0])
    source=source_index.get(ref['key'],{})
    require(source.get('evidence')==ref['evidence'] and ('proof' not in ref or ref['proof']==source.get('proof')),
            'JE source changed / JE 原凭证已变化',409)

def handle(db,user,role,f,p):
    require(role in ('prepare','review'),'Accounting workspace denied / 无原账套访问权限',403)
    op=p.get('action')
    actor=operator(user)
    if op=='workspace':
        return dict(ok=True,configured=True,identity_required=True,id=f,instance=f,role=role,
            name=one(db,'select name from funds where id=?',f)['name'],path='FundHarbor',appearance='fundharbor',appearance_persistent=False,user=actor)
    if op=='source':
        r=one(db,'select content from je_sources where fund=? and digest=?',f,p['id'])
        require(r and digest(r['content'])==p['id'],'Source unavailable / 原件不可用',404)
        return dict(ok=True,content_b64=base64.b64encode(r['content']).decode())
    if op=='versions':
        return dict(rows=many(db,'''select revision,created,checksum,u.name actor from je_versions v
            join users u on u.id=v.actor where v.fund=? order by revision desc''',f))
    if op=='read':
        data,ctrl=load(db,f,p.get('revision'))
        return dict(data,_book_locks=ctrl.get('book_locks',{}))
    data,ctrl=load(db,f,sources=op in ('lock','write'))
    if op=='audit':return engine.audit_response(ctrl,p.get('query',''))
    if op=='revision':return dict(ok=True,revision=data['_rev'])
    if op=='backup':
        audit(db,user['id'],'JE 只读快照','R'+str(data['_rev']),f)
        return dict(ok=True,name='FundHarbor · R'+str(data['_rev']),revision=data['_rev'])
    try:
        if op in ('lock','unlock'):
            require(role=='review','Reviewer required / 原账套封存须由复核人操作',403)
            if op=='unlock':
                seal=ctrl.get('book_locks',{}).get(p['value']['book_id'],{})
                require(seal.get('cutoff','')>cutoff(db,f),'Fund period closed / 本期已在基金总账锁定',409)
            handler=SimpleNamespace(actor=actor)
            res=engine.closure_write(handler,'/lock-book' if op=='lock' else '/unlock-book',p['value'],data,ctrl,None,False)
            if op=='lock':
                from je_verification import check_lock
                check_lock(data,p['value']['book_id'],p['value']['cutoff'],res['seal'])
            save(db,f,user['id'],data,ctrl,'JE 账期封存' if op=='lock' else 'JE 解除封存')
            return res
        require(op=='write','Unknown JE request / JE 操作不受支持')
        require(role=='prepare','Preparer required / 仅经办岗可维护原账套',403)
        purpose=p.get('operation','')
        require(purpose in ('','manual_voucher',engine.SETTLEMENT_CORRECTION_OPERATION),'Unsupported in live workspace / 禁止清空或覆盖还原',403)
        raw=p['candidate']
        require(isinstance(raw,dict) and set(raw)<=set(('_app','_ver','_rev','_local_rev','_at','stores')),'Invalid JE payload / JE 数据格式无效')
        headers={'If-Match':str(raw.get('_rev','')),'X-JE-Operation':purpose}
        if p.get('scope') is not None:headers['X-JE-Period-Scope']=quote(encode(p['scope']),safe='')
        handler=SimpleNamespace(snapshot=(data,ctrl,None,False),actor=actor,headers=headers,_read_json=lambda:raw)
        candidate,traces,result=engine.save_managed(handler)
        from je_verification import check_save
        check_save(data,candidate)
        protect(db,f,data,candidate)
        if not (p.get('scope') or {}).get('mode')=='generate':
            from je_inventory import guard_unscoped
            guard_unscoped(data,candidate)
        traces['audit']=ctrl['audit']+traces['audit']
        save(db,f,user['id'],candidate,traces,'JE 工作底稿保存')
        return result
    except engine.RequestError as e:raise Error(e.code,e.message) from e
    except (ValueError,TypeError,KeyError,AttributeError,IndexError,OverflowError,RecursionError) as e:
        raise Error(422,str(e)[:300] if isinstance(e,ValueError) else 'Invalid JE data / JE 资料结构不正确') from e
