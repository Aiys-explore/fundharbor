"""Group working papers. No link can write an investor balance, book or payment."""
import base64
from contextlib import contextmanager
import json
from datetime import date, timedelta
from core import Error, require, digest, encode, one, many, audit, uid, now
import team
import group_model as model

DENIED = 'No consolidation access / 无此合并底稿权限'
STALE = 'Version or policy changed. Reopen the paper / 版本或审批政策已变化，请重新打开'
META = {'fund','asUser','asDuty','_demo','_session'}
ROUTES = {'group_overview':set(), 'group_detail':{'id'}, 'group_template':set(),
          'group_preview':{'data','file'}, 'group_submit':{'data','file','signature'},
          'group_endorse':{'id','stamp','note'}, 'group_review':{'id','stamp','note','accept'},
          'group_excel':{'id','stamp'}}


def install(db):
    db.execute("""create table if not exists group_papers(
        id text primary key not null,fund text not null references funds,
        root text not null,day text not null,number text not null,revision integer not null,
        maker text not null references users,created text not null,
        snapshot text not null,seal text not null,unique(fund,number),unique(fund,root,day,revision))""")
    db.execute("""create table if not exists group_actions(
        batch text not null references group_papers,step text not null check(step in ('first','final')),
        reviewer text not null references users,duty text not null,decided text not null,
        accepted integer not null check(accepted in (0,1)),note text not null,
        prior text not null,seal text not null,primary key(batch,step))""")
    db.execute("""create table if not exists review_lapses(
        domain text not null,entry text not null,recorded text not null,primary key(domain,entry))""")
    # Bind a first review to the uninterrupted tenure that granted it.
    # Restrict changes to open records. Other funds and finalized papers remain immutable.
    for tag,event,who,scope in [
        ('disabled','after update of active on users when old.active=1 and new.active=0','old.id',''),
        ('revoked','after delete on grants','old.user',' and b.fund=old.fund'),
        ('reassigned','after update on grants','old.user',' and b.fund=old.fund')]:
        db.execute(f"""create trigger if not exists review_lapse_{tag} {event} begin
            insert or ignore into review_lapses
            select 'group',a.batch,datetime('now') from group_actions a join group_papers b on a.batch=b.id
            where a.step='first' and a.reviewer={who}{scope}
                and not exists(select 1 from group_actions r where r.step='final' and r.batch=b.id);
            insert or ignore into review_lapses
            select 'vehicle',a.id,datetime('now') from vehicle_endorsements a join vehicle_batches b on a.batch=b.id
            where a.reviewer={who}{scope}
                and not exists(select 1 from vehicle_reviews r where r.batch=b.id);
            end""")
    for verb in ('update','delete'):
        db.execute(f"""create trigger if not exists review_lapse_no_{verb} before {verb} on review_lapses
                   begin select raise(abort,'immutable review lapse'); end""")
    for table,match in [('group_papers',"""id=new.id or (fund=new.fund and
                         (number=new.number or (root=new.root and day=new.day and revision=new.revision)))"""),
                        ('group_actions','batch=new.batch and step=new.step')]:
        db.execute(f"""create trigger if not exists {table}_insert before insert on {table}
            when exists(select 1 from {table} where rowid=new.rowid or {match})
            begin select raise(abort,'immutable consolidation'); end""")
        for action in ('update','delete'):
            db.execute(f"""create trigger if not exists {table}_{action} before {action} on {table}
                begin select raise(abort,'immutable consolidation'); end""")


@contextmanager
def atomic(db):
    outer=db.in_transaction
    db.execute('savepoint group_action' if outer else 'begin immediate')
    try:
        yield
        db.execute('release group_action' if outer else 'commit')
    except BaseException:
        if outer:
            db.execute('rollback to group_action')
            db.execute('release group_action')
        else:
            db.rollback()
        raise


def fingerprint(value):
    return digest(encode(value).encode())


def context(db,user,role,f,path,p):
    who=user['id']
    base=one(db,"""select role from grants join users on grants.user=users.id
                 where fund=? and user=? and users.active and not users.admin""",f,who)
    require(base and not dict(user).get('admin') and role in ('prepare','review','read'),DENIED,403)
    require(path in ROUTES,'Unknown consolidation request / 未知合并请求',404)
    require(set(p)<=META|ROUTES[path] and type(p.get('_session','')) is str,
            'Check request fields / 请核实操作字段')
    require(p.get('asUser',who)==who and p.get('fund',f)==f,STALE,409)
    ctx=team.actor(db,f,base['role'],user,path,p)
    require(role==ctx['role'],DENIED,403)
    team.permit(ctx,'reporting')
    if path in ('group_template','group_preview','group_submit'):
        require(role=='prepare',DENIED,403)
    if path in ('group_endorse','group_review'):
        require(role=='review',DENIED,403)
    if path=='group_excel':
        require(role!='read',DENIED,403)
    return ctx


LIST="""select p.id,p.root,p.day,p.number,p.revision,p.maker,m.name makerName,p.created,
        r.reviewer,u.name reviewerName,r.decided,
        case r.accepted when 1 then 'approved' when 0 then 'returned' else 'pending' end status
        from group_papers p join users m on m.id=p.maker
        left join group_actions r on r.batch=p.id and r.step='final'
        left join users u on r.reviewer=u.id where p.fund=?"""


def preceding(db,f,data,root):
    # A later approval must not silently become detached from its source period.
    require(not one(db,LIST+" and p.root=? and p.day>? and (r.accepted is null or r.accepted=1)",
                    f,root,data['day']),
            'A later paper depends on this close / 后续期间已送审或核准，不能追溯改动上期',409)
    last=one(db,LIST+""" and p.root=? and p.day<? and (r.accepted is null or r.accepted=1)
                 order by p.day desc,p.revision desc limit 1""",f,root,data['day'])
    if not last:
        return None,None
    require(last['status']=='approved' and date.fromisoformat(last['day'])+timedelta(days=1)==date.fromisoformat(data['start']),
            'Use the next period after the approved close / 请先核准上期并连续承接',409)
    b=detail(db,f,last['id'],'review')
    return dict(id=b['id'],number=b['number'],day=b['day'],stamp=b['stamp']),b['report']


def prepare(db,f,who,ctx,p):
    require(('data' in p)!=('file' in p),'Use one input / 请选择一种来源')
    if 'file' in p:
        import group_excel
        file=p['file']
        require(type(file) is str and len(file)<11_000_000,group_excel.BAD)
        try:
            raw=base64.b64decode(file,validate=True)
        except ValueError:
            raise Error(422,group_excel.BAD) from None
        data=group_excel.read(raw)
        source=digest(raw)
    else:
        data=p['data']
        source=None
    root=model.perimeter(data)[3][0]
    prior,opening=preceding(db,f,data,root)
    report=model.calculate(data,prior=opening)
    team.permit(ctx,'reporting',report['exposure'])
    last=one(db,LIST+' and p.root=? and p.day=? order by p.revision desc limit 1',f,root,data['day'])
    require(not last or last['status']!='pending',
            'Resolve the pending revision first / 请先复核同一期待审版本',409)
    require(not one(db,'select 1 from group_papers where fund=? and number=?',f,data['number']),
            'Use a new paper number / 请更换底稿编号',409)
    pol=team.policy(db,f)
    fund=one(db,'select name from funds where id=?',f)['name']
    return dict(data=data,report=report,source=source or fingerprint(data),fund=f,fundName=fund,prior=prior,
                sourceKind='xlsx' if source else 'json',maker=who,makerDuty=ctx['duty'],policy=pol,
                required=bool(pol['threshold'] and report['exposure']>=pol['threshold']),
                revision=last['revision']+1 if last else 1,previous=last['id'] if last else '')


def detail(db,f,ident,role):
    require(type(ident) is str,DENIED,403)
    row=one(db,LIST+(' and r.accepted=1' if role=='read' else '')+' and p.id=?',f,ident)
    require(row,'Paper unavailable / 未找到可查看的底稿',404)
    stored=dict(one(db,'select * from group_papers where id=? and fund=?',ident,f))
    seal=stored.pop('seal')
    require(fingerprint(stored)==seal,STALE,409)
    snapshot=json.loads(stored['snapshot'])
    info=dict(row)
    info.update(snapshot)
    info.update(signature=seal,first=None,final=None)
    for r in many(db,"select * from group_actions where batch=? order by step='first' desc",ident):
        signature=r.pop('seal')
        require(r['prior']==seal and fingerprint(r)==signature,STALE,409)
        r['name']=one(db,'select name from users where id=?',r['reviewer'])['name']
        info[r['step']]=dict(r,seal=signature)
        seal=signature
    info['lapsed']=bool(not info['final'] and info['first'] and one(db,
        "select 1 from review_lapses where domain='group' and entry=?",ident))
    info['stamp']=fingerprint([seal,'lapsed']) if info['lapsed'] else seal
    if role=='read':
        for field in ('makerDuty','policy','previous'):
            info.pop(field,None)
        for item in ('first','final'):
            if info[item]:
                for field in ('duty','note','prior'):
                    info[item].pop(field,None)
    return info


def submit(db,f,who,ctx,p):
    snapshot=prepare(db,f,who,ctx,p)
    require(p.get('signature')==fingerprint(snapshot),STALE,409)
    data=snapshot['data']
    record=dict(id=uid(),fund=f,root=snapshot['report']['root'],number=data['number'],day=data['day'],
                revision=snapshot['revision'],maker=who,created=now(),snapshot=encode(snapshot))
    record['seal']=fingerprint(record)
    db.execute("""insert into group_papers(id,fund,root,day,number,revision,maker,created,snapshot,seal)
               values(:id,:fund,:root,:day,:number,:revision,:maker,:created,:snapshot,:seal)""",record)
    audit(db,who,'提交合并底稿',record['id'],f,record['seal'])
    return detail(db,f,record['id'],ctx['role'])


def decide(db,f,who,ctx,path,p):
    b=detail(db,f,p.get('id'),ctx['role'])
    require(b['maker']!=who,'Independent review required / 经办不可自审',403)
    require(b['status']=='pending' and b['stamp']==p.get('stamp'),STALE,409)
    exposure=b['report']['exposure']
    team.permit(ctx,'reporting',exposure)
    first=path=='group_endorse'
    accept=True if first else p.get('accept')
    require(type(accept) is bool,'Invalid decision / 请明确复核决定')
    note=model.clean(p.get('note',''),300,optional=accept)
    if accept:
        require(not b['lapsed'],'First review expired. Return and resubmit / 初审授权失效，请退回重提',409)
        require(b['policy']==team.policy(db,f),'Return and re-submit after policy change / 门槛已变，请退回重新送审',409)
        prior,opening=preceding(db,f,b['data'],b['root'])
        require(b['prior']==prior and b['report']==model.calculate(b['data'],prior=opening),STALE,409)
        if first:
            require(b['required'] and not b['first'],'First review unavailable / 无需重复初审',409)
        elif b['required']:
            r=b['first']
            require(r,'First review required / 需先初审',409)
            require(r['reviewer']!=who,'Different reviewer required / 初审和终审须由不同人员完成',403)
            require(any(c['id']==r['reviewer'] and c['duty']==r['duty'] and
                    team.eligible(c,dict(scope='reporting',amount=exposure,creator=b['maker']))
                    for c in team.reviewers(db,f)),
                    'First review expired. Return and resubmit / 初审授权失效，请退回重提',409)
    r=dict(batch=b['id'],step='first' if first else 'final',reviewer=who,duty=ctx['duty'],
           accepted=int(accept),decided=now(),note=note,prior=b['first']['seal'] if b['first'] else b['signature'])
    r['seal']=fingerprint(r)
    db.execute("""insert into group_actions(batch,step,reviewer,duty,decided,accepted,note,prior,seal)
               values(:batch,:step,:reviewer,:duty,:decided,:accepted,:note,:prior,:seal)""",r)
    audit(db,who,'初审合并底稿' if first else ('核准合并底稿' if accept else '退回合并底稿'),b['id'],f,r['seal'])
    return detail(db,f,b['id'],ctx['role'])


def handle(db,user,role,f,path,p):
    with atomic(db):
        ctx=context(db,user,role,f,path,p)
        who=user['id']
        if path=='group_overview':
            where=' and r.accepted=1' if role=='read' else ''
            return dict(batches=many(db,LIST+where+' order by p.rowid desc',f))
        if path=='group_detail':
            return detail(db,f,p.get('id'),role)
        if path=='group_template':
            from group_excel import template
            return template(),'FundHarbor-Group-Quay.xlsx'
        if path=='group_preview':
            result=prepare(db,f,who,ctx,p)
            return dict(result,signature=fingerprint(result))
        if path=='group_submit':
            return submit(db,f,who,ctx,p)
        if path in ('group_review','group_endorse'):
            return decide(db,f,who,ctx,path,p)
        if path=='group_excel':
            from group_excel import workbook
            b=detail(db,f,p.get('id'),role)
            require(b['status']=='approved' and b['stamp']==p.get('stamp'),STALE,409)
            team.permit(ctx,'reporting',b['report']['exposure'])
            blob=workbook(b)
            audit(db,who,'导出合并底稿',b['id'],f,digest(blob))
            return blob,'FundHarbor-Group-'+b['day']+'-R'+str(b['revision'])+'-'+b['id'][:8]+'.xlsx'
