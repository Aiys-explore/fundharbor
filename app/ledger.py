"""Fund-scoped RMB journal, immutable posting and cumulative period locks."""
import json,re
from io import BytesIO
from core import now,one,many,encode,digest,require,audit,clean
from flow import find,listing,day,money,create
from je0092 import period_bounds,period_locked,close_balanced

def cutoff(db,f):
    return one(db,'select max(cutoff) d from periods where fund=?',f)['d'] or ''

def guard(db,f,date):
    require(not period_locked(date,cutoff(db,f)),'日期在已锁期间内，请核对入账日',409)

def guard_receipt_reversal(db,f,v):
    if not v.get('interest'):return
    for a in listing(db,f):
        if a['kind']=='op' and a['status']=='approved' and a['payload']['type']=='deal_basis':
            require(not any(r['interest']==v['interest'] for r in a['payload']['allocations']),
                    'Contribution assigned / 实缴已归属投资批次，不能直接冲销',409)
        if a['kind']=='op' and a['posted'] and a['payload']['type']=='distribution':
            require(not any(r['interest']==v['interest'] for r in a['payload']['rows']),
                'Contribution used in allocation / 该户实缴已用于分配，不能直接冲销',409)

def postings(db,f,end):
    rows=many(db,'''select p.*,u.name as operator from postings p join users u on u.id=p.actor
        where p.fund=? and p.day<=? order by p.day,p.seq''',f,end)
    for r in rows:r.update(json.loads(r.pop('snapshot')))
    return rows

def balanced(lines):
    return close_balanced({'lines':[dict(l,usd_cents=0) for l in lines]}) and all(
        l['currency']=='CNY' and (l['amount_cents']>0 or l.get('native_cents',0)>0 or l.get('usd_cents',0)>0) for l in lines)

def view(db,f,m):
    require(isinstance(m,str) and re.fullmatch('20[0-9]{2}-(0[1-9]|1[012])',m),'请选择月份')
    start,end=period_bounds('month',m+'-01')
    last=cutoff(db,f)
    rows=postings(db,f,end)
    ids={r['item'] for r in rows}
    blocked=[a['number'] for a in listing(db,f) if (a['kind'] in ('journal','manual') and a['status']!='void' or
           a['kind']=='op' and a['payload']['lines'] and a['status'] in ('pending','approved')) and a['id'] not in ids and a['payload']['day']<=end]
    if one(db,'select 1 from je_versions where fund=?',f):
        from je_link import issues
        blocked.extend(issues(db,f,end))
    accounts={}
    for r in rows:
        for line in r['lines']:
            name=line['account']
            rec=accounts.setdefault(name,dict(name=name,opening=0,debit=0,credit=0))
            n=line['amount_cents']
            if r['day']<start:rec['opening']+=n if line['dr_cr']=='D' else -n
            else:rec['debit' if line['dr_cr']=='D' else 'credit']+=n
    for acc in accounts.values():
        acc['closing']=acc['opening']+acc['debit']-acc['credit']
    debit=sum(i['debit'] for i in accounts.values())
    credit=sum(i['credit'] for i in accounts.values())
    require(debit==credit and sum(i['closing'] for i in accounts.values())==0,'总账不平，请核对凭证',409)
    result=dict(start=start,end=end,month=m,fund=f,accounts=list(accounts.values()),debit=debit,
                credit=credit,entries=[r for r in rows if r['day']>=start],postedCount=len(rows))
    return dict(result,cutoff=last,blocked=blocked,signature=digest(encode(result).encode()))

def append(sheet,row):
    # Preserve account names and user text beginning with "=" as literal strings.
    # Avoid scanning the full cell map to rediscover the last row at each append.
    from openpyxl.cell import Cell
    def literal(value):
        if not isinstance(value,str):return value
        cell=Cell(sheet,value=value)
        cell.data_type='s'
        return cell
    sheet.append([literal(value) for value in row])

def excel(wb):
    from openpyxl.styles import Font,PatternFill,Alignment
    from openpyxl.utils import get_column_letter
    for sheet in wb:
        sheet.freeze_panes='B2'
        sheet.sheet_view.showGridLines=False
        for i,row in enumerate(sheet,1):
            sheet.row_dimensions[i].height=24
            for j,c in enumerate(row,1):
                c.fill=PatternFill('solid',fgColor='26332F' if i==1 else ('F3F4F0' if i%2==0 else 'FFFFFF'))
                c.font=Font(name='Microsoft YaHei',size=10,color='FFFFFF' if i==1 else '232821',bold=i==1)
                c.alignment=Alignment(vertical='center')
                if i==1:sheet.column_dimensions[get_column_letter(j)].width=25
    out=BytesIO()
    wb.save(out)
    return out.getvalue()

def book(db,f,s):
    from openpyxl import Workbook
    wb=Workbook()
    tb=wb.active
    tb.title='科目试算'
    append(tb,['科目','期初净额','本期借','本期贷','期末净额'])
    for a in s['accounts']:append(tb,[a['name'],*[a[k]/100 for k in ('opening','debit','credit','closing')]])
    append(tb,['合计',0,s['debit']/100,s['credit']/100,0])
    je=wb.create_sheet('凭证明细')
    append(je,['凭证号','日期','来源','摘要','科目','借方','贷方','经办','复核','过账','过账时间'])
    for a in s['entries']:
        for l in a['lines']:
            n=l['amount_cents']/100
            append(je,[f"JE-{a['seq']:06}",a['day'],a['source'],a['memo'],l['account'],n if l['dr_cr']=='D' else 0,
                       n if l['dr_cr']=='C' else 0,a['maker'],a['reviewer'],a['operator'],a['dt']])
    for sheet in (tb,je):
        for row in list(sheet.rows)[1:]:
            for c in row:
                if c.data_type=='n':c.number_format='#,##0.00;[Red](#,##0.00);0.00'
    meta=wb.create_sheet('口径')
    for pair in [('项目','本期数据'),('基金',one(db,'select name from funds where id=?',f)['name']),
                 ('期间',s['month']),('单位','人民币元 · 借正贷负'),('锁账至',s['cutoff'] or '未锁账'),
                 ('取数摘要',s['signature']),('范围','FundHarbor本地已过账记录，不含未迁入的历史发生额及期初。')]:append(meta,list(pair))
    meta.column_dimensions['B'].width=80
    return excel(wb)

def handle(db,user,role,f,path,p,*,je_index=None,prior_rows=None):
    actor=user['id']
    require(role in ('review','prepare','read'),'无总账访问权限',403)
    if path in ('manual','reverse'):
        require(role=='prepare','仅经办岗可录入',403)
        date=day(p['day'])
        from carry import protect
        protect(listing(db,f),date)
        guard(db,f,date)
        n=clean(p.get('number'),'凭证来源号',40)
        memo=clean(p['memo'],'摘要或冲销原因',180)
        original=None
        extra={}
        if path=='reverse':
            old=find(db,f,p['original'])
            require(old['kind']!='op','Operations entries need a linked adjustment / 运营凭证需关联业务更正',409)
            original=old['id']
            v=old['payload']
            guard_receipt_reversal(db,f,v)
            from je_inventory import can_reverse
            can_reverse(v,listing(db,f),date)
            require(one(db,'select 1 from postings where item=?',original) and not v.get('original'),'只能冲销已过账原始凭证',409)
            require(date>=v['day'],'冲销不得早于原凭证')
            require(not any(a['status']!='void' and a['payload'].get('original')==original for a in listing(db,f)),'已发起过冲销',409)
            lines=[dict(l,dr_cr='C' if l['dr_cr']=='D' else 'D') for l in v['lines']]
            extra={k:v[k] for k in ('capital','interest','call','code','name') if k in v}
            extra['sourceNumber']=old['number']
            if v.get('je') or v.get('basis'):
                from basis import reverse_allowed
                reverse_allowed(old,listing(db,f),date)
            from security_marks import guard_reversal
            guard_reversal(old,listing(db,f),date)
            if v.get('security'):extra['reverse_security']=v['security']
            if v.get('je'):extra['reverse_je']=v['je']
            if v.get('basis'):extra['reverse_basis']=v['basis']
        else:
            require(isinstance(p['lines'],list) and 2<=len(p['lines'])<=40,'每笔需 2–40 行分录')
            lines=[dict(dr_cr=l['side'],account=clean(l['account'],'科目'),currency='CNY',
                        amount_cents=money(l['amount'],True)) for l in p['lines']]
        from accounts import ALLOCATED,REVALUED
        require(original or not any(l['account'] in REVALUED for l in lines),
                'Use security valuation / 证券估值专用科目须经估值或处置流程',409)
        require(not any(l['account'] in ALLOCATED for l in lines),
                'Use linked settlements / 投资人分配、应付业绩报酬和补偿利息须按分户业务核销',409)

        from accounts import PROVISION,CARRY_EXPENSE
        require(not any(l['account'] in (PROVISION,CARRY_EXPENSE) for l in lines),'Use Carry workflow / 请从 Carry 事项计提和冲回',409)
        require(balanced(lines) and (original or len({l['account'] for l in lines})>1),'请检查借贷平衡、科目和金额')
        total=sum(l['amount_cents'] for l in lines if l['dr_cr']=='D')
        return create(db,f,actor,'manual',n,dict(day=date,memo=memo,amount=total,lines=lines,original=original,**extra))
    if path=='post':
        require(role=='review','只有复核岗可以过账',403)
        a=find(db,f,p['id'])
        require(a['kind'] in ('journal','manual','op') and a['status']=='approved' and type(p.get('version')) is int and a['version']==p['version'],'须先复核当前凭证版本',409)
        require(actor!=a['creator'],'原经办不能过账',403)
        require(not one(db,'select 1 from postings where item=?',a['id']),'该笔已经过账',409)
        v=a['payload']
        guard(db,f,v['day'])
        from carry import protect
        history=listing(db,f) if prior_rows is None else prior_rows
        protect(history,v['day'])
        if a['kind']=='op':
            from operations import check_current
            require(v['lines'],'No journal / 此事项无凭证')
            check_current(db,f,a)
        if a['kind']=='journal' or v.get('original') and v.get('interest'):
            from operations import guard_receipt
            guard_receipt(db,f,v['day'])
            if v.get('original'):guard_receipt_reversal(db,f,v)
            else:
                from flow import check_contribution
                check_contribution(history,v,a['id'])
        if a['kind']=='manual':
            from accounts import CONTROLLED,REVALUED,guard_cash
            authorized=any(v.get(k) for k in ('security','reverse_security','je','reverse_je'))
            require(not any(l['account'] in CONTROLLED and not (
                    authorized and l['account'] in REVALUED and l.get('fair_leg')) for l in v['lines']),
                    'Protected payable / 受控应付或计提须使用对应业务核销',409)
            guard_cash(history,v)
        if v.get('security'):
            from security_marks import validate
            validate(db,f,a)
        if v.get('original'):
            from security_marks import guard_reversal
            guard_reversal(find(db,f,v['original']),history,v['day'])
        if v.get('basis'):
            from basis import validate
            validate(db,f,a)
        if v.get('reverse_basis') or v.get('reverse_je'):
            from basis import reverse_allowed
            reverse_allowed(find(db,f,v['original']),history,v['day'])
        if v.get('reverse_je'):
            from je_inventory import can_reverse
            can_reverse(dict(je=v['reverse_je']),history,v['day'])
        if v.get('je'):
            from je_workspace import current,load,vouchers
            from je_inventory import before_post
            if je_index is None:je_index=vouchers(load(db,f)[0])
            current(db,f,v,je_index)
            from basis import check_day
            check_day(history,v['je']['book'],v['day'])
            before_post(v,history,je_index)
            from security_marks import validate_trade
            validate_trade(v,je_index,history)
        require(balanced(v['lines']),'凭证不平或币种不符')
        seq=one(db,'select coalesce(max(seq),0)+1 n from postings where fund=?',f)['n']
        name=lambda uid:one(db,'select name from users where id=?',uid)['name']
        saved=dict(source=a['number'],version=a['version'],lines=v['lines'],maker=name(a['creator']),
             reviewer=name(a['reviewer']),memo=v.get('memo') or v['call']+' · '+v['name'],kind=a['kind'],
             capital=v.get('capital'),interest=v.get('interest'),amount=v['amount'],original=v.get('original'))
        if v.get('je') or v.get('reverse_je'):saved['je']=v.get('je') or v['reverse_je']
        if v.get('basis') or v.get('reverse_basis'):
            ref=v.get('basis') or v['reverse_basis']
            saved['basis']={k:ref[k] for k in ('book','entity','number','source','kind','signature','revision')}
        if v.get('security') or v.get('reverse_security'):
            ref=v.get('security') or v['reverse_security']
            saved['security']={k:ref[k] for k in ('book','entity','number','source','signature','revision')}
        db.execute('insert into postings values(?,?,?,?,?,?,?)',(a['id'],f,seq,v['day'],actor,now(),encode(saved)))
        audit(db,actor,'总账过账',a['number'],f,f'JE-{seq:06}')
        return {'seq':seq}
    s=view(db,f,p['month'])
    if path=='ledger':
        if role=='review' and p.get('precheck') is True and s['end']>s['cutoff'] and s['postedCount'] and not s['blocked']:
            from close_control import check
            s.update(check(db,f,s))
        if role=='read':
            for entry in s['entries']:
                entry.pop('je',None)
                entry.pop('basis',None)
                entry.pop('security',None)
        return s
    if path=='book':
        require(role!='read','只读角色不可导出',403)
        audit(db,actor,'导出试算表',s['month'],f,s['signature'])
        return book(db,f,s),'Ledger-'+s['month']+'.xlsx'
    require(role=='review','只有复核岗可以锁账',403)
    require(s['end']>s['cutoff'] and s['signature']==p.get('signature'),'账务已变化或已锁期，刷新后重试',409)
    require(s['postedCount'] and not s['blocked'],'存在未处理凭证或尚无过账记录',409)
    # Valuations and new terms can change NAV without adding an entry to the journal.
    from close_control import check
    review=check(db,f,s)
    require(p.get('precheck')==review['precheck'],'Review changed / 关账检查发生变化，请刷新核对',409)
    warnings=review['warnings']
    hard=review['hardStops']
    require(not hard,' | '.join(hard),409)
    if warnings:
        require(p.get('acceptWarnings') is True,'Confirm reporting gaps / 请确认未解决的财报差异',409)
        audit(db,actor,'锁账前差异确认',s['end'],f,' | '.join(warnings))
    db.execute('insert into periods values(?,?,?,?,?,?)',(f,s['end'],actor,now(),s['signature'],encode(s)))
    audit(db,actor,'锁定账期',s['end'],f,s['signature'])
    return s

