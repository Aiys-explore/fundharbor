"""Offline financial files. Render only a server-built, versioned reporting snapshot."""
from io import BytesIO
from decimal import Decimal
from core import require
from print_local import engine

NAMES={'balance':'Balance sheet','income':'Income','cash':'Cash flows','capital':'Capital',
       'portfolio':'Portfolio','journal':'Journal','performance':'Performance'}
CN={'balance':'资产负债与净值','income':'期间损益与净值变动','cash':'现金收支','capital':'合伙人权益',
    'portfolio':'投资明细','journal':'总账凭证','performance':'业绩指标','Summary':'财务报告','Evidence':'取数依据'}
BAL=[('assets','资产','Assets'),('liabilities','负债','Liabilities'),('capital','资本账户净额','Capital accounts'),
 ('result','累计损益','Cumulative result'),('book','账面净值','Book NAV'),('unrealized','未入账估值调整','Off-ledger fair value adjustment'),
 ('bookNet','调整后账面净值','Adjusted book NAV'),('carryBalance','已计提业绩报酬','Accrued Carry'),
 ('gross','计提业绩报酬前净值','Gross NAV before Carry'),('estimatedCarry','模拟清算业绩报酬','Estimated Carry'),
 ('adjustment','待调整计提','Carry adjustment'),('net','模拟清算后净值','Net NAV'),('diff','资产负债表差额','Balance difference')]
PNL=[('opening','期初净值','Opening NAV'),('income','收入','Income'),('expenses','费用','Expenses'),
 ('result','账面损益','Book result'),('valuationChange','未入账估值变动','Fair value movement'),('net','期间净损益','Period result'),
 ('capitalMovement','资本净变动','Capital movement'),('closing','期末净值','Closing NAV'),('diff','净值变动差额','Movement difference')]
def unit(n):
    return None if n is None else Decimal(n)/100
def display(n):
    return '—' if n is None else f'{n:,.2f}' if isinstance(n,(Decimal,float)) else str(n)
def pct(x):
    return '—' if x is None else f'{x:.2%}'
def mult(x):
    return '—' if x is None else f'{x:.3f}x'

def tables(s,meta):
    en=s['language']=='en'
    t=lambda a,b:b if en else a
    b=s['balance']
    info=[('FundHarbor',s['title']),(t('基金','Fund'),s['fundName']),(t('期间','Period'),s['start']+' — '+s['end']),
          (t('币种','Currency'),'CNY'),(t('版本','Version'),'R'+str(meta['revision'])+' · APPROVED' if meta else t('草稿 · DRAFT','DRAFT')),
          (t('取数指纹','Snapshot SHA-256'),s['signature']),(t('账期截止','Locked through'),(s['lock'] or {}).get('cutoff','—'))]
    if meta:info.extend([(t('经办','Prepared by'),meta['author']),(t('核准','Approved by'),meta['reviewer']),(t('时间','Approved at'),meta['at'])])
    for k,a,c in (BAL[8],BAL[9],BAL[11]):info.append((t(a,c),unit(b[k])))
    for issue in s['blockers']:info.append((t('待解决','Open item'),issue.split(' / ')[0 if en else -1]))
    info.append((t('口径','Basis'),t('已过账数据。分户净值不含 GP 业绩报酬和已宣告未付分配。','Posted data. Partner NAV excludes GP Carry and declared distributions payable.')))
    if s.get('securityReviews'):
        info.append((t('证券估值','Securities'),t('估值调整已计入总账。持仓表仅供勾稽。','Carrying amounts include posted valuation adjustments. Do not add them to NAV again.')))
    else:
        info.append((t('组合','Portfolio'),t('仅列运营项目。JE 底稿的证券明细和 SOI 在原版核算页。','Operating projects only. See the JE desk for underlying securities and SOI.')))
    def fields(source,labels):
        return [(t('项目','Item'),'CNY')]+[(t(a,c),unit(source[k])) for k,a,c in labels]
    tab={'Summary':info,'balance':fields(b,BAL),'income':fields(s['income'],PNL)}
    tab['balance']+=[(t('科目代码 / 名称','Account code / name'),t('借正贷负','DR + / CR −'))]
    tab['balance']+=[(a['code']+'  '+a['name'],unit(a['balance'])) for a in b['accounts']]
    cash=s['cash']
    tab['cash']=[(t('现金收支','Cash movement'),'CNY',t('凭证','Journal'),t('入账日','Date')),
        (t('期初','Opening'),unit(cash['opening']),'',''),(t('净变动','Change'),unit(cash['change']),'',''),
        (t('期末','Closing'),unit(cash['closing']),'',''),(t('差额','Difference'),unit(cash['diff']),'','')]
    if cash.get('bridge'):
        tab['cash'][2:3]=[
            (t('承接期初余额','Opening balances transferred'),unit(cash['openingTransfer']),'',''),
            (t('实际收支净额','Net cash flows'),unit(cash['netFlows']),'',''),
            (t('汇率变动影响','Exchange rate effect'),unit(cash['fxEffect']),'',''),
            (t('余额净变动','Change in balance'),unit(cash['change']),'','')]
    tab['cash']+=[(r['kind'],unit(r['amount']),'JE-%06d'%r['seq'],r['day']) for r in cash['details']]
    if cash.get('bridge'):
        tab['cash'].append((t('调节项明细（不计入收支）','Reconciliation only'),'CNY',t('凭证','Journal'),t('日期','Day')))
        for r in cash['bridge']:
            label=t('汇率影响','FX effect') if r['kind']=='fx' else t('承接期初','Brought forward')
            tab['cash'].append((label,unit(r['amount']),'JE-%06d'%r['seq'],r['day']))
    groups=(('capital',[('code','编号','Code'),('name','名称','Name'),('kind','类别','Role'),('paid','实缴','Paid in'),
        ('paidInvestment','投资实缴','Invested'),('paidFees','费用实缴','Fees funded'),('returned','累计返本','Capital returned'),
        ('preferred','已分配优先','Preference'),('gross','分户毛额','Gross'),('carryAccrued','已计提','Accrued Carry'),
        ('carry','模拟扣除','Carry'),('net','净权益','Net NAV'),('carryIn','GP 模拟所得','Carry receivable'),
        ('unpaid','分配未付','Unpaid'),('paidOut','已付分配','Paid out'),('carryPaid','已付业绩报酬','Carry paid')]),
      ('portfolio',[('number','编号','Code'),('name','项目','Project'),('instrument','类型','Instrument'),
        ('units','份额','Units'),('invested','累计投入','Invested'),('cost','剩余成本','Cost'),('value','期末估值','Fair value'),
        ('valuation','估值日','Valuation date'),('received','累计收回','Proceeds'),('receivable','应收','Receivable'),('realized','已实现','Realized')]))
    for key,cols in groups:
        tab[key]=[tuple(t(a,c) for k,a,c in cols)]+[tuple(r[k] if k in ('name','number','code','kind','instrument','valuation') else unit(r[k])
                for k,a,c in cols) for r in s[key]]
    tab['performance']=[(t('范围','Scope'),t('名称','Name'),t('投入','Paid in'),t('回款','Received'),'NAV','DPI','RVPI','TVPI','MOIC','XIRR',t('状态','Status'))]
    tab['performance']+=[(r['scope'],r['name'],unit(r['paid']),unit(r['received']),unit(r['nav']),r['dpi'],r['rvpi'],r['tvpi'],r['moic'],r['irr']['rate'],r['irr']['status']) for r in s['performance']]
    tab['journal']=[(t('凭证号','Journal'),t('日期','Day'),t('来源','Source'),t('摘要','Memo'),t('科目','Account'),t('借方','Debit'),
                     t('贷方','Credit'),t('经办','Maker'),t('复核','Reviewer'),t('过账','Posted by'))]
    for x in s['journal']:
        for l in x['lines']:
            tab['journal'].append(('JE-%06d'%x['seq'],x['day'],x['source'],x['memo'],l['account'],
                   unit(l['amount_cents']) if l['dr_cr']=='D' else 0,unit(l['amount_cents']) if l['dr_cr']=='C' else 0,
                   x['maker'],x['reviewer'],x['operator']))
    tab['Evidence']=[(t('凭证号','Journal'),t('编号','Source'),t('版本','Version'),'SHA-256','ID')]
    tab['Evidence']+=[('JE-%06d'%r['seq'],r['number'],r['version'],r['sha'],r['id']) for r in s['evidence']]
    extra={}
    if 'carryDetail' in s and 'capital' in s['sections']:
        import carry_note
        d=s['carryDetail']
        method={'net':t('逐项目，共同缺口按剩余毛额分摊','Deal by deal, shared deficit weighted by gross'),
                'separate':t('逐项目，共用损益单列','Deal by deal, shared balance kept separate'),
                'whole':t('整基金','Whole fund')}[d['mode']]
        info.extend([(t('分配口径','Waterfall'),method+'  '+d['election']),
                     (t('分档','Tiers'),t('门槛按累计毛分配。优先和追补先于剩余分档。年化门槛按实际天数 / 365。','Gross hurdles. Preference and catch-up precede marginal tiers. IRR uses ACT/365.'))])
        extra=carry_note.sheets(d,t,unit)
        tab.update(extra)
    if s.get('retention') and 'capital' in s['sections']:
        import retention
        extra['Carry retention']=tab['Carry retention']=retention.table(s,t,unit)
    if s.get('securityReviews') and 'portfolio' in s['sections']:
        rows=[(t('主体','Entity'),t('证券','Security'),t('数量','Units'),t('核准编号','Approval'),
               t('成本 USD','Cost USD'),t('成本 CNY','Cost CNY'),t('估值调整','Adjustment'),
               t('账面 CNY','Carrying CNY'),t('口径','Basis'))]
        for review in s['securityReviews']:
            for p in review['positions']:
                method={'usd':t('美元市值','USD value'),'cny':t('人民币市值','CNY value'),'cost':t('成本','Cost')}
                name=p['name']
                if p.get('asset') and str(p['asset'])!=name:name+=' · '+str(p['asset'])
                rows.append((review['entity'],name,p['quantity'],review['number'],
                             unit(p['usd']),unit(p['cny']),unit(p['adjustment']),unit(p['carrying']),
                             method.get(p['method'],t('待核','Pending'))))
        extra['Securities']=tab['Securities']=rows
    if s.get('fxReviews'):
        for fx in s['fxReviews']:
            status={'opening':t('期初','Opening'),'fx':t('已重估','Posted'),'noChange':t('无汇差','No adjustment')}
            tab['Evidence'].append(('FX',fx['entity'],status.get(fx['kind'],t('待核','Pending')),fx['signature'],fx['version']))
    for sec in s.get('securityReviews',[]):
        tab['Evidence'].append(('FV',sec['entity'],sec['number'],sec['signature'],sec['version']))
    return {key:tab[key] for key in ['Summary',*s['sections'],*extra,'Evidence']}

def xlsx(s,meta,tab):
    from openpyxl import Workbook
    from openpyxl.styles import Font,PatternFill,Alignment
    from openpyxl.utils import get_column_letter
    from openpyxl.chart import BarChart,Reference
    w=Workbook()
    w.remove(w.active)
    w.properties.creator='FundHarbor'
    for name,rows in tab.items():
        sheet=w.create_sheet(NAMES.get(name,name))
        sheet.sheet_view.showGridLines=False
        sheet.sheet_properties.pageSetUpPr.fitToPage=True
        sheet.page_setup.orientation='landscape'
        sheet.page_setup.fitToWidth=1
        sheet.page_setup.fitToHeight=0
        sheet.freeze_panes='B2'
        sheet.print_title_rows='1:1'
        for j in range(len(rows[0])):
            longest=max(len(display(row[j])) for row in rows)
            width=80 if name=='Summary' and j==1 else max(18,min(76,longest*1.32+4))
            sheet.column_dimensions[get_column_letter(j+1)].width=width
        for i,row in enumerate(rows,1):
            sheet.row_dimensions[i].height=32 if i==1 else 27
            for j,value in enumerate(row,1):
                c=sheet.cell(i,j,value)
                if isinstance(value,str):c.data_type='s'
                head=i==1
                c.fill=PatternFill('solid',fgColor='193A46' if head else 'F1F5F4' if i%2==0 else 'FFFFFF')
                c.font=Font(name='Microsoft YaHei',size=11 if head else 10,color='FFFFFF' if head else '192F37',bold=head)
                c.alignment=Alignment(vertical='center',wrap_text=True)
                if isinstance(value,Decimal):c.number_format='#,##0.00;[Red](#,##0.00);0.00'
                if name=='performance' and i>1 and 6<=j<=10:c.number_format='0.0000%' if j==10 else '0.0000"x"'
                if isinstance(value,str) and len(value)>58:sheet.row_dimensions[i].height=max(sheet.row_dimensions[i].height,min(240,24*((len(value)+43)//44)))
        if name not in ('Summary','balance','cash','income'):sheet.auto_filter.ref=sheet.dimensions
    if 'capital' in tab and len(tab['capital'])>1 and s['balance']['net'] is not None:
        chart=BarChart()
        chart.title='Net NAV · CNY' if s['language']=='en' else '合伙人净权益 · 人民币'
        chart.type='bar';chart.legend=None;chart.width=17;chart.height=8
        e=min(len(tab['capital']),21)
        chart.add_data(Reference(w['Capital'],min_col=12,min_row=1,max_row=e),titles_from_data=True)
        chart.set_categories(Reference(w['Capital'],min_col=1,min_row=2,max_row=e))
        if e<len(tab['capital']):chart.title='Net NAV · CNY (1–20)'
        w['Summary'].add_chart(chart,'D2')
    out=BytesIO();w.save(out)
    return out.getvalue()

def render(s,fmt,meta=None):
    require(fmt in ('xlsx','pdf'),'Unsupported format / 文件格式不支持')
    tab=tables(s,meta)
    if fmt=='xlsx':return xlsx(s,meta,tab)
    with engine:return pdf(s,meta,tab)

def pdf(s,meta,tab):
    """Draw native text and page-aware rows without requiring a desktop Office process."""
    import pymupdf as fitz
    en=s['language']=='en'
    label=lambda a,b:b if en else a
    dark=(.08,.20,.24);gray=(.30,.39,.41);rust=(.72,.26,.12);teal=(.12,.42,.36)
    light=(.946,.964,.958)
    fonts=[fitz.Font('helv'),fitz.Font('hebo'),fitz.Font('cjk')]
    def font(v,bold=False):
        return fonts[2] if any(ord(x)>255 for x in v) else fonts[int(bold)]
    def width(v,size,bold=False):return font(v,bold).text_length(v,fontsize=size)
    def split(v,w,size,bold=False):
        v=str(v).replace('\r',' ').replace('\n',' ')
        if not v:return ['']
        if width(v,size,bold)<=w:return [v]
        out=[]
        while v:
            lo,hi=1,len(v)
            while lo<hi:
                m=(lo+hi+1)//2
                if width(v[:m],size,bold)>w:hi=m-1
                else:lo=m
            if lo<len(v) and ' ' in v[:lo] and v[:lo].rfind(' ')>lo*.58:lo=v[:lo].rfind(' ')
            out.append(v[:lo]);v=v[lo:].lstrip()
        return out
    doc=fitz.open()
    def write(x,y,value,size=10,color=dark,bold=False,align=False):
        v=str(value)
        if not v:return
        if align:x-=width(v,size,bold)
        writer=fitz.TextWriter(page.rect)
        writer.append((x,y),v,font=font(v,bold),fontsize=size)
        writer.write_text(page,color=color)
    def start(title):
        nonlocal page
        page=doc.new_page(width=842,height=595)
        page.draw_rect((38,27,43,41),fill=rust,color=None)
        write(50,39,'FundHarbor',14,dark,True)
        tag=('APPROVED   /   R'+str(meta['revision'])) if meta else 'DRAFT'
        write(804,39,tag+'    ·    '+s['start']+'  /  '+s['end']+'    ·    CNY',10,teal if meta else rust,True,True)
        page.draw_line((38,53),(804,53),color=(.76,.81,.8),width=.6)
        cursor=84
        for part in split(title,766,20,True):
            write(38,cursor,part,20,dark,True);cursor+=25
        for part in split(s['fundName'],766,10):
            write(38,cursor-4,part,10,gray);cursor+=13
        page.draw_line((38,554),(804,554),color=(.76,.81,.8),width=.6)
        write(38,571,'SHA-256   '+s['signature'],8,gray)
        write(804,571,'%02d'%len(doc),10,rust,True,True)
        require(len(doc)<=350,'Statement too long / 报表超过 350 页，请缩短期间或减少页面')
        return cursor+7
    def row(y,cells,weights,heading=False,alt=False,measure=False):
        size=9 if len(cells)<=6 else 8
        widths=[766*w/sum(weights) for w in weights]
        parts=[split(display(v),w-14,size,heading) for v,w in zip(cells,widths)]
        height=13+12*max(map(len,parts))
        if measure:return height
        if heading or alt:page.draw_rect((38,y,804,y+height),fill=dark if heading else light,color=None)
        x=38
        for lines,w,val in zip(parts,widths,cells):
            num=isinstance(val,(Decimal,int,float)) and not heading
            for i,line in enumerate(lines):write(x+w-7 if num else x+7,y+16+i*12,line,size,(1,1,1) if heading else dark,heading,num)
            x+=w
        return y+height
    def section(title,rows,weights):
        y=start(title)
        y=row(y,rows[0],weights,True)
        if len(rows)==1:write(45,y+25,label('本期无记录','No activity during this period'),10,gray)
        for i,cells in enumerate(rows[1:]):
            h=row(y,cells,weights,measure=True)
            if y+h>543:
                y=start(title+'  /  '+label('续表','continued'))
                y=row(y,rows[0],weights,True)
            require(y+h<=545,'Report row is too long / 单行内容过长，请缩短摘要或名称')
            y=row(y,cells,weights,alt=i%2==0)
    page=None
    try:
        y=start(s['title'])
        for i,(k,cn,eng) in enumerate([BAL[8],BAL[9],BAL[11]]):
            x=38+i*259
            page.draw_rect((x,y,x+248,y+65),fill=light,color=None)
            write(x+12,y+20,label(cn,eng),9,gray)
            v=display(unit(s['balance'][k]))
            write(x+12,y+47,v,min(18,218/max(.01,width(v,1,True))),rust if i==2 else dark,True)
        y+=83
        for i,(k,v) in enumerate(tab['Summary'][2:]):
            if k in [label(cn,eng) for _,cn,eng in (BAL[8],BAL[9],BAL[11])]:continue
            if y+row(y,[k,v],[1,4],measure=True)>543:y=start(s['title'])
            y=row(y,[k,v],[1,4],alt=i%2==0)
        for k in s['sections']:
            title=label(CN[k],NAMES[k])
            rows=tab[k]
            if k=='capital':
                chunks=[([0,1,2,3,4,5,6,7],[1,2,.7,1.4,1.4,1.4,1.4,1.4]),([0,1,8,9,10,11,12],[1,2,1.5,1.5,1.5,1.5,1.5]),([0,1,13,14,15],[1,2,1.4,1.4,1.4])]
                for idx,(cols,weights) in enumerate(chunks,1):section(title+'   '+str(idx)+'/3',[[r[i] for i in cols] for r in rows],weights)
            elif k=='journal':
                section(title,[r[:7] for r in rows],[1.15,1.1,1.25,2,1.5,1.3,1.3])
            elif k=='performance':
                pretty=[rows[0]]+[(*r[:5],*[mult(x) for x in r[5:9]],pct(r[9]),r[10]) for r in rows[1:]]
                section(title,pretty,[.9,1.6,1.45,1.45,1.45,.83,.83,.83,.83,1.1,1.2])
            elif k=='portfolio':section(title,rows,[1,1.5,1,1,1.2,1.2,1.2,1.2,1.2,1.2,1.2])
            elif k=='cash':section(title,rows,[2,1.25,1.4,1.4])
            else:section(title,rows,[3,1.3])
        if 'Carry retention' in tab:
            section(label('业绩报酬合同留存','Contractual Carry holdbacks'),tab['Carry retention'],[1.05,1.2,.8,.8,1.1,1.1,1.1,1.35,1.2,1.15])
        if 'Securities' in tab:
            section(label('证券估值与账面金额','Securities'),tab['Securities'],[1.2,1.4,1,1.1,1.15,1.15,1.1,1.2,1.0])
        from carry_note import SHEETS
        for name,(cn,widths) in SHEETS.items():
            if name in tab:section(label(cn,name),tab[name],widths)
        section(label('取数依据','Evidence'),[r[:4] for r in tab['Evidence']],[1.1,1.75,.65,4.2])
        doc.set_metadata({'title':s['title'],'author':'FundHarbor','subject':s['signature']})
        data=doc.tobytes(garbage=4,deflate=True)
    finally:doc.close()
    with fitz.open(stream=data,filetype='pdf') as check:
        require(s['signature'] in check[0].get_text(),'PDF content mismatch / 报告校验失败',409)
    return data
