"""Close-based statements. All financial numbers in signed integer fen until presentation."""
from datetime import date,timedelta
from calendar import monthrange
import json,re,zlib
from core import require,one,many,uid,now,encode,digest,audit,clean
from flow import listing
import ledger,operations,accounts
from performance import measures,waterfall

SECTIONS=('balance','income','cash','capital','portfolio','performance','journal')
def boundaries(month,span):
    require(isinstance(month,str) and re.fullmatch('20[0-9]{2}-(0[1-9]|1[0-2])',month),'Invalid period / 账务月份错误')
    require(span in ('month','quarter','year','itd'),'Invalid span / 请选择有效期间')
    y,m=map(int,month.split('-'))
    start={'month':m,'quarter':(m-1)//3*3+1,'year':1,'itd':1}[span]
    return ('0001-01-01' if span=='itd' else date(y,start,1).isoformat(),date(y,m,monthrange(y,m)[1]).isoformat())

def settings(p):
    span=p.get('span','month')
    language=p.get('language','zh')
    boundaries(p['month'],span)
    title=clean(p.get('title') or ('基金财务报告' if language=='zh' else 'Fund financial statements'),'Title / 标题',96)
    sections=p.get('sections',list(SECTIONS))
    require(language in ('zh','en') and type(sections) is list and 1<=len(sections)<=len(SECTIONS)
        and all(k in SECTIONS for k in sections) and len(set(sections))==len(sections),'Invalid report layout / 报表页面设置无效')
    return dict(month=p['month'],span=span,language=language,title=title,sections=sections)

def financials(db,f,p):
    config=settings(p)
    month,span=config['month'],config['span']
    start,end=boundaries(month,span)
    rows=listing(db,f)
    today=operations.model(db,f,end,rows)
    today['people']=[a for a in today['people'] if a['effective']<=end or a['paid']]
    perf=measures(today)
    b=today['navBridge']
    booked=[a for a in rows if a['posted'] and a['payload']['day']<=end]
    if span=='itd':start=min((a['payload']['day'] for a in booked),default=month+'-01')
    prior=(date.fromisoformat(start)-timedelta(days=1)).isoformat() if start>'0001-01-01' else '0000-12-31'
    prev=operations.model(db,f,prior,rows)['navBridge']
    gl=ledger.view(db,f,month)
    lock=one(db,'select cutoff,signature from periods where fund=? and cutoff>=? order by cutoff limit 1',f,end)
    issues=[]
    def report_if(bad,reason):
        if bad:issues.append(reason)
    report_if(not lock,'Period open / 该期间尚未锁账')
    report_if(not booked,'No posted entries / 尚无已过账凭证')
    report_if(gl['blocked'],'Pending vouchers / 有未处理凭证')
    report_if(b['unmapped'] or prev['unmapped'],'Unmapped accounts / 期初或期末有未分类科目')
    report_if(b['missing'] or prev['missing'],'Missing marks / 期初或期末存在未估值投资')
    report_if(b.get('payableDiff') or prev.get('payableDiff'),'Payable mismatch / 分配或补偿应付与逐户台账不符')
    report_if(not b['complete'] or not prev['complete'],'Ledger mismatch / 期初或期末与总账不符')
    report_if(b['gross'] is not None and b['gross']<0,'Loss allocation required / 负净值须另行核定亏损分摊')
    report_if(not today.get('dealPolicy') and any(a['kind']=='LP' and a['paid']>0 and not a.get('terms') for a in today['people']),
        'Missing Carry terms / 缺少已实缴 LP 的核准合同条款')
    report_if(b['estimatedCarry'] is None,'No liquidation basis / 缺少可用实缴、条款或估值')
    report_if(b['adjustment'] not in (None,0),'Adjust Carry before approval / 尚有未入账的 Carry 差额')
    fair=b['unrealized']-prev['unrealized'] if not b['missing'] and not prev['missing'] else None
    period=dict(income=b['income']-prev['income'],expenses=b['expenses']-prev['expenses'],result=b['result']-prev['result'],
                valuationChange=fair,net=None if fair is None else b['result']-prev['result']+fair)
    movement=b['capital']-prev['capital']
    period['capitalMovement']=movement
    period['opening']=prev['bookNet']
    period['closing']=b['bookNet']
    period['diff']=None if None in (period['opening'],period['net'],period['closing']) else period['opening']+movement+period['net']-period['closing']
    report_if(period['diff']!=0,'Movement mismatch / 期初、损益、资本变化与期末不符')
    chart=accounts.categories(rows,end)
    journal=[x for x in ledger.postings(db,f,end) if x['day']>=start]
    flows=[]
    totals={}
    reconciliations=[]
    transferred=fx_effect=0
    byid={a['id']:a for a in rows}
    for x in journal:
        v=byid[x['item']]['payload']
        n=sum(l['amount_cents']*(1 if l['dr_cr']=='D' else -1) for l in x['lines'] if chart.get(l['account'],{}).get('cash'))
        if n:
            kind='subscription' if x['kind']=='journal' else 'subscription_reversal' if v.get('interest') and v.get('original') else v.get('type','je0092' if x.get('je') else 'manual')
            fx=(v.get('basis') or v.get('reverse_basis') or {}).get('kind')
            if fx in ('fx','opening'):
                if fx=='fx':fx_effect+=n
                else:transferred+=n
                reconciliations.append(dict(day=x['day'],seq=x['seq'],number=x['source'],kind=fx,amount=n))
                continue
            totals[kind]=totals.get(kind,0)+n
            flows.append(dict(day=x['day'],seq=x['seq'],number=x['source'],kind=kind,amount=n))
    cash=dict(opening=prev['cash'],change=sum(totals.values()),closing=b['cash'],groups=totals,details=flows)
    if reconciliations:
        cash.update(openingTransfer=transferred,fxEffect=fx_effect,bridge=reconciliations,
                    netFlows=cash['change'],change=cash['change']+transferred+fx_effect)
    cash['diff']=cash['opening']+cash['change']-cash['closing']
    report_if(cash['diff'],'Cash flow mismatch / 现金流与总账不符')
    allocation={}
    if b['estimatedCarry'] is not None and b['gross'] and b['gross']>0:
        from deals import estimate_by_owner
        allocation={r['interest']:r for r in estimate_by_owner(today)}
    capital=[]
    for a in today['people']:
        if a['effective']>end and not a['paid']:continue
        r=allocation.get(a['id'],{})
        x={k:a[k] for k in ('id','code','name','kind','commit','paid','paidInvestment','paidFees','returned','carryAccrued','unpaid','paidOut','carryPaid')}
        x.update(preferred=a['pref'],declaredCarry=a['carry'],terms=a.get('termsId',''))
        for k in ('gross','net','carry','carryIn'):
            x[k]=r.get(k,0) if b['estimatedCarry'] is not None else None
        capital.append(x)
    if b['net'] is not None:
        report_if(sum(x['net'] for x in capital)!=b['net'],'Capital mismatch / 分户权益合计不等于净值')
        report_if(any(x['carry']!=x['carryAccrued'] for x in capital),'LP Carry mismatch / 逐户 Carry 与账面不符')
    valuation=[{k:t[k] for k in ('number','name','instrument','units','invested','cost','received','receivable','realized','value','valuation')} for t in today['projects']]
    refs=[dict(id=a['id'],version=a['version'],seq=a['posted'],number=a['number'],sha=digest(encode(a['payload']).encode()))
          for a in sorted(booked,key=lambda a:a['posted'])]
    s=dict(**config,start=start,end=end,fund=f,fundName=today['fundName'],balance=b,income=period,cash=cash,
        capital=capital,portfolio=valuation,performance=perf,journal=journal,blockedEntries=gl['blocked'],
        evidence=refs,lock=dict(lock) if lock else None,blockers=issues)
    import security_marks
    if today.get('retention'):s['retention']=today['retention']
    positions=security_marks.checks(db,f,rows,end)
    if positions:
        s['securityReviews']=positions
        issues.extend(x['issue'] for x in positions if x['issue'])
    import fx_control
    reviewed=fx_control.checks(db,f,rows,end,chart)
    if reviewed:
        s['fxReviews']=reviewed
        issues.extend(x['issue'] for x in reviewed if x['issue'])
    import carry_note
    detail=carry_note.make(today,rows,start,end)
    if detail:
        s['carryDetail']=detail
        issues.extend(detail['hardStops'])
    elif any(a['kind']=='LP' and a['paid'] for a in today['people']):
        # Flat whole-fund contracts do not add the project appendices. Preserve the
        # actual posted recipient even if a newer policy names a different GP.
        labels={a['id']:a['code'] for a in today['people']}
        numbers={a['id']:a['number'] for a in rows}
        by_id={x['id']:x for x in capital}
        s['wholeAttribution']=[]
        for a in today['people']:
            if a['kind']!='LP' or not (a['paid'] or a['carryAccrued']):continue
            allocated=by_id[a['id']]
            booked=a['carryAccrued']
            recipient=labels.get(a.get('accruedGP'),'') if booked else ''
            target=labels.get((a.get('terms') or {}).get('gp'),'')
            report_if(bool(booked and (not recipient or recipient!=target)),
                      'GP mismatch / 账面业绩报酬受益人和条款不符')
            s['wholeAttribution'].append(dict(project='',number='',interest=a['id'],kind='LP',code=a['code'],
                contract=numbers.get(a.get('termsId'),''),booked=booked,bookedGP=recipient,
                gp=target,carry=allocated['carry']))
    s['signature']=digest(encode(s).encode())
    return s

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review','read'),'No financial access / 无财务报告权限',403)
    actor=user['id']
    if path=='financial_format':
        require(role=='prepare','Preparer only / 仅经办可保存模板',403)
        config=settings(p)
        config.pop('month')
        i=uid()
        name=clean(p.get('name'),'Name / 模板名',50)
        db.execute('insert into financial_formats values(?,?,?,?,?,?)',(i,f,actor,name,encode(config),now()))
        audit(db,actor,'保存财报模板',name,f)
        return dict(id=i)
    if path in ('financials','financial_submit','financial_preview'):
        if path=='financial_submit':require(role=='prepare','Preparer required / 仅经办可发起',403)
        if path=='financial_preview':require(role!='read','No export / 只读不可导出',403)
        s=financials(db,f,p)
        if path=='financials':
            history=many(db,'''select r.id,r.version,r.status,r.revision,r.signature,r.created,r.note,r.creator,u.name author,v.name checker
                from financial_reports r join users u on u.id=r.creator left join users v on v.id=r.reviewer
                where r.fund=? and r.month=? order by r.revision desc''',f,p['month'])
            formats=[dict(id=x['id'],name=x['name'],**json.loads(x['parameters'])) for x in many(db,'select * from financial_formats where fund=? order by created',f)]
            if role=='read':
                for key in ('fxReviews','securityReviews'):
                    for x in s.get(key,[]):
                        x.pop('signature',None)
                        x.pop('version',None)
                        for position in x.get('positions',[]):position.pop('key',None)
                for x in s['journal']:
                    x.pop('je',None)
                    x.pop('basis',None)
                    x.pop('security',None)
                    for l in x['lines']:l.pop('desc',None)
            return dict(s,history=history,formats=formats)
        require(s['signature']==p.get('signature'),'Report changed / 请刷新核对报表',409)
        if path=='financial_preview':
            from statement_files import render
            fmt=p.get('format','xlsx')
            data=render(s,fmt)
            audit(db,actor,'导出财务草稿',s['month'],f,digest(data))
            return data,'FundHarbor-DRAFT-'+s['month']+'.'+fmt
        require(not s['blockers'],'Unresolved: '+' | '.join(s['blockers']),409)
        require(not one(db,"select 1 from financial_reports where fund=? and signature=? and status!='returned'",f,s['signature']),
                'Duplicate version / 相同报表已有待审或核准版本',409)
        rev=one(db,'select coalesce(max(revision),0)+1 n from financial_reports where fund=? and month=?',f,s['month'])['n']
        i=uid()
        db.execute('''insert into financial_reports(id,fund,month,revision,creator,created,status,version,signature,payload)
            values(?,?,?,?,?,?,'pending',1,?,?)''',(i,f,s['month'],rev,actor,now(),s['signature'],zlib.compress(encode(s).encode(),3)))
        audit(db,actor,'提交财务报告',s['month']+' R'+str(rev),f,s['signature'])
        return dict(id=i,signature=s['signature'],revision=rev,version=1,status='pending')
    require(path in ('financial_review','financial_file','financial_view'),'Unknown reporting request / 报表请求无效',404)
    require(role!='read','Restricted / 仅经办及复核可访问已制文件',403)
    a=one(db,'select * from financial_reports where id=? and fund=?',p['id'],f)
    require(a,'Report not found / 本基金无此报表',404)
    s=json.loads(zlib.decompress(a['payload']))
    require(s['signature']==a['signature'] and digest(encode({k:v for k,v in s.items() if k!='signature'}).encode())==a['signature'],
            'Invalid report fingerprint / 报表取数指纹不匹配',409)
    rev=a['revision']
    if path=='financial_view':return dict(s,version=a['version'],revision=rev,status=a['status'],id=a['id'],author=a['creator'])
    if path=='financial_file':
        require(a['status']=='approved','Approval required / 文件尚未获批',409)
        fmt=p['format']
        require(fmt in ('pdf','xlsx'),'Invalid output / 格式不支持')
        require(digest(a[fmt])==a[fmt+'hash'],'Damaged report / 文件校验失败',409)
        audit(db,actor,'下载核准财报',s['month']+' R'+str(rev),f,a[fmt+'hash'])
        return a[fmt],'FundHarbor-'+s['month']+'-R'+str(rev)+'.'+fmt
    require(role=='review' and actor!=a['creator'],'Independent review required / 须由另一人复核',403)
    require(type(p.get('version')) is int and a['version']==p['version'] and a['status']=='pending','Stale review / 此版本已处理',409)
    require(type(p.get('accept')) is bool,'Decision required / 请明确复核结果')
    stamp=now()
    pdf=xlsx=None
    if p['accept']:
        current=financials(db,f,s)
        require(not current['blockers'] and current['signature']==a['signature'],'Source data changed / 底稿已变，请退回重制',409)
        from statement_files import render
        meta=dict(revision=rev,author=one(db,'select name from users where id=?',a['creator'])['name'],reviewer=user['user'],at=stamp)
        xlsx=render(s,'xlsx',meta)
        pdf=render(s,'pdf',meta)
        status,note='approved',''
    else:status,note='returned',clean(p.get('note'),'Reason / 退回原因',250)
    db.execute('''update financial_reports set status=?,note=?,version=version+1,reviewer=?,decided=?,xlsx=?,pdf=?,xlsxhash=?,pdfhash=?
        where id=?''',(status,note,actor,stamp,xlsx,pdf,digest(xlsx) if xlsx else None,digest(pdf) if pdf else None,a['id']))
    audit(db,actor,'核准财务报告' if p['accept'] else '退回财务报告',s['month']+' R'+str(rev),f,note or a['signature'])
    return dict(id=a['id'],status=status,version=a['version']+1,revision=rev)
