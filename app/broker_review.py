"""Cross-check independently provided long/short holdings by entity, asset and currency."""
from collections import defaultdict
from decimal import Decimal
from core import require
from shadow_excel import text,cents,iso,num,norm


HEAD=['Entity','Institution','Account ID','Raw Symbol','BBG / Yahoo','Asset Key','CCY','Qty','Price','Price CCY',
      'MV USD','Original File','Original Locator','As of']
COLUMNS=['Entity','Asset Key','Investment','CCY','Source rows','System units','Broker units','SOI USD ¢',
         'Complete broker USD ¢','SOI less broker ¢','Coverage','Workbook rows','Original references']
EPS=Decimal('0.000000001')

def capture(header,body,pos,result,book,end):
    if list(map(norm,header[:13]))!=list(map(norm,HEAD[:13])):return False
    explicit=norm(header[13])=='asof'
    legacy='Holdings_Recon_'+end[5:7]+end[8:] in book.sheetnames
    require(explicit or legacy,'A broker report needs an as-of date / 券商表请提供截止日期 As of')
    dataset=result.setdefault('broker',[])
    seen={(r['entity'],r['bank'],r['account'],r['asset'],r['file'],r['locator']) for r in dataset}
    start=len(dataset)
    for i,row in body(2):
        if explicit:require(iso(row[13],book.epoch)==end,'Broker valuation date mismatch / 券商对账日与报告日不一致')
        book_name,bank,account,asset,ccy,file,origin=(text(row[j]) for j in (0,1,2,5,6,11,12))
        key=(book_name,bank,account,asset,file,origin)
        require(all(key) and ccy,'Fill entity, asset, currency and source / 请补齐主体、证券、币种及来源定位')
        require(key not in seen,'Repeated broker statement row / 券商原件行重复',409)
        seen.add(key)
        dataset.append(dict(entity=book_name,bank=bank,account=account,asset=asset,currency=ccy,file=file,
                      locator=origin,qty=num(row[7]),value=num(row[10]),source=pos(i),dated=explicit))
    require(len(dataset)>start,'No broker rows / 券商对照页没有明细')
    if 'Reconciliation_Summary' in book.sheetnames:
        sheet=book['Reconciliation_Summary']
        fid=pos(1)['file']
        table=result.setdefault('brokerSummary',{}).setdefault(fid,{})
        if not table:
            for i,(label,value) in enumerate(sheet.iter_rows(max_col=2,max_row=200,values_only=True),1):
                name=norm(label)
                tag=('rows' if '原始明细行' in name else 'missing' if '仅系统在持' in name else
                     'amount' if '合并公允市值合计' in name and 'usd' in name else '')
                if not tag:continue
                require(tag not in table,'Ambiguous broker totals / 券商汇总表存在重复指标')
                n=num(value)
                if tag!='amount' and n is not None:
                    require(Decimal(n)>=0 and Decimal(n)%1==0,'Invalid broker count / 券商摘要行数无效')
                table[tag]=dict(row=i,n=None if n is None else cents(n) if tag=='amount' else int(Decimal(n)))
    return True

def compare(soi,ref,index,check):
    if not ref.get('broker'):return []
    ext=defaultdict(list)
    for row in ref['broker']:ext[(row['entity'],row['asset'],row['currency'])].append(row)
    output=[];seen=set()
    def entry(key,p,rows):
        entity,asset,ccy=key
        location=', '.join('{file} / {sheet} / {row}'.format(**r['source']) for r in rows)
        sources=', '.join(r['file']+' / '+r['locator'] for r in rows)
        require(max(len(location),len(sources))<32000,'Split the broker file / 一个标的对应的原件行过多，请拆分核对')
        status='match' if p and rows else 'gap' if p else 'difference'
        check('brokerKey',entity,asset,status,location,'' if status=='match' else 'Missing broker report' if p else 'Broker only')
        units=p.get('qty')
        qty=sum(Decimal(str(r['qty'])) for r in rows) if rows and all(r['qty'] is not None for r in rows) else None
        usd=cents(p.get('fvU'))
        values=[cents(r['value']) for r in rows]
        broker=sum(values) if values and None not in values else None
        difference=usd-broker if usd is not None and broker is not None else None
        qty_status='gap' if units is None or qty is None else 'match' if abs(Decimal(str(units))-qty)<=EPS else 'difference'
        fx_status='gap' if difference is None else 'match' if not difference else 'difference'
        check('brokerQty',entity,asset,qty_status,location,'Tolerance 0.000000001 units')
        check('brokerUSD',entity,asset,fx_status,location,'Incomplete USD coverage' if difference is None else f'SOI - broker USD cents {difference}')
        output.append([entity,asset,p.get('name',''),ccy,len(rows),units,float(qty) if qty is not None else None,usd,broker,
                       difference,fx_status,location,sources])
    for p in soi.get('items',[]):
        key=(index[p['book']],p['asset'],p['currency'])
        if key not in ext and (p.get('category')!='secondary' or not p.get('qty')):continue
        require(key not in seen,'Ambiguous broker position / 标的键重复',409)
        seen.add(key)
        entry(key,p,ext.pop(key,[]))
    for key,rows in ext.items():entry(key,{},rows)
    if any(not r.get('dated') for r in ref['broker']):
        check('brokerDate','','As of','gap',note='MMDD inferred from the reconciliation sheet. Verify year against original statement.')
    for fid,metrics in ref.get('brokerSummary',{}).items():
        lines=[r for r in ref['broker'] if r['source']['file']==fid]
        omitted=sum(r['value'] is None for r in lines)
        known=sum(cents(r['value']) for r in lines if r['value'] is not None)
        # Compare only reported amounts. A matching subtotal does not prove full coverage.
        actual=dict(rows=len(lines),missing=sum(r[4]==0 for r in output),amount=known)
        for tag,metric in metrics.items():
            diff=None if metric['n'] is None or (tag=='missing' and len(lines)!=len(ref['broker'])) else actual[tag]-metric['n']
            status='gap' if diff is None else 'difference' if diff else 'gap' if tag=='amount' and omitted else 'match'
            hint=(f'Known USD cents only. Missing values {omitted}. ' if tag=='amount' else '')
            check('brokerSummary','',tag,status,f"{fid} / Reconciliation_Summary / {metric['row']}",
                  hint+f"Summary {metric['n']}, detail {actual[tag]}, detail less summary {diff}")
    return output

def template():
    from openpyxl import Workbook
    from ledger import append,excel
    w=Workbook()
    w.active.title='Broker holdings'
    append(w.active,HEAD)
    n=w.create_sheet('Instructions')
    for row in [
        ('FundHarbor','Broker holdings · 外部持仓核对'),
        ('Entity / Asset Key','Exact JE book name and system asset key. 主体全名与系统标的键。'),
        ('Institution / Account ID','Custodian or broker and account. 券商与账户。'),
        ('Qty / MV USD','Signed units and full US dollar value for each account. 未提供的美元市值请留空。'),
        ('CCY','Three-letter position currency. 持仓原币。'),
        ('Original File / Original Locator','Statement reference and original row. 对账单与原件行定位。'),
        ('As of','YYYY-MM-DD. 截止日需与历史副本核对截止日相同。'),
        ('Scope','Publicly traded positions. Unlisted holdings are checked in the separate SOI reference.'),
        ('Tolerance','Units 0.000000001. Currency checked to one cent. 数量容差十亿分之一，金额按分核对。')
    ]:append(n,row)
    return excel(w)
