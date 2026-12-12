"""Fund access and workflow requests. Called inside a single SQLite write transaction."""
from core import Error,require,clean,now,uid,account,audit,one,many,encode,digest
import json

def admin(db,user,p,path):
    require(user['admin'],'仅管理员可以更改设置',403)
    actor=user['id']
    if path=='fund':
        i=uid()
        db.execute('insert into funds values(?,?)',(i,clean(p.get('name'),'基金名称')))
        audit(db,actor,'新建基金',p['name'].strip(),i)
    elif path=='user':
        account(db,p.get('user'),p.get('password'))
        i=one(db,'select id from users where name=?',p['user'].strip())['id']
        audit(db,actor,'新建用户',p['user'].strip())
    else:
        i=p['uid']
        require(one(db,'select * from users where id=? and not admin',i),'业务用户不存在')
        if path=='grant':
            f=p['fund']
            require(one(db,'select id from funds where id=?',f),'基金不存在')
            role=p['role']
            require(role in ('prepare','review','ir','read','none'),'请选择有效的角色')
            db.execute('delete from grants where user=? and fund=?',(i,f))
            db.execute('update duties set revoked=? where uid=? and fund=? and revoked is null',(now(),i,f))
            if role!='none':db.execute('insert into grants values(?,?,?)',(i,f,role))
            audit(db,actor,'变更基金权限',one(db,'select name from users where id=?',i)['name'],f,
                  one(db,'select name from funds where id=?',f)['name']+' · '+role)
        elif path=='toggle':
            require(type(p['active']) is bool,'账号状态无效')
            db.execute('update users set active=? where id=?',(p['active'],i))
            audit(db,actor,'启用用户' if p['active'] else '停用用户',one(db,'select name from users where id=?',i)['name'])
        if path=='grant' or not p['active']:
            # A prior first review cannot revive if the same person is later reappointed.
            where=' and fund=?' if path=='grant' else ''
            target=(i,f) if path=='grant' else (i,)
            db.execute("update workflow_tasks set firstuser='',firstduty='',revision=revision+1 where firstuser=?"+where,target)
            db.execute("update workflow_tasks set revision=revision+1 where assigned=?"+where,target)
            if path=='toggle':
                db.execute('update duties set revoked=? where uid=? and revoked is null',(now(),i))
        db.execute('delete from sessions where user=?',(i,))
    return {'id':i}

def events(db,f):
    return many(db,'''select a.seq,a.dt,u.name as actor,a.action,a.ref,a.note
            from audit a join users u on a.actor=u.id where a.fund=? or (?='' and u.admin=1)
            order by a.seq desc limit 120''',f,f)

def dispatch(db,user,path,p):
    if path in ('fund','user','grant','toggle'):
        return admin(db,user,p,path)
    f=p.get('fund','')
    actor=user['id']
    import team
    if path in team.ADMIN or (user['admin'] and path=='team_assign'):
        return team.admin(db,user,f,path,p)
    if user['admin']:
        require(path=='state' and not f,'管理账号不参与基金经办或审批',403)
        return dict(user,funds=many(db,'select * from funds'),users=many(db,'select id,name,active from users where not admin'),
                    grants=many(db,'select * from grants'),history=events(db,''))
    funds=many(db,'select f.*,g.role from funds f join grants g on f.id=g.fund where g.user=? order by f.rowid',actor)
    if not f and path=='state':
        if not funds:return dict(user,funds=[])
        f=funds[0]['id']
    role=next((r['role'] for r in funds if r['id']==f),None)
    require(role,'当前用户没有这只基金的权限',403)
    import flow
    ctx=team.actor(db,f,role,user,path,p)
    if path=='switch_duty':return ctx
    if path=='team_queue':
        require(ctx['role'] in ('review','prepare'),'No task access / 无协作待办权限',403)
        return team.queue(db,f,ctx)
    if path in ('team_assign','team_endorse'):
        return team.assign(db,user,f,path,p,ctx)
    team.enforce(db,user,f,ctx,path,p)
    # Bind long operations to the authorization at dispatch, even for older clients.
    p['asDuty']=ctx['duty']
    result=flow.request(db,user,ctx['role'],f,path,p,scope=ctx['scope'])
    if path=='state':
        # The shared audit stream can contain comments from every domain.
        # Comments may contain KYC files, trade locators or approval evidence.
        full_history=ctx['scope']=='all' and ctx['role'] in ('prepare','review')
        history=events(db,f) if full_history else []
        if ctx['scope']=='all' and ctx['role']=='read':
            allowed={'新增临时授权','切换工作角色','撤销临时授权','审批门槛调整','总账过账'}
            visible={'action/'+a['id'] for a in result.get('items',[])}
            history=[e for e in events(db,f) if e['action'] in allowed or
                     (e['action']=='工作移交' and e['ref'] in visible)]
        result.update(funds=funds,history=history,**ctx)
    return result

