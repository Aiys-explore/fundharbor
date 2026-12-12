"""Read just reference columns of native JE/TB/SOI workbooks. Never run a formula or a macro."""
import re
from decimal import Decimal,ROUND_HALF_UP,InvalidOperation
from datetime import date,datetime
from hashlib import sha256
from io import BytesIO
from zipfile import ZipFile
from openpyxl import load_workbook
from openpyxl.utils.datetime import from_excel
from core import require,Error

def text(value):return '' if value is None else str(value).strip()
def norm(v):return re.sub(r'[\W_]+','',text(v)).lower()
def num(v):
    if v is None or v=='':return None
    d=Decimal(str(v))
    require(d.is_finite() and abs(d)<10**15,'Invalid amount / 核对表金额错误')
    return str(d)

def cents(value):
    if value is None:return None
    d=Decimal(str(value))*100
    if not d.is_finite() or abs(d)>9007199254740991:raise ValueError('Invalid currency value')
    return int(d.to_integral_value(rounding=ROUND_HALF_UP))

def iso(v,epoch):
    if type(v) in (float,int):v=from_excel(v,epoch)
    if isinstance(v,datetime):return v.date().isoformat()
    if isinstance(v,date):return v.isoformat()
    return date.fromisoformat(text(v).replace('/','-')[:10]).isoformat()

def optional_date(v,epoch):
    if v in (None,''):return None
    try:return iso(v,epoch)
    except (TypeError,ValueError,OverflowError):return None

def linked_date(detail,formulas,row,col,name,account,ccy,total):
    """Use only the closing value's own cached NAV row on the same investment tab."""
    if total is None or not re.fullmatch('[A-Z]{1,2}',col):return None,None
    if text(detail['A1'].value)!=name or text(detail['B2'].value)!=account or norm(detail['A2'].value)!='in'+norm(ccy):
        return None,None
    raw=text(formulas[col+str(row)].value)
    target=re.fullmatch(r'=ROUND\(\$?'+col+r'\$?(\d{1,6}),2\)',raw,re.I)
    if not target or not 4<=int(target[1])<row:return None,None
    idx=int(target[1])
    if norm(detail['A'+str(idx)].value)!='navasat':return None,None
    value=detail[col+str(idx)].value
    if value is None or cents(value)!=cents(total):return None,None
    dt=optional_date(detail['B'+str(idx)].value,detail.parent.epoch)
    return (dt,idx) if dt else (None,None)

def age_class(x,start,end):
    """The source statement date and the market evidence date answer different questions."""
    stamp=x.get('valuation_date')
    exit_day=x.get('exit_date')
    if (stamp and stamp>end) or (exit_day and exit_day>end):return 'future'
    if x.get('status')=='Blocked':return 'blocked'
    if x.get('status')=='Closed' or exit_day:
        if cents(x.get('fair_value_usd'))!=0 or cents(x.get('cost_usd'))!=0 or Decimal(str(x.get('quantity') or 0))!=0:
            return 'conflict'
        return 'closed'
    if x.get('fair_value_usd') is None:return 'missing'
    if not stamp:return 'undated'
    return 'cutoff' if stamp==end else 'inPeriod' if stamp>=start else 'older'

def read(files,start,end):
    result=dict(je=[],tb=[],soi=[],sources=[],books=[],skipped=[])
    seen=set()
    journals=[]
    consumed=0
    for n,(name,raw) in enumerate(files):
        require(isinstance(name,str) and name.lower().endswith('.xlsx') and len(name)<260 and not re.search(r'[\\/:]',name),
                'XLSX only / 请选择本地 xlsx 表')
        sha=sha256(raw).hexdigest()
        require(sha not in seen,'Repeated file / 核对文件重复')
        seen.add(sha)
        fid='R'+str(n+1)
        result['sources'].append(dict(id=fid,sha256=sha))
        try:
            with ZipFile(BytesIO(raw)) as arc:
                require(len(arc.infolist())<5000 and not any(i.flag_bits&1 or i.filename.lower().endswith('.bin')
                        or i.file_size>64000000 for i in arc.infolist()),'Unsupported workbook / 工作簿过大、加密或含二进制对象')
                consumed+=sum(i.file_size for i in arc.infolist())
                require(consumed<360000000,'Workbooks too large / 请分批核对')
            book=load_workbook(BytesIO(raw),read_only=True,data_only=True,keep_links=False)
            try:
                def parse_sheet(sh):
                    require((sh.max_row or 0)<=250000,'Sheet too large / 参考表行数过多')
                    rows=iter(sh.iter_rows(values_only=True,max_col=30))
                    top=[next(rows,(None,)*30) for _ in range(4)]
                    def body(first):
                        from itertools import chain
                        for i,r in enumerate(chain(top[first-1:],rows),first):
                            require(i<=250000,'Sheet too large / 参考表行数过多')
                            if any(v is not None for v in r):yield i,r
                    def pos(i):return dict(file=fid,sheet=sh.title,row=i)
                    from broker_review import capture
                    if capture(top[0],body,pos,result,book,end):return 'broker'
                    if norm(top[1][0])=='科目' and [norm(v) for v in top[1][2:6]]==['期初usd','借usd','贷usd','期末usd']:
                        entity=text(top[0][1])
                        ens=(iso(top[0][3],book.epoch),iso(top[0][5],book.epoch))
                        matches=(start,end)==ens
                        require(entity,'Missing entity / 试算表缺核算主体')
                        scope=dict(entity=entity,start=ens[0],end=ens[1],file=name,sheet=sh.title)
                        if not matches:
                            result['skipped'].append(scope)
                            return 'tb'
                        require(not any(x['entity']==entity for x in result['books']),'Duplicate TB / 同一期间含重复主体试算表')
                        result['books'].append(scope)
                        for i,r in body(3):
                            if norm(r[0]) in ('合计','总计','total'):continue
                            require(text(r[0]) and all(v is not None for v in r[2:6]),'Incomplete TB / 试算表科目或金额缺失')
                            result['tb'].append(dict(entity=entity,account=text(r[0]),source=pos(i),
                                **{k:num(v) for k,v in zip(['opening_usd','debit_usd','credit_usd','closing_usd'],r[2:6])}))
                        return 'tb'
                    header=next((i for i in (0,1) if norm(top[i][0])=='journalno'),None)
                    if header is not None and [norm(v) for v in top[header][7:11]]==[
                        'debitsum','creditsum','converteddebitsum','convertedcreditsum']:
                        require([norm(top[header][i]) for i in [2,3,5]]==['valuedate','code','currency'],
                                'Unsupported journal layout / 凭证列不正确')
                        group=[]
                        for i,r in body(header+2):
                            if not any(text(r[x]) for x in [0,2,3]):continue
                            if norm(r[0]) in ('合计','总计','total') and not text(r[3]):continue
                            require(all(text(r[x]) for x in (0,2,3,5)),'Missing JE identifiers / 凭证缺编号、日期、科目或币种')
                            fields={k:num(v) for k,v in zip(['debit_local','credit_local','debit_usd','credit_usd'],r[7:11])}
                            group.append(dict(source=pos(i),journal_no=text(r[0]),date=iso(r[2],book.epoch),
                                    account=text(r[3]),currency=text(r[5]),fx_rate=num(r[6]),**fields))
                        journals.append((name,sh.title,group))
                        return 'je'
                    if norm(top[3][26])=='positionindex' and norm(top[3][0])=='entity':
                        for i,r in body(5):
                            if not text(r[0]):continue
                            result['soi'].append(dict(layout='positions',source=pos(i),entity=text(r[0]),investment=text(r[3]),
                                currency=text(r[5]),quantity=num(r[6]),cost_usd=num(r[8]),fair_value_usd=num(r[12]),
                                valuation_date=optional_date(r[19],book.epoch),status=text(r[20]),
                                valuation_date_source=pos(i) if r[19] is not None else None,
                                unrealized_usd=num(r[13]),realized_usd=num(r[14])))
                        return 'soi'
                    if norm(top[0][0])=='summaryofinvestments' and norm(top[3][1])=='investment' and norm(top[3][9])=='investmentcostusd':
                        dates=re.findall(r'\d{4}-\d{2}-\d{2}',text(top[2][0]))
                        require(dates and dates[-1]==end,'SOI date mismatch / 投资表截止日与核对截止日不一致')
                        # Resolve only a direct, internal formula reference to the cached close row.
                        other=load_workbook(BytesIO(raw),read_only=True,data_only=False,keep_links=False)
                        try:
                            refs={j:a[12] for j,a in enumerate(other[sh.title].iter_rows(values_only=True,max_col=13),1) if j>=5}
                            for i,r in body(5):
                                if not text(r[1]):continue
                                formula=text(refs.get(i)).lstrip('=')
                                link=re.fullmatch(r"(?:ROUND\()?('(?:[^']|'')+'|[^!'\[\](),]+)!\$?([A-Z]+)\$?(\d+)(?:,2\))?",formula)
                                quantity=priced=source=None
                                if link:
                                    target=link[1].strip("'").replace("''","'")
                                    row=int(link[3])
                                    if target in book.sheetnames and 4<=row<=250000:
                                        detail=book[target]
                                        key=norm(detail['C3'].value)
                                        col={'noofshares':'C','sharestraded':'D','longshort':'F'}.get(key)
                                        if col:quantity=num(detail[col+str(row)].value)
                                        priced,price_row=linked_date(detail,other[target],row,link[2],text(r[1]),text(r[0]),text(r[7]),num(r[12]))
                                        if priced:source=dict(file=fid,sheet=target,row=price_row)
                                result['soi'].append(dict(layout='summary',source=pos(i),sub_account=text(r[0]),quantity=quantity,
                                    investment=text(r[1]),currency=text(r[7]),cost_usd=num(r[9]),fair_value_usd=num(r[12]),
                                    exit_date=optional_date(r[6],book.epoch),valuation_date=priced,valuation_date_source=source,
                                    unrealized_usd=num(r[10]),realized_usd=num(r[13])))
                        finally:other.close()
                        return 'soi'
                    return ''
                types=set()
                for sh in book:
                    if sh.title=='SOI accounts':
                        import soi_tie
                        soi_tie.capture(raw,result)
                        types.add('mapping')
                        continue
                    typ=parse_sheet(sh)
                    if typ:types.add(typ)
                require(types,'No supported reference / 未识别到 JE、全科目 TB、SOI 或券商原件对照页')
            finally:book.close()
        except Error:raise
        except Exception as e:raise ValueError('Unreadable reference / 参考工作簿结构或数据格式不符') from e
    if result['skipped'] and not result['books']:raise ValueError('No matching period / 没有对应期间的试算表')
    for name,sheet,lines in journals:
        targets=[x for x in result['books']+result['skipped'] if name.partition('_')[2] and
                x['file'].partition('_')[2].casefold()==name.partition('_')[2].casefold()]
        if len(targets)!=1:
            targets=[x for x in result['books']+result['skipped'] if
                     re.sub(r'\bTB$','JE',x['sheet'],flags=re.I).casefold()==sheet.casefold()]
        if not targets and len(result['books'])==1 and len(journals)==1:targets=result['books']
        require(len(targets)==1,'JE/TB pairing unclear / 请同时选择配对的 JE、全科目 TB 文件')
        if targets[0] in result['skipped']:continue
        for r in lines:result['je'].append(dict(r,entity=targets[0]['entity']))
    return result
