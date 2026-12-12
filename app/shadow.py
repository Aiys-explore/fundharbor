"""Parallel JE evidence on supplied bytes. Results cannot be posted, restored or treated as approval."""
import base64,json
from collections import defaultdict,Counter
from decimal import Decimal,ROUND_HALF_UP
from core import Error,require,digest,encode,audit
from history_copy import replay,decode
from shadow_excel import cents,read,age_class
from datetime import date,timedelta
from native_books import trial
import fx_trace,soi_tie,bank_trace

def detail(row):
    s=row.get('source') or {}
    return ' / '.join(str(s.get(k,'')) for k in ('file','sheet','row'))

def calculate(snapshot,start,end,refs=(),*,soi_start=None,reference=None,prior=None,fund=''):
    data=snapshot['data']
    own=replay(data,start,end,soi_start=soi_start)
    ref=read(refs,start,end) if reference is None else reference
    checks=[];books=[];journal=[];tb=[];soi=[];banks=[];trace=[]
    def check(kind,book,key,status,location='',note=''):
        checks.append(dict(kind=kind,book=book,key=str(key),status=status,location=location,note=note))
    def match(kind,book,key,both,ok,location='',note=''):
        check(kind,book,key,('match' if ok else 'difference') if both else 'gap',location,note)
    index={b['id']:b['name'] for b in own['books']}
    require(len(index)==len(set(index.values())),'Ambiguous entity names / 存在重名主体，无法对照',409)
    for issue in own['issues']:check('engine','',issue,'gap')
    fxlinks=fx_trace.Evidence(data['stores'],own['books'])
    banklinks=bank_trace.Evidence(data['stores'],start,end,own['books'])
    rx=defaultdict(list)
    reference_keys=set()
    for x in ref.get('je',[]):
        book=x['entity']
        line=(book,str(x['journal_no']),x['date'],str(x['account']),x['currency'])
        reference_keys.add(book)
        debit=x['debit_usd'] is not None
        side='D' if debit else 'C'
        field='debit' if debit else 'credit'
        loc=detail(x)
        if (x['credit_usd'] is not None)==debit or x[('credit' if debit else 'debit')+'_local'] is not None:
            check('je',book,line[1],'difference',loc,'Invalid sides')
            continue
        usd=cents(x[field+'_usd']);local=cents(x[field+'_local'])
        rx[line+(side,local,usd)].append((loc,x.get('fx_rate') is None and x['currency']!='USD'))
        if x.get('fx_rate') is not None:
            fx=Decimal(str(x['fx_rate']))
            known=local is not None and usd is not None and fx>0
            match('fx',book,line[1],known,known and int((Decimal(local)/fx).to_integral_value(rounding=ROUND_HALF_UP))==usd,loc)
        elif x['currency']!='USD':check('fx',book,line[1],'gap',loc,'Rate omitted in export')
    rt={}
    for x in ref.get('tb',[]):
        key=(x['entity'],str(x['account']))
        require(key not in rt,'Repeated account / 试算表科目重复',409)
        rt[key]=x
    for row in own['books']:
        name=row['name'];bid=row['id']
        d=c=0;lines=0
        for issue in row['issues']:check('engine',name,issue,'gap')
        for v in row['vouchers']:
            no=str(v['no']);ld=lc=0;ccys=set();net=0
            for j,l in enumerate(v['lines']):
                code=str(l['code'])
                key=(name,no,v['date'],code,l['currency'],l['side'],l['native'],l['usd'])
                hist=rx.get(key,[])
                location,missing_fx=hist.pop() if hist else ('',False)
                if missing_fx:fxlinks.add(key,bid,v['id'],j,location)
                check('je',name,no,'match' if location else 'difference' if name in reference_keys else 'gap',
                      location,'' if location else 'Not paired to an independent export')
                if l['side']=='D':ld+=l['usd']
                else:lc+=l['usd']
                ccys.add(l['currency'])
                if net is not None:net=None if l['native'] is None else net+(1 if l['side']=='D' else -1)*l['native']
                lines+=1
                journal.append([*key,location,v['id']])
            balanced=ld==lc and (len(ccys)>1 or net==0)
            match('voucher',name,no,net is not None,balanced)
            d+=ld;c+=lc
        native=None
        if row['tb'] is not None:
            try:
                report=trial(data,bid,start,end)
                native={r['code']:r for r in report['rows']}
            except (Error,ValueError,KeyError,ArithmeticError):
                check('engine',name,'native','gap')
        for a in row['tb'] or []:
            code=str(a['code'])
            vals=[a[k] for k in ('opening','debit','credit','closing')]
            other=rt.pop((name,code),None)
            expect=[cents(other[k+'_usd']) for k in ('opening','debit','credit','closing')] if other else [None]*4
            loc=detail(other) if other else ''
            match('tb',name,code,other is not None and None not in expect,expect==vals,loc)
            native_row=native.pop(code,None) if native is not None else None
            match('native',name,code,native_row is not None,native_row is not None and vals==[
                native_row[k] for k in ('opening','debit','credit','closing')])
            tb.append([name,code,a['name'],*vals,*expect,loc])
        for code in native or {}:check('native',name,code,'difference')
        for a in row.get('source',[]):
            reason=('Manual voucher / 手工凭证' if a.get('manual') else a.get('reason',''))[:300]
            status='match' if a['pass'] else 'difference' if a['executed'] else 'gap'
            number=banklinks.numbers.get((bid,a['uid']),str(a['no']))
            check('cashSource',name,number,status,note=reason)
            trace.append([name,number,status,a.get('count'),a.get('expected'),a.get('actual'),reason])
        for a in row['investment']:
            match('investmentSource',name,a['key'],a['status']!='missing',a['match'],note=a['kind'])
        for i,a in enumerate(row['bank'],1):
            status=a['status']
            first=len(banklinks.activity)
            banklinks.add(name,bid,i,a,a.get('movements',[]))
            group=banklinks.groups[-1]
            if group[-1]!='match':
                check('bankFlow',name,i,group[-1],note='Check signed receipts and payments')
            for movement in banklinks.activity[first:]:
                state=movement[9]
                if state!='linked':
                    check('bankLink',name,str(i)+' / '+str(movement[6]),'difference' if state=='ambiguous' else 'gap',
                          movement[8],state+' / Review bank source and posting status')
            banks.append([name,i,status,*[a.get(k) for k in ('currency','opening','receipts','payments','closing','diff','flows')]])
            check('bank',name,i,'match' if status=='pass' else 'difference' if status=='break' else 'gap',
                  note=f"{a['currency']} · {status} · Δ {a['diff'] if a['diff'] is not None else '—'}")
        if row.get('noLedger'):check('entity',name,'No opening or activity','excluded')
        books.append(dict(entity=name,lines=lines,vouchers=len(row['vouchers']),accounts=len(row['tb'] or []),
                          debit=d,credit=c,anchor=row.get('anchor',''),unlisted=row.get('unlisted',0)))
    for k,rows in rx.items():
        for loc,missing_fx in rows:
            check('je',k[0],k[1],'difference',loc,'Export only')
            if missing_fx:fxlinks.add(k,next((b for b,n in index.items() if n==k[0]),None),None,None,loc)
    for (name,code),a in rt.items():check('tb',name,code,'difference',detail(a),'Export only')
    soi_result=own.get('soi') or {}
    position_mode=any(r.get('layout') in ('positions','position_q3') for r in ref.get('soi',[]))
    if position_mode:
        positions=[dict(entity=b['name'],name=a['name'],currency=a['ccy'],quantity=a['qty'],cost_usd=a['costU'],
            fair_value_usd=0 if a['qty']==0 else a['valueU'],realized_usd=a['realizedU'],
            unrealized_usd=0 if a['qty']==0 else a['valueU']-a['costU'] if a['valueU'] is not None and a['costU'] is not None else None)
            for b in own['books'] for a in b.get('positions',[])]
    else:
        positions=[dict(entity=index[a['book']],sub_account=a.get('subAccount'),name=a['name'],currency=a['currency'],
             quantity=a.get('qty'),cost_usd=cents(a.get('costU')),fair_value_usd=cents(a.get('fvU')),
             unrealized_usd=cents(a.get('uraU')),realized_usd=cents(a.get('realizedU'))) for a in soi_result.get('items',[])]
    # A tie to a reported fair value does not establish the date of its price.
    price_rows=[]
    for item in ref.get('soi',[]):
        period=age_class(item,start,end)
        stamp=item.get('valuation_date')
        status='match' if period in ('cutoff','closed') else 'difference' if period in ('conflict','future') else 'gap'
        check('valuationDate',item.get('entity') or item.get('sub_account'),item['investment'],status,detail(item),
              period+' / '+(stamp or 'No date'))
        loc=item.get('valuation_date_source') or {}
        price_rows.append([item.get('sub_account') or item.get('entity'),item['investment'],item['currency'],
          cents(item.get('fair_value_usd')),stamp,(date.fromisoformat(end)-date.fromisoformat(stamp)).days if stamp else None,
          period,item.get('exit_date'),detail(item),detail({'source':loc}) if loc else ''])
    exp=defaultdict(list)
    for x in ref.get('soi',[]):
        exp[(x['investment'],x['currency'])].append(x)
    for x in positions:
        name=x['entity'];key=x['name']
        options=exp[(key,x['currency'])]
        candidates=[a for a in options if (a.get('entity')==name if a.get('entity') else a.get('sub_account')==x.get('sub_account'))]
        pair=candidates[0] if len(candidates)==1 else {}
        if pair:options.remove(pair)
        loc=detail(pair) if pair else ''
        check('soi',name,key,'match' if pair else 'difference' if ref.get('soi') else 'gap',loc)
        fields=[]
        for k in ('quantity','cost_usd','fair_value_usd','unrealized_usd','realized_usd'):
            actual=x.get(k)
            a=pair.get(k)
            expected=a if k=='quantity' else cents(a)
            if pair and (k!='quantity' or 'quantity' in pair):
                both=actual is not None and expected is not None
                match(k,name,key,both,both and Decimal(str(actual))==Decimal(str(expected)),loc)
            fields.extend((actual,expected))
        soi.append([name,key,x['currency'],*fields,loc])
    for options in exp.values():
        for x in options:check('soi',x.get('entity') or x.get('sub_account'),x['investment'],'difference',detail(x),'Export only')
    from broker_review import compare as broker_compare
    brokers=broker_compare(soi_result,ref,index,check)
    seal=soi_tie.binding(fund,snapshot['sha256'],start,end,own['soiStart'])
    mapping,bridge=soi_tie.analyze(data,tb,positions,ref,seal,start,end,own['soiStart'],check)
    roll=[];changes=[];change_lines=[];reasons=[]
    if prior:

        through=(date.fromisoformat(start)-timedelta(days=1)).isoformat()
        prior_start=prior['start']
        left=replay(prior['snapshot']['data'],prior_start,through)
        right=replay(data,prior_start,through)
        from history_roll import compare
        changes,change_lines,movements=compare(left,right,check)
        for doc in (left,right):
            for b in doc['books']:
                for issue in b['issues']:check('engine',b['name'],'prior '+issue,'gap')
        def lookup(doc):
            return {(b['name'],a['code']):a['closing'] for b in doc['books'] for a in b['tb'] or []}
        old=lookup(left);new=lookup(right)
        current={(x[0],x[1]):x[3] for x in tb}
        for k in sorted(set(old)|set(new)|set(current)|set(movements)):
            before,revised,now=old.get(k),new.get(k),current.get(k)
            match('originalOpening',*k,None not in (before,now),before==now)
            match('replayedOpening',*k,None not in (revised,now),revised==now)
            gap=now-before if None not in (now,before) else None
            explained=movements.get(k,0)
            remainder=gap-explained if gap is not None else None
            match('movementBridge',*k,remainder is not None,remainder==0,note=f'JE Δ {explained}, unexplained {remainder}')
            reasons.append([*k,before,now,gap,explained,remainder])
            roll.append([*k,before,revised,now,gap])
        if not roll:check('originalOpening','','Empty opening','gap')
    if not journal:check('je','','No entries','gap')
    if not tb:check('tb','','No trial balance','gap')
    stats=defaultdict(Counter)
    for i in checks:stats[i['kind']][i['status']]+=1
    summary=dict(format=snapshot['format'],start=start,end=end,soiStart=own['soiStart'],revision=data['_rev'],
                 hash=snapshot['sha256'],priorHash=prior['snapshot']['sha256'] if prior else '',books=books,
                 references=[r['sha256'] for r in ref.get('sources',[])],skipped=len(ref.get('skipped',[])),
                 stats={k:dict(v) for k,v in stats.items()},soiTotals=soi_result.get('totals',{}),
                 clear=bool(checks) and all(c['status'] in ('match','excluded') for c in checks))
    sheets=dict(journal=journal,tb=tb,checks=checks,soi=soi,roll=roll,changes=changes,
                changeLines=change_lines,reasons=reasons,banks=banks,trace=trace,brokers=brokers)
    if banklinks.groups:
        sheets.update(bankEvidence=banklinks.groups,bankActivity=banklinks.activity)
        summary['bankLinks']=dict(banklinks.counts)
        if banklinks.exceptions:sheets['bankExceptions']=banklinks.exceptions
        if banklinks.untied:summary['bankUnlinked']=dict(banklinks.untied)
        summary['bankFlowCheck']=dict(Counter(r[-1] for r in banklinks.groups))
    if price_rows:
        summary['priceAges']=dict(Counter(r[6] for r in price_rows))
        summary['valuationReady']=all(r[6] in ('cutoff','closed') for r in price_rows)
        sheets['priceRows']=price_rows
    sheets.update(rateRows=fxlinks.rows,costBridge=bridge,mapping=mapping)
    if fxlinks.rows:summary['rateEvidence']={k:dict(v) for k,v in fxlinks.statistics.items()}
    summary['signature']=digest(encode([summary,sheets]).encode())
    return dict(summary,**sheets)

def workbook(result):
    from ledger import append,excel
    from openpyxl import Workbook
    w=Workbook()
    w.remove(w.active)
    def sheet(title,fields,rows):
        s=w.create_sheet(title)
        append(s,fields)
        for r in rows:append(s,r)
        s.auto_filter.ref=s.dimensions
    sheet('Reconciliation',['Test','Match','Difference','Gap','Excluded'],[[k,*[c.get(x,0) for x in
         ('match','difference','gap','excluded')]] for k,c in result['stats'].items()])
    headers=['Test','Entity','Reference','Status','Source row','Notes']
    for title,all_rows in [('Exceptions',False),('Checks',True)]:
        sheet(title,headers,[list(x.values()) for x in result['checks'] if all_rows or x['status']!='match'])
    sheet('Journal',['Entity','Number','Date','Account','CCY','Side','Native cents','USD cents','Export location','Origin'],result['journal'])
    sheet('Trial balance',['Entity','Code','Name','Opening ¢','Dr ¢','Cr ¢','Closing ¢','Ref opening ¢','Ref Dr ¢','Ref Cr ¢',
         'Ref closing ¢','Export location'],result['tb'])
    sheet('Investments',['Entity','Investment','CCY','Units','Ref units','USD cost ¢','Ref cost ¢','USD FV ¢','Ref FV ¢',
        'USD URA ¢','Ref URA ¢','USD realized ¢','Ref realized ¢','Location'],result['soi'])
    sheet('Bank checkpoints',['Entity','Row','Status','CCY','Opening ¢','Receipts ¢','Payments ¢','Actual ¢','Delta ¢','Flows'],result['banks'])
    sheet('Cash replay',['Entity','Number','Status','Source count','Expected debit ¢','Actual debit ¢','Reason'],result['trace'])
    if result.get('costBridge'):
        sheet('SOI bridge',list(soi_tie.BRIDGE.values()),
              [[a[k] for k in soi_tie.BRIDGE] for a in result['costBridge']])
    if result.get('mapping'):
        sheet(soi_tie.NAME,soi_tie.HEAD,result['mapping'])
    if result.get('bankEvidence'):
        sheet('Bank evidence',bank_trace.GROUPS,result['bankEvidence'])
        sheet('Bank activity',bank_trace.ACTIVITY,result['bankActivity'])
        if result.get('bankExceptions'):
            sheet('Bank link review',bank_trace.EXCEPTIONS,result['bankExceptions'])
        sheet('Bank notes',['Field','Basis'],[
          ['Entity + Row','Same account group in Bank checkpoints, Bank evidence and Bank activity.'],
          ['Unit','Signed cents of the specified currency. Do not total different currencies.'],
          ['Flow check','Itemized receipts and payments versus the legacy report. Independent of balance status.'],
          ['Delta cents','Reported end less expected end only where both boundaries are available.'],
          ['Link','Exact book and flow ID in saved cash journal source IDs. Not approval or payment evidence.'],
          ['Workflow','Status as stored in the supplied copy. Exclusions and imports are not evidence of missing accounting.'],
          ['outside','Voucher belongs to another period.'],['ambiguous','Multiple sources, invalid identity or wrong account.'],
          ['unlinked','No voucher link. The bank computation still includes this flow. No adjustment is proposed.']])
    if result.get('priceRows'):
        sheet('Valuation dates',['Account or entity','Investment','CCY','Reported USD cents','Value date',
            'Age in days','Date check','Exit date','Summary row','Valuation row'],result['priceRows'])
        sheet('Valuation notes',['Check','Scope'],[
          ['Report date',result['end']],['Coverage','All supplied SOI rows. An amount tie alone does not verify a quote.'],
          ['cutoff','Value row dated on the reporting cutoff. Confirm the price independently.'],
          ['inPeriod','Value dated within journal period but before cutoff.'],['older','Value dated before journal period.'],
          ['undated','No supported dated value linked. Check basis manually.'],['future','Date later than reporting cutoff.'],
          ['missing','No reported value. A missing amount is not zero.'],['blocked','Position marked blocked in export.'],
          ['closed','Exit or closed status with zero holdings and zero USD balances.'],
          ['conflict','Reported exit with incomplete or nonzero balances or remaining units.']])
    if result.get('rateRows'):
        sheet('FX source check',fx_trace.FIELDS,result['rateRows'])
        sheet('FX check notes',['Category','Interpretation'],[
            ['replayed','The 0092 rule or investment event reproduces the economic posting. This does not verify a market quote.'],
            ['flowOnly','Only absolute native and USD amounts match one linked flow. No group or fee verification.'],
            ['Scope','Only non-USD export rows without a stated rate. Gaps in the export remain gaps.'],
            ['Saved','Exact source flow or investment journal. Daily table is separate.'],
            ['Daily','Same entity, journal date and currency. No prior-day or cross-book substitutions.'],
            ['Calculation','Native cents divided by rate, rounded to USD cents half up. Difference is test less JE.'],
            ['historical','Historical investment cost. Direct translation is a sensitivity only.'],
            ['derived','Realized gain or exchange line. Do not assume a spot conversion.'],
            ['override','The flow contains a USD override. Do not infer the accounting rate.'],
            ['conflict','Conflicting references or rates. Review the evidence.'],
            ['gap / unpaired','Insufficient evidence or unmatched export row.'],
            ['difference','A different result under this test alone does not establish a posting error.']])
    if result['brokers']:
        from broker_review import COLUMNS
        sheet('Broker holdings',COLUMNS,result['brokers'])
    if result['roll']:
        sheet('Opening bridge',['Entity','Code','Prior end ¢','Current opening ¢','Variance ¢','JE effect ¢','Unexplained ¢'],result['reasons'])
        sheet('Prior journals',['Entity','Key','Change','Prior number','Date','Lines','Debit ¢','Current number','Date','Lines','Debit ¢'],result['changes'])
        sheet('Changed lines',['Entity','Key','Change','Version','Number','Date','Code','Side','CCY','Native ¢','USD ¢','Net effect USD ¢'],result['changeLines'])
        sheet('Openings',['Entity','Code','Prior end ¢','Replayed end ¢','Current opening ¢','Current less prior ¢'],result['roll'])
    sheet('Evidence',['Item','Value'],[[k,result[k]] for k in ('start','end','soiStart','revision','format','hash','priorHash','signature')]+
          [['Reference '+str(i+1),v] for i,v in enumerate(result['references'])]+[['Basis','Parallel replay. No entries posted. Amounts in cents.'],
          ['SOI bridge','TB minus SOI. Observed JE roles indicate possible accounts, not confirmed scope.'],
          ['SOI accounts','Referenced classification only. Download the separate blank template to change mapping.']])
    return excel(w)

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review'),'No historical access / 历史副本仅限经办或复核',403)
    if path=='shadow_template':
        from broker_review import template
        return template(),'FundHarbor-Broker-Holdings.xlsx'
    require(path in ('shadow_preview','shadow_book','shadow_mapping'),'Unknown review / 不支持的核对操作',404)
    from flow import day
    recheck=p.get('_recheck')
    if callable(recheck):db.commit()
    at=day(p['start']);end=day(p['end']);soi=day(p.get('soiStart') or at)
    def raw(key):
        blob=p.get(key)
        require(type(blob)==str and 0<len(blob)<135000000,'Provide a closed JE copy / 请选择已关闭的独立账套副本')
        return base64.b64decode(blob,validate=True)
    refs=p.get('references',[])
    require(type(refs) is list and len(refs)<=50 and all(type(a)==dict and type(a.get('data')) is str and
            type(a.get('name')) is str for a in refs),'Select up to 50 reference workbooks / 最多可选 50 份对照工作簿')
    files=[(a['name'],base64.b64decode(a['data'],validate=True)) for a in refs]
    previous=None
    if p.get('prior'):
        previous=dict(snapshot=decode(raw('prior')),start=day(p['priorStart']))
    snapshot=decode(raw('copy'))
    if previous:require(snapshot['sha256']!=previous['snapshot']['sha256'],'Choose two different copies / 前期与本期副本相同')
    r=calculate(snapshot,at,end,files,soi_start=soi,prior=previous,fund=f)
    result={k:v for k,v in r.items() if k not in ('checks','journal','tb','soi','roll','banks','trace','changes','changeLines','reasons','brokers','rateRows','priceRows','mapping','bankEvidence','bankActivity','bankExceptions')}
    result['signature']=digest(encode([f,r['signature']]).encode())
    if path in ('shadow_book','shadow_mapping'):
        require(result['signature']==p.get('signature'),'Inputs changed / 输入、文件或重算结果已变化，请重新核对',409)
        r['signature']=result['signature']
        if path=='shadow_mapping':
            out=soi_tie.template(r['mapping'])
            if callable(recheck):recheck(role)
            audit(db,user['id'],'导出投资科目映射',end,f,digest(out))
            return out,'FundHarbor-SOI-Mapping-'+end+'.xlsx'
        out=workbook(r)
        if callable(recheck):recheck(role)
        audit(db,user['id'],'历史副本核对导出',end,f,result['signature'])
        return out,'FundHarbor-Parallel-'+end+'.xlsx'
    if callable(recheck):recheck(role)
    result['changes']=r['changes'][:100]
    if r['brokers']:
        result['brokerTotals']=dict(compared=sum(a[9] is not None for a in r['brokers']),
            missing=sum(a[9] is None for a in r['brokers']),delta=sum(a[9] or 0 for a in r['brokers']))
    result['differences']=[c for c in r['checks'] if c['status']=='difference'][:60]
    result['openings']=[x for x in r['roll'] if x[2]!=x[4] or x[3]!=x[4]][:100]
    return result
