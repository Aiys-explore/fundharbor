"""Two people reconcile an uncertain draft. No action here can access the mailbox."""
from time import time
from core import one,many,clean,uid,now,require,digest,audit

def overview(db,f,packets):
    pending={x['packet']:x for x in many(db,'''select c.id,c.packet,c.requester,c.ref,c.created,c.conclusion,u.name
        from draft_checks c join users u on u.id=c.requester where c.fund=? and c.reviewer is null''',f)}
    for b in packets:
        if b['id'] in pending:b['draftCheck']=pending[b['id']]

def review(db,user,role,f,path,p,b):
    ident=b['id']
    who=user['id']
    initial=path=='draft_check'
    require(role==('ir' if initial else 'review'),'Wrong role / 请由分发岗申请、独立复核岗确认',403)
    require(b['status']=='approved' and b['draft'] in ('unknown','creating') and
            p.get('hash')==b['pdfhash']==digest(b['pdf']),'Draft or PDF changed / 草稿状态或附件已变',409)
    require(not one(db,'select 1 from draft_inflight where packet=? and started>?',ident,int(time())-300),
            'Draft in progress / 草稿仍在处理中，请稍后核对',409)
    require(p.get('confirmed') is True,'Check Outlook manually / 请先人工核实草稿箱')
    current=one(db,'select * from draft_checks where packet=? and reviewer is null',ident)
    if initial:
        require(not current,'A check is pending / 已提交人工核查',409)
        basis=clean(p.get('ref'),'Evidence / 核查依据',240)
        conclusion=p.get('conclusion')
        require(conclusion in ('found','absent'),'Choose a result / 请明确核查结果')
        key=uid()
        db.execute('insert into draft_checks(id,fund,packet,requester,ref,conclusion,created) values(?,?,?,?,?,?,?)',
                   (key,f,ident,who,basis,conclusion,now()))
        audit(db,who,'登记草稿核查',ident,f,key+' · '+conclusion+' · '+basis)
        return dict(id=key)
    require(current and current['id']==p.get('check'),'Stale check / 核查版本已变化',409)
    require(who!=current['requester'],'Independent reviewer required / 核查人与确认人不可相同',403)
    reason=clean(p.get('reason'),'Review evidence / 复核依据',240)
    require(type(p.get('accept')) is bool,'Choose a decision / 请明确复核结果')
    state=('manual_saved' if current['conclusion']=='found' else 'manual_absent') if p['accept'] else 'unknown'
    db.execute('update draft_checks set reviewer=?,decision=?,decided=? where id=?',(who,state,now(),current['id']))
    db.execute('update packets set draft=? where id=?',(state,ident))
    db.execute('delete from draft_inflight where packet=?',(ident,))
    audit(db,who,'复核草稿结果',ident,f,current['id']+' · '+state+' · '+reason)
    return dict(draft=state)
