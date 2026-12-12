"""Value-only group intake and traceable, signed output workbooks."""
from datetime import date, datetime
from decimal import Decimal
from io import BytesIO
import re
from openpyxl import Workbook, load_workbook
from openpyxl.utils import get_column_letter
from core import require, Error
from equity_compare import _fen, _inspect, _save, _sheet
from group_model import FIELDS, RULES, VERSION, calculate

BAD = 'Use a clean five-sheet group workbook / 请使用五页合并模板，只填数值与文字'
META = 'number start day policy'
TABS = {
    'Scope': (META,[22,18,18,95],()),
    'Entities': (FIELDS['entities'],[16,26,16,15,15,17,17,17,15,58],()),
    'Trial': (FIELDS['lines'],[16,20,21,23,14,23],(4,)),
    'OpeningLots': (FIELDS['lots'],[16,16,22,23,23],(4,5)),
}
KEYS = ('scope','entities','lines','lots')
GUIDE = [
    ('页签 / Tab','输入说明 · 先替换全部样例数据 / Replace all fictional rows before use'),
    ('Scope','一个期间、一个母公司。只支持期初前取得、期内权益不变、人民币、无其他综合收益。One CNY period, fixed ownership from before opening, no OCI.'),
    ('policy','填写范围、统一政策、购买日分摊和税务影响的复核依据。Reference approved perimeter, common policies, acquisition allocation and tax adjustments.'),
    ('Entities','ROOT 为母公司。FULL 全额合并。FV 保留公允价值投资，不并入明细。Use one ROOT, FULL consolidation or FV measured holdings.'),
    ('percent','填直接持股百分点，例如 80。依据填入 ref。Enter 80 for 80%, not 0.8. Add evidence under ref.'),
    ('Trial','借方为正、贷方为负。每主体独立平衡。account 填唯一来源行号。Debit +, credit − in CNY. Unique row per entity.'),
    ('COST / FV_ASSET','对每一个下属填一行，peer 为直接下属代码。One investment per child. Include evidence ID.'),
    ('CAPITAL / PRE_ACQ','取得日调整净资产。母公司仅填资本。Adjusted acquisition basis. ROOT uses CAPITAL only.'),
    ('RETAINED / DRAW','收购后期初留存。DRAW 仅母公司对外股利。Opening post-acquisition result and root distributions.'),
    ('DUE_FROM / DUE_TO','内部往来。每组统一 ref，双方在 peer 写对方代码。Reciprocal peers with one shared reference.'),
    ('LOAN_OUT / LOAN_IN','内部借款本金。Intercompany loan principal.'),
    ('FEE_EXP / FEE_REV','内部服务费。Intragroup services, charge and income.'),
    ('INT_EXP / INT_REV','内部利息。Intragroup interest expense and income.'),
    ('DIV_PAID / DIV_INCOME','子公司分派毛额与直接上级应享份额。Gross distribution and parent share.'),
    ('SALE / SALE_COST','同一 ref 对应卖方本期销售及成本。Current seller proceeds and cost, same reference.'),
    ('BUY_SOLD / BUY_HELD','买方已售成本与未售库存，合计须等于对方售价。Buyer cost sold plus cost held must tie to transfer price.'),
    ('OpeningLots','上期未售内部存货。price 为期初内部结算价，cost 为集团成本。Prior lots at transfer price and group basis.'),
    ('PRIOR_SOLD / PRIOR_HELD','期初库存本期已售及未售，peer 填原卖方。Match opening lots to sold / retained at transfer value.'),
    ('Other','外部余额不填 peer、ref。零余额不录入。External positions use blank peer and ref. Omit zero rows.'),
    ('Codes',' · '.join(RULES)),
]


def sample():
    start, end = '2026-01-01','2026-12-31'
    entities = []
    for code,name,mode,parent,pct,ref in [
        ('QUAY','Quay Group','ROOT','','100','Policy Q-01'),
        ('BEACON','Beacon Services','FULL','QUAY','80','Control B-02'),
        ('SAIL','Sail Trading','FULL','BEACON','75','Control S-03'),
        ('TIDE','Tide Capital','FV','QUAY','15','Fair value T-04')]:
        entities.append(dict(code=code,name=name,mode=mode,parent=parent,percent=pct,
            acquired='2024-01-01' if parent else '',start=start,day=end,currency='CNY',ref=ref))
    lines=[]
    for k, rows in {
        'QUAY': [('CASH',18750),('COST',8500,'BEACON','INV-B'),('FV_ASSET',3000,'TIDE','MARK-T'),
                 ('CAPITAL',-30000),('DIV_INCOME',-800,'BEACON','DIV-B'),('LOAN_OUT',1000,'SAIL','LN'),
                 ('INT_REV',-50,'SAIL','YIELD'),('SALE',-1200,'SAIL','G-1'),('SALE_COST',800,'SAIL','G-1')],
        'BEACON': [('CASH',200),('COST',9000,'SAIL','INV-S'),('CAPITAL',-10000),
                   ('FEE_REV',-500,'SAIL','SERVICE'),('DUE_FROM',500,'SAIL','AR'),
                   ('DIV_INCOME',-750,'SAIL','DIV-S'),('DIV_PAID',1000,'QUAY','DIV-B'),
                   ('BUY_HELD',300,'SAIL','G-2'),('PRIOR_HELD',150,'QUAY','G-0'),
                   ('PRIOR_SOLD',100,'QUAY','G-0')],
        'SAIL': [('CASH',14250),('CAPITAL',-12000),('REVENUE',-3400),
                 ('LOAN_IN',-1000,'QUAY','LN'),('INT_EXP',50,'QUAY','YIELD'),
                 ('FEE_EXP',500,'BEACON','SERVICE'),('DUE_TO',-500,'BEACON','AR'),
                 ('DIV_PAID',1000,'BEACON','DIV-S'),('BUY_SOLD',600,'QUAY','G-1'),
                 ('BUY_HELD',600,'QUAY','G-1'),('SALE',-300,'BEACON','G-2'),('SALE_COST',200,'BEACON','G-2')]
    }.items():
        for index,(kind,value,*pair) in enumerate(rows,1):
            peer,ref=pair or ('','')
            lines.append(dict(entity=k,account=f'{k}-{index:02}',kind=kind,amount=value*100000,peer=peer,ref=ref))
    return dict(number='QUAY-26-V1', start=start, day=end, entities=entities, lines=lines,
                policy='Synthetic case Q-01. Aligned policies, acquisition basis and tax review. No additional tax effect assumed.',
                lots=[dict(seller='QUAY',buyer='BEACON',ref='G-0',price=25000000,cost=20000000)])


def _book():
    wb=Workbook()
    wb.remove(wb.active)
    wb.properties.creator='FundHarbor'
    wb.properties.title='FundHarbor · Consolidation'
    return wb


def _source(wb,data):
    for (tab,(fields,widths,currency)),key in zip(TABS.items(),KEYS):
        table=[fields.split()]
        for row in ([data] if key=='scope' else data[key]):
            table.append([row[f]/100 if f in ('price','amount','cost') else row[f] for f in fields.split()])
        sheet=_sheet(wb,tab,table,widths,money=currency,table=False)
        for i in range(2,len(table)+1):
            for c in range(1,len(widths)+1):
                if c not in currency:
                    sheet.cell(i,c).number_format='@'
        sheet.sheet_properties.tabColor='EF7139'


def template():
    wb=_book()
    _source(wb,sample())
    guide=_sheet(wb,'Guide',GUIDE,[33,110],table=False)
    guide.row_dimensions[len(GUIDE)].height=94
    return _save(wb)


def read(blob):
    require(isinstance(blob,bytes) and 0<len(blob)<=8_000_000,BAD)
    try:
        raw=_inspect(blob,sheets=5,money_cols='DE',filter_pattern=r'(?!)',error=BAD)
        wb=load_workbook(BytesIO(blob),read_only=True,data_only=False,keep_links=False)
        try:
            require(wb.sheetnames==[*TABS,'Guide'] and all(s.sheet_state=='visible' for s in wb),BAD)
            paths=set()
            for s in wb:
                s.reset_dimensions()
                paths.add(s._worksheet_path)
            require(paths=={f'xl/worksheets/sheet{i}.xml' for i in range(1,6)},BAD)
            result={}
            for (tab,(names,_,currency)),key in zip(TABS.items(),KEYS):
                sheet=wb[tab]
                rows=iter(sheet.rows)
                head=names.split()
                require([cell.value for cell in next(rows,())]==head,BAD)
                output=[]
                for i,row in enumerate(rows,2):
                    if not any(c.value is not None for c in row):
                        continue
                    require(len(row)<=len(head),BAD)
                    item={}
                    for j,field in enumerate(head,1):
                        cell=row[j-1] if j<=len(row) else None
                        v=cell.value if cell else None
                        addr=get_column_letter(j)+str(i)
                        if j in currency:
                            require(cell and '%' not in (cell.number_format or ''), BAD)
                            v=_fen(v,tab+'!'+addr,raw.get((sheet._worksheet_path,addr)))
                        elif field in ('day','start','acquired') and isinstance(v,date):
                            require(not isinstance(v,datetime) or v.time()==datetime.min.time(),BAD)
                            v=v.strftime('%Y-%m-%d')
                        else:
                            if field=='percent' and cell:
                                require('%' not in (cell.number_format or ''), BAD)
                                if type(v) in (int,float):
                                    v=raw.get((sheet._worksheet_path,addr),str(v))
                            require(v is None or type(v) in (int,str),BAD)
                            v='' if v is None else str(v)
                        item[field]=v
                    output.append(item)
                if key=='scope':
                    require(len(output)==1,BAD)
                    result.update(output[0])
                else:
                    result[key]=output
            require([tuple(row) for row in wb['Guide'].values]==GUIDE,BAD)
            return result
        finally:
            wb.close()
    except Error:
        raise
    except Exception:
        raise Error(422,BAD) from None


LABELS = {
    'assets':'资产 / Assets','liabilities':'负债 / Liabilities','equity':'权益 / Equity',
    'profit':'合并利润 / Profit','ownerProfit':'归母利润 / Owners','nciProfit':'少数股东损益 / NCI',
    'ownerOpening':'期初归母权益 / Opening owners','nciOpening':'期初少数股东权益 / Opening NCI',
    'ownerEquity':'期末归母权益 / Closing owners','nciEquity':'期末少数股东权益 / Closing NCI',
    'goodwill':'商誉 / Goodwill','unrealized':'未实现存货利润 / Deferred profit',
    'released':'上期利润转回 / Prior profit released','dividends':'对外分派 / External distributions',
    'nciDividends':'少数股东分派 / NCI dividends',
}


def workbook(b):
    wb=_book()
    r=b['report']
    s=r['summary']
    control=[('FundHarbor · '+r['version'],'合并工作底稿 / Approved consolidation working paper'),
             ('基金 / Fund',b['fundName']),('编号 / Reference',b['data']['number']+' · R'+str(b['revision'])),
             ('期间 / Period',b['data']['start']+' — '+b['day']),
             ('依据 / Policy',b['data']['policy']),('编制 / Prepared',b['makerName']+' · '+b['created'])]
    if b['prior']:
        control.append(('承接核准底稿 / Prior approved',b['prior']['number']+' · '+b['prior']['stamp']))
    else:
        control.append(('首期 / First period','无连续已核准上期，按输入的期初净额分摊 / Opening attributed from input balances'))
    for key,title in [('first','初审 / Initial'),('final','核准 / Approved')]:
        if b[key]:
            c=b[key]
            control.append((title,c['name']+' · '+c['decided']+' · '+c['note']))
    control.extend([('源文件或数据 / Source SHA-256',b['source']),('底稿 / Snapshot SHA-256',b['signature']),
                    ('核准 / Approval SHA-256',b['stamp']),
                    ('范围 / Scope','CNY · Proportional NCI · Working paper only / 人民币、比例法少数股权，不回写账套')])
    _sheet(wb,'Control',control,[38,98],table=False)
    _sheet(wb,'Statements',[('指标 / Measure','金额 CNY')]+[(label,s[key]/100) for key,label in LABELS.items()],
           [52,24],money=(2,),table=False)
    _sheet(wb,'Bridge',[('借正贷负 / Dr+ Cr−','单体合计 / Before','调整 / Adjust','合并后 / After')]+
           [(t['column'],t['before']/100,t['adjust']/100,t['after']/100) for t in r['trial']],
           [30,23,23,23],money=(2,3,4))
    adjustments=[('序号 No.','类型 Type','依据 Ref','主体 A','主体 B','类别 Column','借方 Debit','贷方 Credit')]
    for i,j in enumerate(r['journal'],1):
        for row in j['entries']:
            a=row['amount']
            adjustments.append((i,j['kind'],j['ref'],j['seller'],j['buyer'],row['column'],max(0,a)/100,max(0,-a)/100))
    _sheet(wb,'Eliminations',adjustments,[12,25,23,17,17,20,23,23],money=(7,8))
    keys=['netAssets','cost','goodwill','opening','adjustedProfit','nciProfit','nciDividends','closing']
    rows=[('主体 Entity','上级 Parent','直接 %','穿透 %','并购净资产 Basis','成本 Cost','商誉 Goodwill',
           '期初 NCI','调整后利润 P&L','NCI 损益','NCI 分派','期末 NCI')]
    for x in r['interests']:
        rows.append([x['entity'],x['parent'],x['percent'],x['effective']]+[x[k]/100 for k in keys])
    _sheet(wb,'NCI',rows,[18,18,16,20]+[23]*8,money=range(5,13))
    checks=[('勾稽项目 / Reconciliation','差额 · 应为零 / Expected zero'),
            ('资产 − 负债 − 权益 / Balance sheet',s['assets']-s['liabilities']-s['equity']),
            ('利润归属 / Profit attribution',s['profit']-s['nciProfit']-s['ownerProfit']),
            ('权益归属 / Equity attribution',s['equity']-s['ownerEquity']-s['nciEquity']),
            ('权益变动 / Roll-forward',s['ownerOpening']+s['nciOpening']+s['profit']-s['dividends']-s['equity']),
            ('分录平衡 / Debit less credit',sum(a['amount'] for j in r['journal'] for a in j['entries']))]
    _sheet(wb,'Checks',checks,[48,32],money=(2,),table=False)
    carry=[('卖方 Seller','买方 Buyer','结转批次 Lot','结算价 Transfer','集团成本 Basis','递延 Deferred')]
    for x in r['closing']['lots'].values():
        carry.append([x['seller'],x['buyer'],x['ref'],x['price']/100,x['cost']/100,(x['price']-x['cost'])/100])
    _sheet(wb,'ClosingLots',carry,[17,17,25,24,24,24],money=(4,5,6))
    _source(wb,b['data'])
    return _save(wb)
