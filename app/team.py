"""Fund-scoped roles, per-session acting capacity, stamped handoff and independent review."""
from datetime import datetime,date,timedelta,timezone
from core import one,many,clean,uid,now,require,Error,audit,digest,encode
from flow import listing,day,money,find

SCOPES=('all','investor','operations','ledger','reporting','delivery')
ADMIN=('duty_grant','duty_revoke','team_limit','team_admin')
def today():
    return datetime.now(timezone(timedelta(hours=8))).date().isoformat()

def policy(db,f):
    return dict(one(db,'select threshold,version from approval_policy where fund=?',f) or {'threshold':None,'version':0})

def duties(db,f,who=None):
    sql='''select d.*,u.name from duties d join users u on u.id=d.uid
        join grants g on g.user=d.uid and g.fund=d.fund where d.fund=? and u.active=1'''
    if who:sql+=' and d.uid=?'
    records=many(db,sql+' order by d.rowid desc',f,*([who] if who else []))
    for r in records:
        r['limit']=r.pop('cap')
        r['effective']=not r['revoked'] and r['start']<=today()<=r['end']
    return records

def actor(db,f,base,user,path,p):
    who=user['id']
    token=digest(p.get('_session','').encode())
    choice=one(db,'select duty from role_choices where token=? and fund=? and user=?',token,f,who)
    active=[x for x in duties(db,f,who) if x['effective']]
    current=next((x for x in active if choice and x['id']==choice['duty']),None)
    if choice and not current:
        require(path in ('state','switch_duty'),'Role expired / 授权已失效，请刷新角色',403)
        db.execute('delete from role_choices where token=? and fund=?',(token,f))
    ctx=dict(baseRole=base,role=current['role'] if current else base,scope=current['scope'] if current else 'all',
             duty=current['id'] if current else '',limit=current['limit'] if current else None,duties=active)
    require(path=='state' or 'asDuty' not in p or p['asDuty']==ctx['duty'],'Role changed / 当前工作角色已变化，请刷新',409)
    if path=='switch_duty':
        selected=p.get('id')
        require(selected=='' or any(x['id']==selected for x in active),'Unavailable role / 不能使用该角色',403)
        db.execute('delete from role_choices where token=? and fund=?',(token,f))
        if selected:db.execute('insert into role_choices values(?,?,?,?)',(token,f,who,selected))
        audit(db,who,'切换工作角色',selected or base,f)
        return actor(db,f,base,user,'state',p)
    return ctx

def assignment_rows(db,f):
    return many(db,'''select t.key,t.version,t.assigned,u.name from workflow_tasks t
        join users u on u.id=t.assigned where t.fund=? and t.assigned!='' ''',f)

def admin(db,user,f,path,p):
    require(user['admin'],'Admin only / 仅管理员可调整授权',403)
    require(one(db,'select 1 from funds where id=?',f),'Fund not found / 基金不存在',404)
    actor=user['id']
    if path=='team_admin':
        base=assignment_rows(db,f)
        if base:
            tasks={x['key']:x for x in queue(db,f)['rows']}
            base=[dict(x,stamp=tasks[x['key']]['stamp']) for x in base if x['key'] in tasks and x['version']==tasks[x['key']]['version']]
        return dict(duties=duties(db,f),assignments=base,**policy(db,f))
    if path=='team_assign':
        require(p.get('uid')=='','Admin may only release assignments / 管理员仅可解除指派',403)
        return assign(db,user,f,path,p,None)
    reason=clean(p.get('reason'),'Reason / 依据',240)
    if path=='team_limit':
        n=p['threshold']
        threshold=None if n=='' else money(n,True)
        version=policy(db,f)['version']+1
        if 'version' in p:require(p['version']==version-1,'Policy changed / 门槛已变更',409)
        db.execute('insert or replace into approval_policy values(?,?,?,?,?)',(f,threshold,version,now(),actor))
        audit(db,actor,'审批门槛调整',str(n or 'off'),f,reason)
        return dict(threshold=threshold,version=version)
    if path=='duty_revoke':
        ident=p['id']
        result=db.execute("update duties set revoked=? where id=? and fund=? and revoked is null",(now(),ident,f))
        require(result.rowcount==1,'No active duty / 临时授权不存在或已撤销',409)
        db.execute("update workflow_tasks set revision=revision+1,firstuser='',firstduty='' where fund=? and firstduty=?",(f,ident))
        audit(db,actor,'撤销临时授权',ident,f,reason)
        return dict(id=ident)
    who=p['uid'];role=p['role'];scope=p['scope']
    require(one(db,'''select 1 from users u join grants g on g.user=u.id where u.id=? and g.fund=? and u.active and not u.admin''',who,f),
            'Assign the fund first / 请先为业务用户授权本基金')
    require(scope in SCOPES and role in ('prepare','review','ir') and (role!='ir' or scope in ('all','delivery')),
            'Invalid role or scope / 角色及范围不匹配')
    start,end=day(p['start']),day(p['end'])
    require(0<=(date.fromisoformat(end)-date.fromisoformat(start)).days<366,'Date window must cover 1–366 days / 授权期限须为 1–366 天')
    cap=None if p.get('limit','')=='' else money(p['limit'],True)
    require(cap is None or role=='review','Approval limits are for reviewers / 审批额度仅用于复核岗')
    ident=uid()
    db.execute('insert into duties values(?,?,?,?,?,?,?,?,?,?,?,null)',(ident,f,who,role,scope,start,end,cap,reason,now(),actor))
    audit(db,actor,'新增临时授权',ident,f,' · '.join((role,scope,start,end,reason)))
    return dict(id=ident)

def domain(a):
    k=a['kind']
    if k in ('capital','interest'):return 'investor'
    if k=='op':
        t=a['payload']['type']
        if t in ('kyc','freeze','terms','fee_rule'):return 'investor'
        if t=='account_rule':return 'ledger'
        return 'operations'
    return 'ledger'

def exposure(v):
    debits=sum(l['amount_cents'] for l in v.get('lines',[]) if l['dr_cr']=='D')
    return max(debits,v.get('amount',0),v.get('commit',0),v.get('total',0),v.get('limit',0))

def permit(ctx,scope,amount=0):
    require(ctx['scope'] in ('all',scope),'Outside delegated scope / 超出本次授权业务范围',403)
    require(ctx['limit'] is None or amount<=ctx['limit'],'Approval limit exceeded / 超过当前审批额度',403)

def reviewers(db,f):
    primary=many(db,"""select u.id,u.name from users u join grants g on g.user=u.id
        where g.fund=? and g.role='review' and u.active and not u.admin""",f)
    choices=[dict(x,scope='all',limit=None,duty='') for x in primary]
    for d in duties(db,f):
        if d['role']=='review' and d['effective']:
            choices.append(dict(id=d['uid'],name=d['name'],scope=d['scope'],limit=d['limit'],duty=d['id']))
    return choices

def eligible(choice,task):
    return choice['scope'] in ('all',task['scope']) and (choice['limit'] is None or choice['limit']>=task['amount']) and choice['id']!=task['creator']

def taskinfo(db,f,key,version,creator,number,status,scope,amount,pol,candidates):
    r=one(db,'select * from workflow_tasks where fund=? and key=? and version=?',f,key,version)
    fields=dict(key=key,version=version,number=number,creator=creator,status=status,scope=scope,amount=amount)
    required=bool(pol['threshold'] and amount>=pol['threshold'] and status=='pending' and key.startswith('action/'))
    first=assigned=''
    if r:
        assigned=r['assigned'] or ''
        if r['policy']==pol['version'] and r['firstuser'] and any(c['id']==r['firstuser'] and c['duty']==r['firstduty'] and eligible(c,fields) for c in candidates):
            first=r['firstuser']
    stamp=digest(encode([f,fields,pol['version'],r['revision'] if r else 0,first,assigned]).encode())
    return dict(fields,stamp=stamp,required=required,assigned=assigned,endorsedBy=first)

def queue(db,f,ctx=None):
    pol=policy(db,f)
    options=reviewers(db,f)
    result=[]
    def task(key,version,creator,number,status,scope,amount=0):
        if ctx and ctx['scope'] not in ('all',scope):return
        result.append(taskinfo(db,f,key,version,creator,number,status,scope,amount,pol,options))
    for a in listing(db,f):
        v=a['payload']
        if a['status']=='pending' or a['status']=='approved' and v.get('lines') and not a['posted']:
            task('action/'+a['id'],a['version'],a['creator'],a['number'],a['status'],domain(a),exposure(v))
    for b in many(db,"select id,maker,rev,meta from packets where fund=? and status='pending'",f):
        import json
        m=json.loads(b['meta'])
        task('packet/'+b['id'],b['rev'],b['maker'],m['values']['NUMBER']+' · '+m['values']['CODE'],'pending','delivery')
    for r in many(db,"select * from financial_reports where fund=? and status='pending'",f):
        task('report/'+r['id'],r['version'],r['creator'],r['month']+' R'+str(r['revision']),'pending','reporting')
    return dict(rows=result,reviewers=options,**pol)

def assign(db,user,f,path,p,ctx):
    who=user['id']
    require(user['admin'] or ctx['role'] in ('review','prepare'),'Task access denied / 无任务权限',403)
    allrows=queue(db,f,ctx)
    r=next((x for x in allrows['rows'] if x['key']==p['key']),None)
    require(r,'Task expired / 待办已更新或不在授权范围',409)
    require(r['stamp']==p.get('stamp'),'Task changed / 待办已被处理或移交',409)
    args=(f,r['key'],r['version'])
    db.execute("insert or ignore into workflow_tasks values(?,?,?,0,'','','',0)",args)
    if path=='team_endorse':
        require(not user['admin'] and ctx['role']=='review' and who!=r['creator'],'Independent review required / 仅独立复核人可初审',403)
        permit(ctx,r['scope'],r['amount'])
        require(r['required'] and not r['endorsedBy'],'No first review needed / 此版本无需再次初审',409)
        require(r['assigned']!=who,'Assigned to final review / 您是本项最终复核人，请由其他复核岗初审',403)
        db.execute('update workflow_tasks set revision=revision+1,firstuser=?,firstduty=?,policy=? where fund=? and key=? and version=?',
            (who,ctx['duty'],allrows['version'],*args))
        audit(db,who,'金额初审',r['number'],f,r['stamp'])
    else:
        reason=clean(p.get('reason'),'Reason / 移交依据',180)
        target=p.get('uid')
        if not user['admin'] and who!=r['creator']:
            permit(ctx,r['scope'],r['amount'])
        require(user['admin'] or who==r['creator'] or ctx['role']=='review' and r['assigned'] in ('',who),
                'Only the current owner may reassign / 无权移交此项',403)
        require(target=='' or target!=r['endorsedBy'] and any(x['id']==target and eligible(x,r) for x in allrows['reviewers']),
                'Unqualified reviewer / 对方无复核权、额度不足或不独立',403)
        db.execute('update workflow_tasks set revision=revision+1,assigned=? where fund=? and key=? and version=?',(target,*args))
        audit(db,who,'工作移交',r['key'],f,(target or 'open')+' · '+reason)
    return next(x for x in queue(db,f,ctx)['rows'] if x['key']==r['key'])

def check_action(db,f,who,ctx,a,accept=True,post=False):
    amount=exposure(a['payload'])
    permit(ctx,domain(a),amount)
    pol=policy(db,f)
    key='action/'+a['id']
    task=taskinfo(db,f,key,a['version'],a['creator'],a['number'],a['status'],domain(a),amount,pol,
                  reviewers(db,f) if pol['threshold'] else [])
    require(task['assigned'] in ('',who),'Assigned to another reviewer / 该项已指派他人复核',403)
    if accept and not post and task['required']:
        require(task['endorsedBy'],'First review required / 已达到金额门槛，请先在协作待办完成初审',409)
        require(task['endorsedBy']!=who,'A second reviewer is required / 初审与最终复核须由不同人员完成',403)
    return amount

def enforce(db,user,f,ctx,path,p):
    """Run before business handlers. Handlers still enforce base permissions and author separation."""
    if path=='state':return
    who=user['id']
    if path in ('decision','op_review','post','journal_return','op_return','op_void','resubmit','correct','void'):
        a=find(db,f,p['id'])
        if path in ('decision','op_review','post','journal_return','op_return'):
            check_action(db,f,who,ctx,a,p.get('accept') is True,path=='post')
        else:permit(ctx,domain(a))
        return
    if path in ('je_review','je_post'):
        permit(ctx,'ledger')
        records=p.get('records')
        require(isinstance(records,list) and 1<=len(records)<=500,'Invalid batch / 批次无效')
        total=sum(check_action(db,f,who,ctx,find(db,f,r['id']),p.get('accept') is True,path=='je_post') for r in records)
        permit(ctx,'ledger',total)
        return
    if path in ('sign','financial_review'):
        packet=path=='sign'
        permit(ctx,'delivery' if packet else 'reporting')
        r=one(db,'select rev from packets where id=? and fund=?' if packet else 'select version from financial_reports where id=? and fund=?',p['id'],f)
        if r:
            task=one(db,'select assigned from workflow_tasks where fund=? and key=? and version=?',f,('packet/' if packet else 'report/')+p['id'],r[0])
            require(not task or task['assigned'] in ('',who),'Assigned to another reviewer / 已指派其他复核人',403)
        return
    if path in ('op_preview','op_submit'):scope=domain(dict(kind='op',payload=p['data']))
    elif path in ('interest','capital','preview','export'):scope='investor'
    elif path=='ops':
        require(ctx['scope'] in ('all','operations','investor','ledger'),'Outside delegated scope / 超出本次授权业务范围',403)
        return
    elif path=='op_report' or path.startswith('vehicle_'):scope='operations'
    elif path.startswith('signing_'):scope='investor'
    elif path.startswith(('financial','equity_','group_')):scope='reporting'
    elif path.startswith('mark_'):scope='ledger'
    elif path.startswith(('mail_','batch_')) or path in ('sheet','template','assemble','artifact','convert','outlook','draft_check','draft_decision'):scope='delivery'
    elif path in ('manual','reverse','journal','ledger','book','close') or path.startswith(('je_','native_','shadow_','bank_','basis_')):scope='ledger'
    else:scope=None
    if scope:permit(ctx,scope)
