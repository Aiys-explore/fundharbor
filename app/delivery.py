"""Contract-scoped mail merge. No send operation. Every file is independently approved."""
import base64,json,re,zipfile
from io import BytesIO
from core import clean,encode,Error,require,uid,now,digest,audit,one,many
import packets

def mail_options(p,address):
    opts={}
    seen={address.casefold()}
    for k in ('cc','bcc'):
        seq=p.get(k,[])
        require(type(seq) is list and len(seq)<=10,'Up to 10 copy addresses / 抄送和密送各限 10 个邮箱')
        for x in seq:
            packets.recipient(x)
            require(x.casefold() not in seen,'Duplicate recipient / 本封收件地址重复')
            seen.add(x.casefold())
        if seq:opts[k]=seq
    style=p.get('style','plain')
    require(style in ('plain','letter'),'Unknown mail format / 邮件格式错误')
    if style!='plain':opts['style']=style
    if p.get('group'):opts['group']=clean(p['group'],'Group / 分组',48)
    if p.get('sharedReason'):opts['sharedReason']=clean(p['sharedReason'],'Reason / 共用地址依据',160)
    return opts

def batch_plan(db,f,p):
    contacts=p.get('contacts')
    require(type(contacts) is list and 1<=len(contacts)<=100,'Select 1–100 agreements / 每批请选择 1–100 户')
    config={k:p.get(k,'') for k in ('capital','cutoff','subject','body','sharedReason')}
    for k,n in (('subject',160),('body',4000),('sharedReason',160)):
        require(type(config[k]) is str and len(config[k])<=n,'Mail template too long / 邮件模板过长')
    require(not re.search(r'[\r\n\x00]',config['subject']),'Invalid subject / 邮件标题无效')
    config.update(style=p.get('style','plain'),engine=p.get('engine','local'))
    require(config['engine'] in ('local','word'),'Unsupported renderer / 排版方式无效')
    template=base64.b64decode(p.get('template') or '',validate=True)
    require(len(template)<=5000000,'Word template exceeds 5 MB / 模板超过 5 MB')
    seen=set();mailboxes=set();rows=[]
    for contact in contacts:
        i=contact['interest']
        require(i not in seen,'Duplicate agreement / 同一合同不可重复')
        seen.add(i)
        data,key=packets.source(db,f,dict(config,interest=i))
        address=contact['address']
        packets.recipient(address)
        opts=mail_options(dict(contact,style=config['style'],sharedReason=config['sharedReason']),address)
        addresses={a.casefold() for a in [address,*opts.get('cc',[]),*opts.get('bcc',[])]}
        require(not addresses.intersection(mailboxes) or config['sharedReason'].strip(),
                'Shared recipient needs a reason / 多户共用地址请填写授权依据')
        mailboxes.update(addresses)
        old=one(db,'''select id,draft from packets where fund=? and capital=? and interest=? and cutoff=?
            order by rev desc limit 1''',f,config['capital'],i,config['cutoff'])
        require(not old or old['draft'] not in ('creating','unknown'),'Check existing draft / 请核实上一版草稿',409)
        require(contact.get('previous')==(old['id'] if old else None),'Stale document / 分户文件版本已更新',409)
        rows.append(dict(interest=i,address=address,code=data['CODE'],name=data['NAME'],number=data['NUMBER'],
                         total=data['TOTAL'],source=key,previous=contact.get('previous'),**opts))
    signature=digest(encode([f,config,rows,digest(template)]).encode())
    return config,template,dict(rows=rows,total=len(rows),signature=signature)

def job_list(db,f,user,role):
    require(role in ('prepare','review'),'Batch restricted / 无制稿任务权限',403)
    jobs=many(db,'''select id,maker,created,capital,cutoff,engine,signature from batch_jobs where fund=?
        and (?='review' or maker=?) order by rowid desc limit 60''',f,role,user['id'])
    for job in jobs:
        steps=many(db,'''select s.*,b.pdfhash hash,b.status current from batch_steps s left join packets b on b.id=s.packet
            where s.job=? order by idx''',job['id'])
        for s in steps:
            s.update(json.loads(s.pop('input')),index=s.pop('idx'))
        job.update(rows=steps,total=len(steps))
    return dict(jobs=jobs)

def create_job(db,f,user,p):
    c,t,plan=batch_plan(db,f,p)
    require(plan['signature']==p.get('signature'),'Batch changed / 请重新预览批次',409)
    require(not one(db,'''select 1 from batch_jobs b join batch_steps s on b.id=s.job where b.fund=? and b.signature=?
            and s.status in ('ready','prepared')''',f,plan['signature']),'Batch in progress / 已有同批任务',409)
    j=uid();stamp=now()
    db.execute('insert into batch_jobs values(?,?,?,?,?,?,?,?,?,?)',
               (j,f,user['id'],stamp,c['capital'],c['cutoff'],c['engine'],encode(c),t,plan['signature']))
    db.executemany('insert into batch_steps(job,idx,input,status,updated) values(?,?,?,?,?)',
        [(j,i,encode(r),'ready',stamp) for i,r in enumerate(plan['rows'])])
    audit(db,user['id'],'新建批量制稿',j,f,plan['signature'])
    return dict(id=j,total=len(plan['rows']),signature=plan['signature'])

def step(db,f,user,p):
    job=one(db,'select * from batch_jobs where id=? and fund=?',p['job'],f)
    require(job,'Job not found / 没有该批任务',404)
    require(job['maker']==user['id'],'Only the creator / 仅原经办可执行',403)
    n=p['index']
    require(type(n) is int and n>=0,'Invalid row / 行号错误')
    key=(job['id'],n)
    row=one(db,'select * from batch_steps where job=? and idx=?',*key)
    require(row,'No such row / 本批无此行',404)
    require(row['status']=='ready' or (row['status'] in ('failed','prepared') and p.get('retry') is True),
            'Check row status / 请核对该行状态，不可重复执行',409)
    data=json.loads(row['input'])
    cfg=json.loads(job['config'])
    ident=row['packet']
    if ident:
        packets.idle(db,ident)
        b=one(db,'select status,pdfhash from packets where id=? and fund=?',ident,f)
        require(b and b['status'] in ('prepared','pending'),'Replaced or already reviewed / 文件已替换或复核',409)
        if b['status']=='pending':
            db.execute("update batch_steps set status='pending',error='',updated=? where job=? and idx=?",(now(),*key))
            return dict(status='pending',hash=b['pdfhash'],packet=ident)
    db.execute('update batch_steps set attempts=attempts+1,updated=? where job=? and idx=?',(now(),*key))
    try:
        if not ident:
            expected,source=packets.source(db,f,{**cfg,**data})
            require(source==data['source'],'Stale source / 核准数据已改变',409)
            raw=packets.sheet(expected,source,data['address'])
            options={**cfg,**data,'template':base64.b64encode(job['template']).decode(),'excel':base64.b64encode(raw).decode()}
            item=packets.handle(db,user,'prepare',f,'assemble',options)
            ident=item['id']
            db.execute("update batch_steps set status='prepared',packet=?,error='' where job=? and idx=?",(ident,*key))
        result=packets.handle(db,user,'prepare',f,'convert',dict(id=ident,engine=cfg['engine'],_session=p['_session'],asDuty=p.get('asDuty','')))
        db.execute("update batch_steps set status='pending',error='',updated=? where job=? and idx=?",(now(),*key))
        return dict(result,packet=ident)
    except Error as e:
        if e.status in (401,403):raise
        if not db.in_transaction:db.execute('begin immediate')
        message=str(e)[:340]
        db.execute("update batch_steps set status='failed',error=?,updated=? where job=? and idx=? and status in ('ready','prepared','failed')",(message,now(),*key))
        audit(db,user['id'],'批量制稿失败',job['id'],f,str(n+1)+' · '+message)
        return dict(status='failed',error=message,packet=ident)
    except (OSError,ValueError,RuntimeError) as e:
        if not db.in_transaction:db.execute('begin immediate')
        message='File processing failed / 文件处理失败，请检查模板与本机排版环境'
        db.execute("update batch_steps set status='failed',error=?,updated=? where job=? and idx=? and status in ('ready','prepared','failed')",(message,now(),*key))
        audit(db,user['id'],'批量制稿失败',job['id'],f,str(n+1)+' · '+type(e).__name__)
        return dict(status='failed',error=message,packet=ident)

def mail_plan(db,f,ids):
    require(type(ids) is list and 1<=len(ids)<=100 and all(type(i) is str for i in ids) and len(set(ids))==len(ids),
            'Select 1–100 distinct files / 请选择 1–100 份不同文件')
    rows=[]
    recipients={}
    for i in ids:
        b=one(db,'select * from packets where fund=? and id=?',f,i)
        require(b and b['status']=='approved','Only current approved files / 仅可使用本基金当期核准版本',409)
        require(b['draft']!='manual_absent','Use a new revision / 核实无草稿后须重新制稿核准',409)
        m=json.loads(b['meta'])
        packets.recipient(m['address'])
        opts=mail_options(m,m['address'])
        for address in [m['address'],*opts.get('cc',[]),*opts.get('bcc',[])]:
            others=recipients.setdefault(address.casefold(),[])
            for interest,prior in others:
                require(interest==b['interest'] or (prior and opts.get('sharedReason')),
                        'Shared address needs authority on each agreement / 多户共用收件、抄送或密送地址，须逐户注明授权依据并重新核准',409)
            others.append((b['interest'],opts.get('sharedReason')))
        _,key=packets.source(db,f,dict(b))
        require(key==m['source'] and digest(b['word'])==m['wordHash'] and b['pdf'] and digest(b['pdf'])==b['pdfhash']
                and m['address']==m['values']['EMAIL'],'Mail or attachment changed / 地址或核准附件已变化',409)
        rows.append(dict(id=i,rev=b['rev'],number=m['values']['NUMBER'],code=m['values']['CODE'],name=m['values']['NAME'],
            address=m['address'],subject=m['subject'],body=m['body'],hash=b['pdfhash'],wordHash=m['wordHash'],
            draft=b['draft'],filename='FH-'+i[:10]+'-R'+str(b['rev'])+'.eml',**opts))
    # Saving one draft must not invalidate the remainder. Every other value stays signed.
    sig=digest(encode([f,[{k:v for k,v in r.items() if k!='draft'} for r in rows]]).encode())
    return dict(rows=rows,total=len(rows),signature=sig)

def handle(db,user,role,f,path,p):
    if path=='batch_jobs':return job_list(db,f,user,role)
    if path.startswith('batch_'):
        require(role=='prepare','Preparer required / 仅经办可批量制稿',403)
        if path=='batch_plan':return batch_plan(db,f,p)[2]
        if path=='batch_start':return create_job(db,f,user,p)
        if path=='batch_step':return step(db,f,user,p)
        raise Error(404,'Unknown batch')
    require(role=='ir','Delivery role required / 仅分发岗可以处理邮件',403)
    plan=mail_plan(db,f,p['ids'])
    if path=='mail_plan':return plan
    require(p.get('signature')==plan['signature'],'Stale manifest / 邮件清单已改变',409)
    require(p.get('confirmed') is True,'Confirm each address and attachment / 请核准地址和附件')
    if path=='mail_zip':
        stream=BytesIO()
        with zipfile.ZipFile(stream,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=3) as z:
            for r in plan['rows']:
                data,name=packets.handle(db,user,role,f,'artifact',dict(id=r['id'],format='eml'))
                require(name==r['filename'],'Attachment mismatch / 附件名称不一致',409)
                r['emlHash']=digest(data)
                z.writestr(name,data)
                require(stream.tell()<150000000,'Split this batch / 压缩包过大，请拆批')
            z.writestr('manifest.json',encode(plan).encode())
        result=stream.getvalue()
        audit(db,user['id'],'导出邮件批次',str(len(plan['rows'])),f,digest(result))
        return result,'FundHarbor-'+plan['signature'][:12]+'.zip'
    if path=='mail_draft':
        r=next((x for x in plan['rows'] if x['id']==p.get('id')),None)
        require(r and r['address']==p.get('recipient') and r['hash']==p.get('hash'),'Draft does not match plan / 草稿与清单不符',409)
        return packets.handle(db,user,role,f,'outlook',p)
    raise Error(404,'Unknown distribution request')
