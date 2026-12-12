"""Synthetic, fully posted two-project acceptance case for the demonstration workspace."""
import json
from business import admin,dispatch

def seed(db,owner,people,*,mode='net',basis=True,policy=True,override=True,ending=True):
    f=admin(db,owner,dict(name='Keel Opportunities'),'fund')['id']
    for person,role in zip(people,('prepare','review','ir','read')):
        admin(db,owner,dict(uid=person['id'],fund=f,role=role),'grant')
    def act(k,path,**p):return dispatch(db,people[k],path,dict(p,fund=f))
    def approve(item):
        act(1,'decision',id=item['id'],version=1,accept=True)
    def post(item):act(1,'post',id=item['id'],version=2)
    def event(t,no,dt,**fields):
        data=dict(type=t,number=no,day=dt,ref='Training LPA / '+no,**fields)
        item=act(0,'op_submit',data=data,signature=act(0,'op_preview',data=data)['signature'])
        act(1,'op_review',id=item['id'],version=1,accept=True)
        if item['payload']['lines']:post(item)
        return item['id']
    start='2025-01-01'
    ids=[]
    participants=[('Drift LP','1200000'),('Pine LP','600000'),('Keel GP','200000')]
    for i,(name,n) in enumerate(participants):
        it=act(0,'interest',code=['L1','L2','G'][i],name=name,commit=n,rate='0',kind='GP' if i==2 else 'LP',
               effective=start,clause='Training agreement §8')
        approve(it);ids.append(it['id'])
        event('kyc','KYC-'+str(i),start,interest=it['id'],category='entity',owners='Training',
              identity='Fictional',signer='Sample',clearance='passed',screening='Cleared',
              suitability='Checked',signed=start,expires='2029-12-31')
    for i in range(2):
        event('terms','FUND-'+str(i),start,interest=ids[i],gp=ids[2],hurdle='0',carry='10',catchup='0',
              tierMetric='moic',tiers=json.dumps([dict(at='1.5',rate='20'),dict(at='2',rate='30')]))
    data=dict(number='CAPITAL',quarter='2025-Q1',investment='2000000',fee=False,due=start)
    cap=act(0,'capital',signature=act(0,'preview',**data)['signature'],**data);approve(cap)
    for i,(_,n) in enumerate(participants):
        item=act(0,'journal',capital=cap['id'],interest=ids[i],day=start,source='IN-'+str(i),amount=n)
        approve(item);post(item)
    if policy:event('deal_policy','POL-01',start,expenseMode=mode)
    lots=[];projects=[]
    for i,name in enumerate(('Cobalt','Juniper')):
        pid=event('project','IC-'+str(i),start,name=name,instrument='Equity',approval='IC',contract='SPA',
                  conditions='Closed',limit='2000000')
        lot=event('buy','BUY-'+str(i),start,project=pid,trade=start,units='100',amount='1000000',bank='BANK-'+str(i))
        if basis and policy:event('deal_basis','BASIS-'+str(i),start,lot=lot,basisMode='auto')
        lots.append(lot);projects.append(pid)
    if override and policy:
        event('deal_terms','SIDE-L2',start,project=projects[0],interest=ids[1],gp=ids[2],hurdle='0',carry='15',catchup='0',
              dayCount='ACT365',interestMode='simple')
    if ending:
        for i,pid in enumerate(projects):
            event('mark','OPEN-FV-'+str(i),'2025-12-31',project=pid,amount='1000000')
        end='2026-01-01'
        sale=event('sell','EXIT-A',end,project=projects[0],lot=lots[0],trade=end,units='100',amount='2500000')
        event('collect','RECEIVE-A',end,sale=sale,bank='CASH-EXIT',amount='2500000')
        event('mark','FV-B',end,project=projects[1],amount='400000')
    return f,ids,projects,lots
