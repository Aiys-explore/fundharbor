"""Isolated training database. No connections to an existing organization."""
from core import one,account,uid
from business import admin,dispatch
import secrets
import os

def setup(db):
    if one(db,'select name from organization'): return
    db.execute('begin immediate')
    if one(db,'select name from organization'):
        db.rollback()
        return
    db.execute("insert into organization values('示例资产 · 样例')")
    account(db,'管理05',secrets.token_hex(24),1)
    owner=one(db,'select * from users where admin=1')
    f=admin(db,owner,{'name':'示例成长二期'},'fund')['id']
    second=admin(db,owner,{'name':'示例创投一期'},'fund')['id']
    people=[]
    for name,role in [('经办01','prepare'),('复核02','review'),('分发03','ir'),('只读04','read')]:
        i=admin(db,owner,dict(user=name,password=secrets.token_hex(24)),'user')['id']
        admin(db,owner,dict(uid=i,fund=f,role=role),'grant')
        if role in ('prepare','review'):
            admin(db,owner,dict(uid=i,fund=second,role='review' if role=='prepare' else 'prepare'),'grant')
        people.append({'id':i,'admin':False})
    def act(k,path,**p):
        return dispatch(db,people[k],path,dict(p,fund=f))
    def approve(item):
        act(1,'decision',id=item['id'],version=1,accept=True)
    ids=[]
    for i,(name,amount,rate) in enumerate([('样例甲实业','60000000','2'),('样例乙投资','38000000','1.5'),('示例合伙','2000000','0')]):
        it=act(0,'interest',code=['LP-01','LP-02','GP-01'][i],name=name,commit=amount,rate=rate,kind='GP' if i==2 else 'LP',effective='2026-01-01',clause=['主协议 §6.1','补充协议 B §2','GP 费用豁免 §4'][i])
        approve(it)
        ids.append(it['id'])
        def submit(data):
            sig=act(0,'op_preview',data=data)['signature']
            case=act(0,'op_submit',data=data,signature=sig)
            act(1,'op_review',id=case['id'],version=1,accept=True)
        submit(dict(type='kyc',interest=it['id'],number='KYC-0'+str(i+1),ref='Demo file',category='entity',
            owners='Sample owner',identity='Sample registration',signer='A. Sample',suitability='Verified',
            clearance='passed',screening='Verified',day='2026-01-01',signed='2026-01-01',expires='2029-12-31'))
    for j in (0,1):
        submit(dict(type='terms',interest=ids[j],gp=ids[2],day='2026-01-01',ref='Demo LPA',number='LPA-0'+str(j+1),
            hurdle=['8','6'][j],carry=['20','15'][j],catchup='0'))
    args=dict(number='CC-07',quarter='2026-Q2',investment='3500000',fee=False,due='2026-07-15')
    call=act(0,'capital',signature=act(0,'preview',**args)['signature'],**args)
    approve(call)
    approve(act(0,'journal',capital=call['id'],interest=ids[0],day='2026-07-10',source='DEMO-0710-01',amount='2100000'))
    act(0,'journal',capital=call['id'],interest=ids[1],day='2026-07-12',source='DEMO-0712-02',amount='1000000')
    # A second, self-contained worked example for exits and carry.
    f=admin(db,owner,dict(name='Harbor I'),'fund')['id']
    for person,role in zip(people,('prepare','review','ir','read')):
        admin(db,owner,dict(uid=person['id'],fund=f,role=role),'grant')
    start='2025-01-01'
    ids=[]
    def post(item):
        act(1,'post',id=item['id'],version=2)
    def event(t,no,dt,**fields):
        data=dict(type=t,number=no,day=dt,ref='Example / '+no,**fields)
        item=act(0,'op_submit',data=data,signature=act(0,'op_preview',data=data)['signature'])
        act(1,'op_review',id=item['id'],version=1,accept=True)
        if item['payload']['lines']:post(item)
        return item['id']
    for i,(name,n) in enumerate([('Atlas LP','6000000'),('Beacon LP','3800000'),('Harbor GP','200000')]):
        it=act(0,'interest',code=['A','B','GP'][i],name=name,commit=n,rate='0',kind='GP' if i==2 else 'LP',effective=start,clause='Demo LPA §6')
        approve(it);ids.append(it['id'])
        event('kyc','KYC-'+str(i),start,interest=it['id'],category='entity',owners='Owner '+str(i),identity='File '+str(i),
              signer='J. Example',clearance='passed',screening='Cleared',suitability='Checked',signed=start,expires='2029-12-31')
    for i in range(2):
        event('terms','TERM-'+str(i),start,interest=ids[i],gp=ids[2],hurdle=['8','6'][i],carry=['20','15'][i],catchup='0')
    data=dict(number='CC-01',quarter='2025-Q1',investment='10000000',fee=False,due=start)
    cap=act(0,'capital',signature=act(0,'preview',**data)['signature'],**data);approve(cap)
    for i,n in enumerate(('6000000','3800000','200000')):
        j=act(0,'journal',capital=cap['id'],interest=ids[i],day=start,source='H-IN-'+str(i),amount=n)
        approve(j);post(j)
    pid=event('project','IC-01',start,name='Tide Analytics',instrument='Series A',approval='IC 01',contract='SPA 01',conditions='Closed',limit='10000000')
    lot=event('buy','INV-01',start,project=pid,trade=start,units='100',amount='10000000',bank='H-BUY')
    event('mark','FV-EXAMPLE-01','2025-12-31',project=pid,amount='10000000')
    end='2026-01-01'
    sale=event('sell','EXIT-01',end,project=pid,lot=lot,trade=end,units='100',amount='15000000',costs='0')
    event('collect','BANK-01',end,sale=sale,bank='H-IN-EXIT',amount='15000000')
    event('plan','AUD-01',end,name='Annual audit',vendor='Audit LLP',frequency='month',method='fixed',amount='12000',start='2026-10-01',end='2026-12-31')
    from deal_example import seed
    seed(db,owner,people)
    db.commit()

