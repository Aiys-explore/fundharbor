"""Reviewed no-adjustment conclusions. Nothing here creates or settles a journal."""
import json
from core import one,many,uid,require,clean,now,audit,encode
import accounts,basis,ledger
from flow import listing

def key(book):
    # Keep both numeric and textual JE book identifiers distinct.
    return encode(book)

def relevant(items,book,dt):
    return [a for a in items if a['posted'] and a['payload']['day']<=dt and
            basis.relevant(a['payload']).get('book')==book]

def current(items,book,dt,chart):
    scoped=relevant(items,book,dt)
    balances=basis.exposure(scoped,book,dt,chart)
    ids=sorted(a['id'] for a in scoped)
    return balances,basis.stamp([dt,book,ids,balances])

def certificates(db,f,book,dt,version):
    rows=many(db,"""select c.id,c.day,c.number,c.signature,c.submitted,c.payload,c.version_hash,c.maker,
              u.name as author,r.name as checker,d.accepted,d.note,d.decided
              from fx_certificates c join users u on c.maker=u.id
              left join fx_decisions d on d.certificate=c.id
              left join users r on r.id=d.reviewer where c.fund=? and c.book=? and c.day=?
              order by c.rowid desc""",f,key(book),dt)
    for r in rows:
        v=json.loads(r.pop('payload'))
        source=r.pop('version_hash')
        require(basis.stamp([f,r['maker'],r['id'],v,source])==r['signature'],
                'FX review evidence changed / 重估签核证据已变化',409)
        r.update(status={None:'pending',0:'returned',1:'approved'}[r.pop('accepted')],
                 current=version==source,basis=v['basis'])
    return rows

def for_display(db,f,book,dt):
    items=listing(db,f)
    _,version=current(items,book,dt,accounts.categories(items,dt))
    return certificates(db,f,book,dt,version)

def submit(db,f,actor,v):
    ref=v['basis']
    book,dt=ref['book'],v['day']
    items=listing(db,f)
    balances,version=current(items,book,dt,accounts.categories(items,dt))
    require(v.get('noEntry') and ref['kind']=='fx' and not v['lines'] and balances,
            'Review the FX trial / 请核对无汇差试算',409)
    existing=certificates(db,f,book,dt,version)
    require(not any(r['current'] and r['status']!='returned' for r in existing),
            'Already in review or approved / 该余额已送审或核准',409)
    require(not one(db,'select 1 from fx_certificates where fund=? and number=?',f,ref['number']),
            'Number in use / 签核编号已使用',409)
    ident=uid()
    sig=basis.stamp([f,actor,ident,v,version])
    db.execute('insert into fx_certificates values(?,?,?,?,?,?,?,?,?,?)',
               (ident,f,key(book),dt,ref['number'],actor,now(),version,sig,encode(v)))
    audit(db,actor,'提交无汇差核对',ref['number'],f,sig)
    return dict(id=ident,status='pending',noEntry=True,signature=sig)

def decide(db,f,actor,p):
    row=one(db,'select * from fx_certificates where fund=? and id=?',f,p.get('id'))
    require(row,'Unknown FX review / 未找到对应重估核对',404)
    require(row['maker']!=actor,'Independent review required / 经办不能复核自己的记录',403)
    verify=p.get('accept')
    require(type(verify) is bool and row['signature']==p.get('signature') and
            not one(db,'select 1 from fx_decisions where certificate=?',row['id']),
            'Refresh the FX review / 重估核对已处理或版本有误',409)
    original=json.loads(row['payload'])
    ref=original['basis']
    require(basis.stamp([f,row['maker'],row['id'],original,row['version_hash']])==row['signature'],
            'FX review evidence changed / 重估签核证据已变化',409)
    if verify:
        items=listing(db,f)
        dt=row['day']
        ledger.guard(db,f,dt)
        _,version=current(items,ref['book'],dt,accounts.categories(items,dt))
        require(version==row['version_hash'],'Balances changed / 相关余额已变化，请重新送审',409)
        # Use the same calculations as preview. A changed desk must be re-submitted.
        rebuild=basis.preview(db,f,dict(ref,holdings=[],day=dt,confirmNoChange=True))
        require(rebuild==original and not rebuild['lines'],'New exchange difference / 试算结果变化，请退回重制',409)
        note=''
    else:note=clean(p.get('note'),'Return reason / 退回原因',200)
    db.execute('insert into fx_decisions values(?,?,?,?,?)',(row['id'],actor,int(verify),note,now()))
    audit(db,actor,'核准无汇差核对' if verify else '退回无汇差核对',row['number'],f,row['signature'])
    return dict(id=row['id'],status='approved' if verify else 'returned',noEntry=True)

def checks(db,f,items,end,chart):
    """Review actual closing-date balances. Carry-forwards are opening-day evidence."""
    rows=[x for x in items if x['posted'] and x['payload']['day']<=end]
    entities={}
    for x in rows:
        r=basis.relevant(x['payload'])
        if r and 'book' in r:entities[r['book']]=r.get('entity') or str(r['book'])
    findings=[]
    for book,name in entities.items():
        balances,version=current(rows,book,end,chart)
        if not balances:continue
        anchored=basis.active(rows,book)
        same=next((a for a in anchored if a['payload']['day']==end),None)
        certs=certificates(db,f,book,end,version)
        signed=next((a for a in certs if a['current'] and a['status']=='approved'),None)
        if same:
            kind=same['payload']['basis']['kind']
            sig=same['payload']['signature']
        elif signed:kind='noChange';sig=signed['signature']
        else:kind='missing';sig=''
        # A legacy transaction-only import has no established opening population.
        # Keep a warning for its GL and block the statements until reviewed.
        enforced=bool(anchored) or bool(one(db,"""select 1 from fx_certificates c
            join fx_decisions d on d.certificate=c.id and d.accepted=1
            where c.fund=? and c.book=? and c.day<=?""",f,key(book),end))
        msg=(f'{name} · {end} · FX review required / {name} · {end} · 请完成期末外币重估或无汇差核对'
             if kind=='missing' else '')
        findings.append(dict(entity=name,kind=kind,required=enforced,signature=sig,
                             balances=len(balances),version=version,issue=msg))
    return sorted(findings,key=lambda x:(x['entity'],x['version']))

def valuation_evidence(db,f,items,dt):
    """Tie an economic decision to independently reviewed evidence at the same cutoff."""
    from security_marks import checks as valuations
    marks=valuations(db,f,items,dt)
    failures=[x['issue'] for x in marks if x['issue']]
    require(not failures,' | '.join(failures),409)
    fx=checks(db,f,items,dt,accounts.categories(items,dt))
    missing=', '.join(x['entity'] for x in fx if x['issue'])
    require(not missing,f'FX review for {dt} required · {missing} / 请先完成 {dt} 的业务日或月末重估，含无汇差复核 · {missing}',409)
    if marks or fx:
        return basis.stamp([f,dt,[[[x['version'],x['signature']] for x in rows] for rows in (marks,fx)]])
