"""Optional, evidence-bound TB classifications for comparing an independent SOI.
Every account requires an explicit choice. Journal roles are only indicators.
"""
from collections import defaultdict
from io import BytesIO
from core import require,digest,encode

NAME='SOI accounts'
GUIDE=(['Column','中文','English'],
            ['A–F, I','固定列，不可变更。','Fixed. Keep unchanged.'],
            ['G / H','逐主体逐科目选分类、填依据。','Classify all rows, cite evidence.'],
            ['COST','投资历史成本','Investment at historical cost'],
            ['FV_ADJ','公允价值账面调整','Fair value adjustment balance'],
            ['REALIZED','已实现损益，贷方为正','Realized P/L. Credits positive.'],
            ['IGNORE','其余科目，也需要填写依据。','Other accounts. Explain in H.'],
            ['I','投资凭证的实际分录用途，仅作线索。','JE roles only. No auto mapping.'],
            ['SOI','已实现损益要求起止日一致。','P/L requires equal periods.'],
            ['USD','余额和期间发生均以美分核对。','Amounts in USD cents.'],
            ['Limits','混合科目需拆分，未核不予通过。','Combined accounts need review.'],
            ['Inputs','与其余参考底稿一起选入重算。','Select with all other references.'])
HEAD=['Basis SHA-256','Entity','Code','Account','From','Through','Classification','Reference','Observed JE roles']
LABELS=('COST','FV_ADJ','REALIZED','IGNORE')
BRIDGE={
 'entity':'Entity','scope':'Mapping coverage','lines':'TB rows','mapped':'Classified',
 'positions':'SOI entries','observedCount':'JE cost accounts','observedDelta':'Current cost link less SOI ¢','linkedDelta':'All cost links less SOI ¢',
 'movementDelta':'JE-linked TB move less investment cost postings ¢',
 'costTB':'TB cost ¢','costSOI':'SOI cost ¢','costDelta':'Cost delta ¢','costStatus':'Cost check',
 'fairTB':'TB cost + FV adjustment ¢','fairSOI':'SOI fair value ¢','fairDelta':'Fair delta ¢','fairStatus':'Fair check',
 'realizedTB':'Net trading income ¢','realizedSOI':'Realized SOI ¢','realizedDelta':'Realized delta ¢','realizedStatus':'Realized check'
}

def binding(fund,snapshot,start,end,since):
    return digest(encode(['TB-SOI-v1',fund,snapshot,start,end,since]).encode())

def capture(blob,result):
    from openpyxl import load_workbook
    require('accounts' not in result,'One mapping file / 本次只可提交一份科目映射')
    wb=load_workbook(BytesIO(blob),data_only=False,read_only=True,keep_links=False)
    try:
        sheet=wb[NAME]
        require(len(wb.sheetnames)==2 and 'Instructions' in wb.sheetnames and
                (sheet.max_column or 0)==len(HEAD) and 1<(sheet.max_row or 0)<=50001,
                'Invalid mapping sheet / 请使用完整的科目映射模板')
        guide=wb['Instructions']
        require((guide.max_column,guide.max_row)==(3,len(GUIDE)) and
                [list(row) for row in guide.values]==list(GUIDE),
                'Instructions changed / 指引工作表与原模板不符，请勿输入公式或改动内容')
        reader=iter(sheet.iter_rows(max_col=len(HEAD)))
        require([x.value for x in next(reader)]==HEAD,'Mapping headers / 科目映射表头不符')
        records={}
        for row in reader:
            require(all(c.data_type not in ('f','e') and (c.value is None or
                        type(c.value)==str and len(c.value)<=1500) for c in row),
                    'Text only / 映射表仅接受原列及文字，不接受公式或错误值')
            values=[c.value or '' for c in row]
            key=tuple(values[1:3])
            require(key not in records and all(key),'Duplicate or empty mapping / 映射科目重复或为空')
            choice,note=[s.strip() for s in values[6:8]]
            require((not choice and not note) or choice in LABELS and 0<len(note)<=500,
                    'Select a class and cite the source / 请同时选择有效分类并填写依据')
            records[key]=values[:6]+[choice,note,values[8]]
        result['accounts']=records
    finally:wb.close()

def template(rows):
    import ledger
    from openpyxl import Workbook
    from openpyxl.worksheet.datavalidation import DataValidation
    require(rows,'No TB accounts / 没有可供映射的试算表科目',409)
    wb=Workbook()
    s=wb.active;s.title=NAME
    ledger.append(s,HEAD)
    for row in rows:ledger.append(s,row[:6]+['','',row[8]])
    s.auto_filter.ref=s.dimensions
    choices=DataValidation(type='list',formula1='"'+','.join(LABELS)+'"',allow_blank=True)
    choices.showErrorMessage=True
    s.add_data_validation(choices)
    choices.add(f'G2:G{len(rows)+1}')
    guide=wb.create_sheet('Instructions')
    for row in GUIDE:
        ledger.append(guide,row)
    return ledger.excel(wb)

def complete(rows,field):
    vals=[r.get(field) for r in rows]
    return sum(vals) if vals and None not in vals else None

def diff(a,b):
    return a-b if a is not None and b is not None else None

def analyze(data,tb,positions,ref,control,start,end,since,check):
    stores=data['stores']
    entities={x['id']:x['name'] for x in stores['books']}
    roles=defaultdict(set)
    period=defaultdict(int)
    active=set()
    for obj in stores.get('meta',[]):
        if obj.get('key')!='inv.journal' or obj.get('book_id') not in entities:continue
        name=entities[obj['book_id']]
        v=obj['value']
        if v['date']>end:continue
        for l in v.get('lines',[]):
            key=(name,str(l['code']))
            role=l.get('role') or 'other'
            roles[key].add(role)
            if role=='cost' and v['date']>=start:
                active.add(key)
                period[key]+=l['usd_cents']*(1 if l['dr_cr']=='D' else -1)
    holdings=defaultdict(list)
    for p in positions:holdings[p['entity']].append(p)
    accounts=defaultdict(dict)
    for r in tb:
        name,code=r[0],str(r[1])
        require(code not in accounts[name],'Duplicate TB key / 试算表科目编号重复',409)
        accounts[name][code]=r
    provided=ref.get('accounts')
    if provided is not None:
        keys={(name,code) for name in accounts for code in accounts[name]}
        require(set(provided)==keys,'Mapping scope changed / 科目行缺少、多出或主体有变',409)
    matrix=[];summary=[]
    universe=set(holdings)|set(accounts)|{k[0] for k in roles}
    for entity in sorted(universe):
        src=accounts[entity]
        people=holdings[entity]
        groups=defaultdict(list)
        known={code for (name,code),seen in roles.items() if name==entity and 'cost' in seen}
        realized={code for (name,code),seen in roles.items() if name==entity and 'realized' in seen}
        conflict=False
        for code,row in sorted(src.items()):
            k=(entity,code)
            observed=' | '.join(sorted(roles.get(k,())))
            title=[control,entity,code,str(row[2] or ''),start,end]
            item=title+['','',observed] if provided is None else provided[k]
            require(item[:6]==title and item[8]==observed,
                    'Stale mapping / 科目映射与基金、账套、期间或原列不符，请重新下载',409)
            matrix.append(item)
            if item[6]:
                groups[item[6]].append(row)
                if code in known and item[6]!='COST' or code in realized and item[6]!='REALIZED':conflict=True
        count=sum(len(v) for v in groups.values())
        if not people and not known and not realized and not any(groups.get(k) for k in LABELS[:3]):continue
        if not src:scope='noTB'
        elif provided is None:scope='unmapped'
        elif conflict or not (known|realized)<=set(src):scope='conflict'
        elif count!=len(src) or not groups['COST']:scope='incomplete'
        else:scope='mapped'
        ready=scope=='mapped'
        check('soiMap',entity,'classification','match' if ready else 'difference' if scope=='conflict' else 'gap','',scope)
        ar=dict(entity=entity,scope=scope,lines=len(src),mapped=count,positions=len(people),observedCount=len(known))
        raw=complete(people,'cost_usd')
        related=[src[c] for c in known if c in src]
        trial=sum(x[6] for x in related) if known and len(related)==len(known) else None
        ar['linkedDelta']=diff(trial,raw)
        ar['observedDelta']=ar['linkedDelta'] if known and all((entity,c) in active for c in known) else None
        movement=[k for k in active if k[0]==entity]
        ar['movementDelta']=sum(src[k[1]][4]-src[k[1]][5]-period[k] for k in movement) if movement and all(k[1] in src for k in movement) else None
        if movement:
            for k in sorted(movement):
                r=src.get(k[1])
                delta=diff(r[4]-r[5] if r else None,period[k])
                check('soiMovement',entity,k[1],'gap' if delta is None else 'match' if delta==0 else 'difference',
                      '',f'TB - cost journal (USD cents) {delta}')
        def compare(field,left,right):
            delta=diff(left,right)
            status='match' if delta==0 else 'gap' if delta is None else 'difference'
            ar[field+'TB']=left;ar[field+'SOI']=right;ar[field+'Delta']=delta;ar[field+'Status']=status
            check('soi'+field.capitalize(),entity,'USD',status,'','' if delta is None else f'TB - SOI (USD cents) {delta}')
        cost=sum(x[6] for x in groups['COST']) if ready else None
        fair=cost+sum(x[6] for x in groups['FV_ADJ']) if ready and groups['FV_ADJ'] else None
        profit=sum(x[5]-x[4] for x in groups['REALIZED']) if ready and groups['REALIZED'] and since==start else None
        compare('cost',cost,raw)
        compare('fair',fair,complete(people,'fair_value_usd'))
        compare('realized',profit,complete(people,'realized_usd'))
        summary.append(ar)
    return matrix,summary
