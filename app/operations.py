"""Approved business events and their linked, separately posted CNY journals."""
from calendar import monthrange
from datetime import date,timedelta
from core import clean,one,encode,require,digest,audit,now
from flow import money,day,find,listing,create,snapshot
from ledger import guard,cutoff,balanced
from performance import rounded,days,waterfall,measures
from contracts import allocations,policy,record_return
import accounts,carry,premium,deals,retention

BANK='银行存款'
CASH={*premium.EVENTS,'buy','collect','dividend','pay','advance','payout','clawback'}
NAMES={'premium_receipt':'代收补偿利息','premium_payout':'代付补偿利息','carry_accrual':'Carry 计提','carry_release':'Carry 冲回','account_rule':'科目分类','fee_rule':'管理费条款','kyc':'KYC','terms':'Carry 条款','project':'项目立项','buy':'投资交割','sell':'项目退出','mark':'持仓估值',
 'collect':'退出收款','dividend':'投资分红','plan':'费用计划','accrue':'费用预提','invoice':'发票核差',
 'pay':'费用支付','advance':'费用预付','release':'预提冲回','distribution':'收益分配','payout':'分配付款','clawback':'业绩报酬回拨','freeze':'暂停准入'}

NAMES.update(hold_return='留存转付 LP',hold_release='Carry 留存解付',deal_policy='逐项目口径',deal_basis='交割出资归属',deal_terms='项目专属条款')

def active(a):
    return a['status']=='approved' and (not a['payload'].get('lines') or a.get('posted'))

def schedule(p):
    at=date.fromisoformat(p['start'])
    end=date.fromisoformat(p['end'])
    periods=[]
    while at<=end:
        m=at.month if p['frequency']=='month' else ((at.month+2)//3)*3
        last=min(end,date(at.year,m,monthrange(at.year,m)[1]))
        periods.append(dict(start=at.isoformat(),period=last.isoformat(),days=(last-at).days+1))
        at=last+timedelta(days=1)
    n=len(periods)
    for i,row in enumerate(periods):
        if p['method']=='fixed':
            amount=p['amount']//n+int(i<p['amount']%n)
        else:
            before=max(0,min(row['days'],days(row['start'],p['step']))) if p['step'] else row['days']
            amount=rounded(p['base']*(before*p['rate']+(row['days']-before)*p['rate2']),3650000)
        row.update(amount=amount,reminder=(date.fromisoformat(row['period'])-timedelta(days=p['lead'])).isoformat())
    return periods

def effective(rows,asof):
    return sorted([a for a in rows if a['kind']=='op' and active(a) and a['payload']['day']<=asof],
                  key=lambda a:(a['payload']['day'],a['payload']['type']=='mark',a.get('posted') or 0))

def checks(rows,asof):
    return {a['payload']['data']['interest']:a for a in effective(rows,asof) if a['payload']['type'] in ('kyc','freeze')}

def admissible(k,at):
    return k and k['payload']['type']=='kyc' and k['payload']['data']['expires']>=at

def model(db,f,at,rows=None):
    if rows is None:rows=listing(db,f)
    actions=effective(rows,at)
    checksBy=checks(rows,at)
    people={}
    for a in reversed(rows):
        if a['kind']!='interest' or not active(a):continue
        i=a['id']; v=a['payload']; k=checksBy.get(i)
        expiry=k['payload']['data'].get('expires','') if k else ''
        status=('future' if v['effective']>at else 'admitted' if admissible(k,at) else
               'missing' if not k else 'frozen' if not expiry else 'expired')
        people[i]=dict(id=i,code=v['code'],name=v['name'],kind=v['kind'],commit=v['commit'],rate=v['rate'],
            effective=v['effective'],expires=expiry,status=status,paid=0,returned=0,pref=0,caught=0,catchLayer=0,
            premiumIn=0,premiumOut=0,carryAccrued=0,accruedGP="",paidInvestment=0,paidFees=0,funding=[],returnedInvestment=0,returnedFees=0,returnHistory=[],
            basis=[],flows=[],unpaid=0,carry=0,paidOut=0,carryPaid=0)
    premiums={};projects={};plans={};lots={};sales={};invoices={};distributions={}
    cash=0
    split=allocations(rows,at)
    for a in sorted([a for a in rows if a['posted'] and a['payload']['day']<=at],key=lambda a:a['posted']):
        v=a['payload']
        cash+=sum(l['amount_cents']*(1 if l['dr_cr']=='D' else -1) for l in v['lines'] if l['account']==BANK)
        if a['kind']=='journal' or (v.get('original') and v.get('interest')):
            n=v['amount']*(-1 if v.get('original') else 1)
            person=people[v['interest']]
            person['paid']+=n
            move=split[a['id']]
            person['paidInvestment']+=move['investment']
            person['paidFees']+=move['fee']
            person['funding'].append(move)
            person['flows'].append((v['day'],-n,a['number']))
            person['basis'].append((v['day'],n))
    for a in actions:
        v=a['payload'];d=v['data'];t=v['type'];i=a['id'];n=v['amount'];dt=v['day'];no=a['number']
        if t=='terms':
            people[d['interest']].update(terms=v['terms'],termsId=i)
        premium.apply(premiums,people,a)
        if t=='project':
            projects[i]=dict(id=i,name=d['name'],number=no,limit=v['limit'],units=0,cost=0,invested=0,
                value=0,valuation='',receivable=0,realized=0,received=0,flows=[],instrument=d['instrument'])
        if t in ('buy','sell','mark','collect','dividend'):
            p=projects[v['project']]
            if t=='buy':
                lots[i]=dict(id=i,project=p['id'],number=no,day=dt,units=v['units'],cost=n)
                p['units']+=v['units'];p['cost']+=n;p['invested']+=n
                p['value']=None;p['valuation']=''
                p['flows'].append((dt,-n,no))
            if t=='sell':
                lot=lots[d['lot']]
                for b in (lot,p):
                    b['units']-=v['units'];b['cost']-=v['cost']
                p['value']=None if p['units'] else 0;p['valuation']=''
                p['realized']+=n-v['cost'];p['receivable']+=n
                sales[i]=dict(id=i,number=no,project=p['id'],amount=n,remaining=n,day=dt)
            if t=='mark':p.update(value=n,valuation=dt)
            if t=='collect':
                sales[d['sale']]['remaining']-=n;p['receivable']-=n
            if t=='dividend':p['realized']+=n
            if t in ('collect','dividend'):
                p['received']+=n;p['flows'].append((dt,n,no))
        if t=='plan':
            plans[i]=dict(id=i,number=no,name=d['name'],vendor=d['vendor'],start=d['start'],end=d['end'],
                schedule=v['schedule'],accrued=0,unbilled=0,invoiced=0,due=0,paid=0,prepaid=0,used=[])
        if t in ('accrue','invoice','pay','advance','release'):
            b=plans[v['plan']]
            if t=='accrue':
                b['accrued']+=n;b['unbilled']+=n;b['used'].append(d['period'])
            if t=='release':
                b['accrued']-=n;b['unbilled']-=n
            if t=='advance':b['prepaid']+=n;b['paid']+=n
            if t=='invoice':
                b['unbilled']=0;b['invoiced']+=n;b['due']+=n-v['offset'];b['prepaid']-=v['offset']
                invoices[i]=dict(id=i,number=no,plan=b['id'],amount=n,remaining=n-v['offset'],day=dt)
            if t=='pay':
                b['due']-=n;b['paid']+=n;invoices[d['invoice']]['remaining']-=n
        if t in carry.EVENTS:carry.position(people,v['rows'])
        if t=='distribution':
            carry.position(people,v.get('carryMovement',[]))
            batch=distributions[i]=dict(id=i,number=no,day=dt,amount=n,rows=[],remaining=n,carry=v['carry'])
            if 'project' in v:batch.update(project=v['project'],poolName=v['poolName'])
            for r in v['rows']:
                b=people[r['interest']]
                record_return(b,r,dt)
                b['returned']+=r['principal'];b['pref']+=r['preferred'];b['caught']+=r['catchup']
                b['catchLayer']+=r.get('layer',0);b['basis'].append((dt,-r['principal']))
                b['unpaid']+=r['net'];b['carry']+=r['carry']
                batch['rows'].append(dict(r,remaining=r['due'],carryRemaining=r['carryIn'],recoverable=0))
            retention.initial(v,batch)
        if t in ('payout','clawback'):
            batch=distributions[d['distribution']]
            r=next(x for x in batch['rows'] if x['interest']==d['interest'])
            person=people[r['interest']]
            if t=='payout':
                r['remaining']-=n;batch['remaining']-=n;r['carryRemaining']-=v['carryPaid']
                r['recoverable']+=v['carryPaid'];person['carryPaid']+=v['carryPaid']
                own=n-v['carryPaid']
                person['unpaid']-=own;person['paidOut']+=own
                if own:person['flows'].append((dt,own,no))
            else:
                r['recoverable']-=n;person['carryPaid']-=n
        if t=='hold_return':people[d['interest']]['unpaid']+=n
        if t in ('payout','clawback','hold_release','hold_return'):retention.apply(distributions[d['distribution']],v)
    reserved=sum(x['remaining'] for x in distributions.values())
    fees=sum(b['unbilled']+b['due'] for b in plans.values())
    prepaid=sum(b['prepaid'] for b in plans.values())
    due=[]
    for b in plans.values():
        for r in b['schedule']:
            if r['period'] not in b['used'] and r['amount'] and r['reminder']<=at:
                due.append(dict(r,plan=b['id'],name=b['name'],ready=r['period']<=at))
    held=sum(x['held'] for x in premiums.values())
    provision=sum(x['carryAccrued'] for x in people.values())
    nav=accounts.bridge(rows,at,projects.values(),provision)
    accounts.settlement_tie(nav,people.values(),distributions.values(),held)
    cash=nav['cash']
    s=dict(asof=at,navBridge=nav,carryBalance=provision,fundName=one(db,'select name from funds where id=?',f)['name'],cash=cash,feesDue=fees,
        premiums=list(premiums.values()),premiumHeld=held,reserved=reserved,prepaid=prepaid,available=cash-reserved-fees-held,people=list(people.values()),projects=list(projects.values()),
        lots=list(lots.values()),sales=list(sales.values()),invoices=list(invoices.values()),distributions=list(distributions.values()),
        plans=list(plans.values()),reminders=sorted(due,key=lambda r:r['period']),cutoff=cutoff(db,f))
    withheld=retention.balances(s)
    if withheld:s['retention']=withheld
    return deals.attach(s,actions)

def lookup(seq,i):
    item=next((x for x in seq if x['id']==i),None)
    require(item,'Missing or inactive reference / 关联事项未生效或不在当前基金',404)
    return item

def calc(db,f,raw,skip=None):
    require(type(raw)==dict and all(type(x)==str and len(x)<=(100000 if k=='shares' and raw.get('type')=='deal_basis' else 600)
            for k,x in raw.items()),'Invalid input / 录入格式不正确')
    d={k:x.strip() for k,x in raw.items() if x.strip()}
    def field(k):return clean(d.get(k),k,500)
    t=field('type');dt=day(d['day'])
    require(t in NAMES and '2000'<=dt[:4]<='2099','Invalid event or date / 事项或日期错误')
    no=clean(d.get('number'),'Number / 编号',40)
    ref=field('ref')
    rows=listing(db,f)
    if t not in ('kyc','freeze','project','plan'):guard(db,f,dt)
    if 'evidenceHash' in d:
        import re
        require(re.fullmatch('[a-f0-9]{64}',d['evidenceHash']),'Invalid evidence hash / 依据指纹错误')
    if t not in ('kyc','freeze','project','plan','fee_rule'):carry.protect(rows,dt)
    s=model(db,f,dt,rows)
    items=[a for a in rows if a['kind']=='op' and a['id']!=skip and a['status'] not in ('void','returned')]
    final=[a['payload'] for a in items if active(a)]
    v=dict(type=t,data=d,day=dt,memo=NAMES[t]+' · '+no,amount=0,lines=[])
    def debit(account,n):
        if n:v['lines'].append(dict(account=account,amount_cents=abs(n),currency='CNY',dr_cr='D' if n>0 else 'C'))
    def amt(key='amount',positive=True):return money(d.get(key,'0'),positive)
    def check_cash(n,free=True):
        require(n<=(s['available'] if free else s['cash']-s['premiumHeld']),'Insufficient cash / 可用资金不足',409)
        # A back-dated disbursement must also respect cash already used on later dates.
        future={a['payload']['day'] for a in rows if a.get('posted') and a['payload']['day']>dt}
        for horizon in sorted(future):
            later=model(db,f,horizon,rows)
            require(n<=(later['available'] if free else later['cash']-later['premiumHeld']),
                'Insufficient cash at a later date / 倒签将导致后续资金不足',409)
    if t in ('distribution','payout','clawback','hold_release','hold_return',*premium.EVENTS):
        require(not s['navBridge']['payableDiff'],'Payable mismatch / 分配或补偿款应付与分户台账不符',409)
    if t in CASH:
        bank=clean(d.get('bank'),'Bank reference / 流水号',64).upper()
        require(not any(a['kind']=='journal' and a['number'].upper()==bank for a in rows)
            and not any(a['payload'].get('bank')==bank for a in items),'Duplicate bank reference / 银行流水已登记',409)
        v['bank']=bank
    if t in ('carry_accrual','distribution'):
        from fx_control import valuation_evidence
        evidence=valuation_evidence(db,f,rows,dt)
        if evidence:v['valuationEvidence']=evidence
    if t in (*carry.EVENTS,'distribution') and not s['dealPolicy']:
        require(not any(x['type']=='deal_policy' for x in final),
                'Policy already chosen / 不得在逐项目口径生效日前倒签分配或计提',409)
    if t in deals.CONFIG:
        deals.configure(s,v,final)
    elif t in carry.EVENTS:
        carry.calculate(s,v,items,debit)
    elif t in premium.EVENTS:
        premium.settle(s,v,final,debit,lookup)
    elif t=='account_rule':
        name=field('name');code=clean(field('code'),'Code / 编码',30)
        category=field('category')
        require(category in accounts.ACCOUNT_TYPES and not name.startswith('费用 · '),'Check classification / 科目类别错误')
        cash=d.get('cash','no')
        require(cash in ('yes','no') and (cash=='no' or category=='asset'),'Cash must be an asset / 资金科目应为资产')
        chart=accounts.categories(rows,'9999-12-31')
        require(name not in chart and code.casefold() not in {c['code'].casefold() for c in chart.values()},
                'Duplicate account / 科目名称或编码重复',409)
        v.update(name=name,account=dict(name=name,code=code,category=category,cash=cash=='yes'))
    elif t=='fee_rule':
        from contracts import fee_rule,next_quarter
        key=field('interest')
        person=lookup(s['people'],key)
        require(person['effective']<=dt,'Agreement not effective / 合同尚未生效',409)
        require(not any(x['type']=='fee_rule' and x['data']['interest']==key and x['day']>=dt for x in final),
                'Use a later effective date / 更新必须晚于上个版本',409)
        for item in rows:
            if item['kind']!='capital' or item['status']!='approved':continue
            cc=item['payload']
            if not cc['fee'] or not any(r['interest']==key for r in cc['rows']):continue
            q=cc['quarter']
            require(next_quarter(f"{q[:4]}-{1+3*(int(q[-1])-1):02d}-01")<=dt,
                    'Billed period / 已核准缴款期不可倒签调费',409)
        v.update(name=person['name'],code=person['code'],rule=fee_rule(d,money(field('rate'))))
    elif t in ('kyc','freeze','terms'):
        i=field('interest');a=lookup(s['people'],i)
        v['name']=a['name'];v['code']=a['code']
        require(not any(x['type'] in (('kyc','freeze') if t!='terms' else ('terms',)) and x['data']['interest']==i and x['day']>=dt for x in final),
            'Use a later effective date / 更新必须晚于上个版本',409)
        if t=='kyc':
            require(d.get('clearance')=='passed','Clearance required / 未通过筛查请补正或暂停准入')
            require(d.get('category') in ('entity','person'),'Choose investor type / 请选择投资者类别')
            for k in ('identity','signer','suitability','screening'):field(k)
            if d['category']=='entity':field('owners')
            require(day(d['signed'])<=dt<=day(d['expires']),'Check signature and expiry / 核对签回日与到期日')
        if t=='terms':
            require(all(k in d for k in ('hurdle','carry','catchup')),'Enter all rates / 请明确全部费率')
            gp=lookup(s['people'],field('gp'))
            require(a['kind']=='LP' and gp['kind']=='GP','Select LP and GP separately / 分别选择 LP 与 GP')
            require(not a['carryAccrued'],'Reverse prior accrual / 修改条款前请先冲回原计提',409)
            h,c,k=[amt(x,False) for x in ('hurdle','carry','catchup')]
            require(h<=10000 and c<10000 and (not k or c<k<=10000),'Check rates / 追补率须为零或高于 Carry，费率不能超限')
            require(not any(x['type']=='distribution' and any(r['interest']==i for r in x['rows']) for x in final),
                    'Terms locked after declaration / 已有分配，条款不可追溯修改',409)
            v['terms']=deals.terms(d)
            premium.terms(s,v,a,lookup)
    elif t=='project':
        for k in ('name','instrument','approval','contract','conditions'):field(k)
        v['limit']=amt('limit')
    elif t in ('buy','sell','collect','mark','dividend'):
        if t=='collect':
            sale=lookup(s['sales'],field('sale'));pid=sale['project']
        else:pid=field('project')
        proj=lookup(s['projects'],pid)
        later=[x for x in final if x.get('project')==pid and x['day']>dt]
        if t=='mark' and d.get('priorMark')=='yes':
            when=date.fromisoformat(dt)
            require(when.day==monthrange(when.year,when.month)[1] and later and
                    all(x['type']=='mark' for x in later) and
                    not any(x['type']=='distribution' and x['day']>dt for x in final),
                    'Prior month-end marks only / 仅可补录未锁月末且之后仅有估值、没有交易或分配的持仓',409)
            v['priorMark']=dict(next=min(x['day'] for x in later),count=len(later))
        else:
            require(not later,'Later trade already posted / 已存在后续交易',409)
        v['project']=pid;v['name']=proj['name']
        n=amt(positive=t!='mark')
        if t in ('buy','sell'):
            require(proj['valuation']!=dt,'Closing value already approved / 当日已经核准收盘估值',409)
            require(day(d['trade'])<=dt,'Trade must precede settlement / 交易日晚于交收日')
            q=amt('units');v['units']=q
            charge=amt('costs',False)
            if t=='buy':
                if s.get('dealPolicy'):
                    pool=deals.get(s['pools'],pid)
                    require(not pool['declared'] and not pool['provision'],
                            'Separate follow-on required / 项目已分配或仍有计提，请先冲回计提或为追加轮次单独立项',409)
                n+=charge
                require(n+proj['invested']<=proj['limit'],'Investment limit exceeded / 超过项目额度',409)
                check_cash(n)
                debit('长期股权投资',n);debit(BANK,-n)
            else:
                lot=lookup(s['lots'],field('lot'))
                require(lot['project']==pid and lot['day']<=d['trade'] and 0<q<=lot['units'] and n>=charge,
                        'Invalid lot, price or quantity / 批次、对价或数量错误')
                cost=rounded(q*lot['cost'],lot['units'])
                n-=charge
                v.update(cost=cost,realized=n-cost)
                debit('应收退出款',n);debit('长期股权投资',-cost);debit('投资收益',cost-n)
        if t=='mark':
            require(proj['units']>0,'No remaining investment / 无剩余持仓')
            require(proj['valuation']!=dt,'Duplicate valuation / 当日已有估值',409)
            lots=[(l['id'],l['units'],l['cost']) for l in s['lots'] if l['project']==pid]
            moves=[(r['id'],r['version'],r['posted']) for r in rows if r.get('posted')
                   and r['payload'].get('project')==pid and r['payload']['day']<=dt
                   and r['payload'].get('type') in ('buy','sell')]
            v['position']=dict(units=proj['units'],cost=proj['cost'],signature=digest(encode([lots,moves]).encode()))
        if t=='collect':
            require(n<=sale['remaining'],'Exceeds receivable / 超出应收余额')
            debit(BANK,n);debit('应收退出款',-n)
        if t=='dividend':
            require(proj['invested']>0,'No investment / 无投资记录')
            debit(BANK,n);debit('投资收益',-n)
        v['amount']=n
    elif t=='plan':
        for k in ('name','vendor'):field(k)
        start=day(d['start']);end=day(d['end'])
        require('2000'<=start[:4] and end[:4]<='2099' and 0<=days(start,end)<=3660 and d['frequency'] in ('month','quarter'),
            'Check dates and frequency / 请核对服务期和频率')
        require(d['method'] in ('fixed','rate'),'Check method / 计费方法错误')
        p=dict(d,lead=int(d.get('lead','7')),step=d.get('step',''))
        require(0<=p['lead']<=365,'Check reminder / 核对提醒天数')
        if d.get('interest'):
            holder=lookup(s['people'],d['interest'])
            require(holder['status']=='admitted','Agreement not admitted / 合同未准入',409)
            require(p['method']=='rate' and amt('base')==holder['commit'] and amt('rate',False)==holder['rate'],
                    'Check agreement fee basis / 合同费率或基数不符')
            require(not any(x['payload']['type']=='plan' and x['payload']['data'].get('interest')==d['interest']
                and x['payload']['data']['start']<=end and x['payload']['data']['end']>=start for x in items),
                'Management fee period overlaps / 同户管理费期间重叠',409)
            v.update(code=holder['code'],interestId=holder['id'])
        if p['method']=='fixed':p['amount']=amt()
        else:
            p.update(base=amt('base'),rate=amt('rate',False),rate2=amt('rate2',False))
            require(p['rate']<=10000 and p['rate2']<=10000,'Check rate / 费率超限')
            require('rate' in d and (not p['rate2'] or p['step']),'Specify both rates and change date / 核对费率和调费日期')
            if p['step']:require(start<day(p['step'])<=end and 'rate2' in d,'Invalid rate change / 分段日期或费率错误')
        v['schedule']=schedule(p);v['amount']=sum(x['amount'] for x in v['schedule'])
        require(v['amount']>0,'No expense / 费用为零')
    elif t in ('accrue','release','advance','invoice','pay'):
        if t=='pay':
            invoice=lookup(s['invoices'],field('invoice'));pid=invoice['plan']
        else:pid=field('plan')
        b=lookup(s['plans'],pid)
        require(not any(x.get('plan')==pid and x['day']>dt for x in final),'Later expense already posted / 已有后续费用',409)
        v.update(plan=pid,name=b['name'])
        expense='费用 · '+b['name'];liability='预提费用';payable='应付费用'
        if t=='accrue':
            period=day(d['period'])
            part=next((x for x in b['schedule'] if x['period']==period),None)
            require(part and period<=dt and part['amount']>0,'Not yet due / 非计提期间或未到期')
            require(not any(x['payload']['type']=='accrue' and x['payload']['plan']==pid and x['payload']['data']['period']==period for x in items),
                'Already accrued / 该期已计提或送审',409)
            n=part['amount'];debit(expense,n);debit(liability,-n)
        else:n=amt()
        if t=='release':
            require(n<=b['unbilled'],'Exceeds accrual / 冲回超过未结预提')
            debit(liability,n);debit(expense,-n)
        if t=='advance':
            check_cash(n);debit('预付费用',n);debit(BANK,-n)
        if t=='invoice':
            u=b['unbilled'];off=min(n,b['prepaid'])
            require(u or off,'Accrue before invoicing / 请先预提或预付')
            v.update(variance=n-u,offset=off)
            debit(liability,u);debit(expense,n-u);debit(payable,-(n-off));debit('预付费用',-off)
        if t=='pay':
            require(n<=invoice['remaining'],'Exceeds invoice / 超出未付金额')
            check_cash(n,False)
            require(n<=s['cash']-s['reserved']-s['premiumHeld'],'Funds reserved / 款项已预留')
            debit(payable,n);debit(BANK,-n)
        v['amount']=n
    elif t=='distribution':
        n=amt();check_cash(n)
        require(not any(x['type']=='distribution' and x['day']>dt for x in final),'Later distribution exists / 已存在后续分配',409)
        for a in s['people']:
            if a['paid']:require(a['status']=='admitted','KYC not current / 请先更新出资人 KYC',409)
        calc=deals.declaration(s,v,n)
        require(all(lookup(s['people'],r['interest'])['status']=='admitted' for r in calc),'Check GP KYC / GP 准入未生效')
        v.update(rows=calc,amount=n,carry=sum(x['carry'] for x in calc),principal=sum(x['principal'] for x in calc),
            preferred=sum(x['preferred'] for x in calc),catchup=sum(x['catchup'] for x in calc))
        debit('投资人来款待分配',v['principal']);debit('利润分配',n-v['principal'])
        held=retention.declare(s,v)
        debit('应付投资人分配',v['carry']-n);debit('应付业绩报酬',held-v['carry']);debit(retention.ACCOUNT,-held)
        carry.crystal(s,v,debit)
    elif t in ('hold_release','hold_return'):retention.release(s,v,final,debit,lookup)
    elif t in ('payout','clawback'):
        b=lookup(s['distributions'],field('distribution'))
        if 'heldBalance' in b:retention.ordered(b,dt,final)
        r=next((x for x in b['rows'] if x['interest']==field('interest')),None)
        require(r,'Wrong beneficiary / 收款人不属于本批次')
        require(not any(x['type'] in ('payout','clawback') and x['data']['distribution']==b['id'] and
                x['data']['interest']==r['interest'] and x['day']>dt for x in final),
                'Later beneficiary payment exists / 该户已有后续付款或回拨',409)
        n=amt();v.update(amount=n,name=r['name'])
        if t=='payout':
            require(lookup(s['people'],r['interest'])['status']=='admitted','Update KYC / 请更新准入')
            require(n<=r['remaining']-r.get('retained',0),'Exceeds available distribution / 超出该户当前可付金额')
            check_cash(n,False)
            v['carryPaid']=max(0,n-(r['remaining']-r['carryRemaining']))
            if 'heldBalance' in b and v['carryPaid']:
                v['carrySources']=retention.sources(b,r['interest'],v['carryPaid'])
            debit('应付投资人分配',n-v['carryPaid']);debit('应付业绩报酬',v['carryPaid']);debit(BANK,-n)
        else:
            require(n<=r['recoverable'],'Exceeds paid carry / 超出已付且未回拨的 Carry')
            if 'heldBalance' in b:
                v['refunds']=retention.sources(b,r['interest'],n,refund=True)
                if b.get('project'):v.update(project=b['project'],poolName=b['poolName'])
            else:deals.clawback(s,v,b,r['interest'],n,final)
            debit(BANK,n);debit('利润分配',-n)
    if v['lines']:require(balanced(v['lines']),'Unbalanced entry / 借贷不平')
    require(v['amount']<=9000000000000000,'Amount out of range / 金额过大')
    v['signature']=digest(encode(v).encode())
    return v

def check_current(db,f,a):
    v=a['payload']
    current=calc(db,f,v['data'],a['id'])
    require(current['signature']==v['signature'],'Data changed. Review again / 试算结果已变，请重新提交',409)

def guard_receipt(db,f,dt):
    carry.protect(listing(db,f),dt)
    require(not any(a['payload']['type']=='distribution' and a['payload']['day']>=dt for a in effective(listing(db,f),'2099-12-31')),
        'Allocation already fixed / 已有后续分配，不能倒签变更实缴',409)

def handle(db,user,role,f,path,p,*,scope='all'):
    actor=user['id']
    require(role in ('prepare','review','read'),'No access / 无运营权限',403)
    if path in ('ops','op_report'):
        at=day(p.get('asof',date.today().isoformat()))
        rows=listing(db,f)
        s=model(db,f,at,rows)
        s['metrics']=measures(s)
        if s['dealPolicy'] and scope in ('all','operations'):
            import carry_review
            s['carryReview']=carry_review.evaluate(db,f,s,rows)
        from team import domain
        records=[]
        for a in rows:
            if a['kind']!='op' or scope not in ('all',domain(a)):continue
            if role=='read':
                if not active(a) or a['payload']['type'] in ('kyc','freeze'):continue
                a['payload'].pop('data',None)
                a['payload'].pop('bank',None)
                a['payload'].pop('signature',None)
                a['payload'].pop('valuationEvidence',None)
            records.append(a)
        s['records']=records
        if path=='ops':
            if scope in ('ledger','investor'):
                # No vendor details, project cash flows or transaction records for unrelated duties.
                for k in ('sales','projects','invoices','plans','lots','distributions','reminders','pools'):s[k]=[]
                s['dealPolicy']=None
                s.pop('retention',None)
                if scope=='ledger':
                    s['people']=[]
                    s['premiums']=[]
                    s['metrics']={}
                else:
                    s['metrics']={}
                    for person in s['people']:
                        for field in ('funding','basis','flows','returnHistory'):person.pop(field,None)
            return s
        require(role!='read','Read only / 只读不可导出',403)
        from reporting import report
        import carry_note
        s['carryDetail']=carry_note.make(s,rows,'0001-01-01',at)
        out=report(s,p)
        audit(db,actor,'导出业绩报告',at,f,digest(out))
        return out,'FundHarbor-'+at+'.xlsx'
    if path=='op_review':
        a=find(db,f,p['id'])
        require(a['kind']=='op','Invalid item / 事项不符')
        require(role=='review' and a['creator']!=actor,'Independent review required / 须独立复核',403)
        require(type(p.get('version')) is int and a['version']==p['version'] and a['status']=='pending','Stale version / 事项已处理',409)
        require(type(p.get('accept'))==bool,'Invalid decision / 审批意见不符')
        if p['accept']:
            check_current(db,f,a)
            status='approved';note=''
        else:
            status='returned';note=clean(p.get('note'),'Reason / 原因',200)
        reviewer=actor
    elif path=='op_void':
        a=find(db,f,p['id'])
        require(a['kind']=='op' and role=='prepare' and a['creator']==actor,'Only the preparer may withdraw / 限原经办撤回',403)
        require(type(p.get('version')) is int and a['version']==p['version'] and a['status'] in ('pending','returned'),'Stale version / 事项已处理',409)
        status='void';note=clean(p.get('note'),'Reason / 原因',200);reviewer=None
    elif path=='op_return':
        a=find(db,f,p['id'])
        require(a['kind']=='op' and role=='review' and a['creator']!=actor,'Independent review required / 须独立复核',403)
        require(type(p.get('version')) is int and a['version']==p['version'] and a['status']=='approved' and a['payload']['lines'] and
            not one(db,'select 1 from postings where item=?',a['id']),'Posted or inactive / 已过账或不可退回',409)
        status='returned';note=clean(p.get('note'),'Reason / 原因',200);reviewer=actor
    else:
        require(role=='prepare','Preparer only / 限经办岗',403)
        v=calc(db,f,p['data'])
        if path=='op_preview':return v
        require(v['signature']==p.get('signature'),'Preview expired / 请重新试算',409)
        return create(db,f,actor,'op',v['data']['number'],v)
    db.execute('update actions set status=?,reviewer=?,note=?,version=version+1 where id=?',(status,reviewer,note,a['id']))
    new=find(db,f,a['id']);snapshot(db,new)
    audit(db,actor,'Ops · '+a['payload']['type']+' · '+status,a['number'],f,'R'+str(new['version']))
    return new
