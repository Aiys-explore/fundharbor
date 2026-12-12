"""Generate one approved LP notice or a fund-internal reconciliation workbook."""
from pathlib import Path
from tempfile import TemporaryDirectory
from io import BytesIO
from decimal import Decimal
from core import require,one,audit,digest,now
from flow import find,listing,balances

def amount(n):return f'{Decimal(n)/100:,.2f}'

def make_notice(fund,call,r):
    from template_word import fill_template
    from docmailer import build_field_map,render_with_fields
    x=call['payload']
    fields={'FUND':fund,'NUMBER':x['number'],'NAME':r['name'],'DUE':x['due'],
            'TOTAL':amount(r['due']),'INVESTMENT':amount(r['investment']),'FEE':amount(r['fee']),
            'PERIOD':x['quarter'],'CODE':r['code'],'VERSION':'R'+str(call['version'])}
    mapping=build_field_map({'name':r['name'],'fields':fields})
    fields['INTRO']=render_with_fields('请核对 {{FUND}} {{PERIOD}} 批次的缴款明细，本次合计人民币 {{TOTAL}} 元。',mapping)
    with TemporaryDirectory() as tmp:
        target=Path(tmp)/'notice.docx'
        fill_template(Path(__file__).with_name('notice.docx'),target,fields)
        return target.read_bytes()

def report(fund,call,items):
    from openpyxl import Workbook
    from openpyxl.styles import Font,PatternFill,Alignment
    from openpyxl.utils import get_column_letter
    wb=Workbook()
    ws=wb.active
    ws.title='分户核对'
    details=wb.create_sheet('来款凭证')
    meta=wb.create_sheet('取数说明')
    x=call['payload']
    bal=balances(items)[call['id']]
    def append(sheet,values):
        sheet.append(values)
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value,str):cell.data_type='s'
    append(ws,['合同编号','投资者','类型','投资款','管理费','应缴','已复核收款','待复核占用','可匹配余额','合同依据'])
    for i,r in enumerate(x['rows'],2):
        v=bal[r['interest']]
        append(ws,[r['code'],r['name'],r['kind'],r['investment']/100,r['fee']/100,r['due']/100,
                   v['cleared']/100,v['pending']/100,v['remaining']/100,r['clause']])
    end=ws.max_row
    ws.append(['合计',None,None]+[f'=SUM({k}2:{k}{end})' for k in 'DEFGHI'])
    append(details,['流水号','日期','投资者','借方候选','贷方候选','金额','状态','经办','复核'])
    for a in items:
        v=a['payload']
        if a['kind']=='journal' and v['capital']==call['id']:
            append(details,[a['number'],v['day'],v['name'],*[line['account'] for line in v['lines']],v['amount']/100,
                            {'pending':'待复核','approved':('已冲销' if any(i.get('posted') and i['payload'].get('original')==a['id'] for i in items) else '已过账' if a.get('posted') else '复核通过'),'returned':'退回','void':'撤销'}[a['status']],a['author'],a['checker']])
    for row in [('项目','来源与口径'),('基金',fund),('批次',x['number']),('核准版本',call['version']),('期间',x['quarter']),
                ('单位','人民币元'),('生成时间',now()),('分摊摘要',x['signature']),('注意','核销按复核结果更新，过账另列总账。退回仍占用，撤销后释放。')]:
        append(meta,row)
    for sheet,widths in [(ws,[18,26,12,18,18,18,20,20,20,46]),(details,[25,17,26,20,26,18,14,16,16]),(meta,[22,83])]:
        sheet.freeze_panes='B2'
        sheet.sheet_view.showGridLines=False
        for i,width in enumerate(widths,1):sheet.column_dimensions[get_column_letter(i)].width=width
        for i,row in enumerate(sheet,1):
            sheet.row_dimensions[i].height=25
            total=sheet==ws and i==ws.max_row
            for cell in row:
                cell.font=Font(name='Microsoft YaHei',size=10,bold=i==1 or total,color='FFFFFF' if i==1 else '29332F')
                cell.fill=PatternFill('solid',fgColor='29332F' if i==1 else 'FDECE2' if total else 'F4F5F3' if i%2==0 else 'FFFFFF')
                cell.alignment=Alignment(vertical='center')
                if (sheet==ws and 4<=cell.column<=9 or sheet==details and cell.column==6) and i>1:
                    cell.number_format='#,##0.00;[Red](#,##0.00);0.00'
    stream=BytesIO()
    wb.save(stream)
    return stream.getvalue()

def export(db,f,user,role,p):
    call=find(db,f,p['id'])
    require(call['kind']=='capital' and call['status']=='approved','仅能导出已通过复核的批次',409)
    fund=one(db,'select name from funds where id=?',f)['name']
    if p['format']=='notice':
        require(role=='ir','仅分发角色可导出分户通知',403)
        r=next((r for r in call['payload']['rows'] if r['interest']==p['interest']),None)
        require(r and r['due']>0,'本批无该户应缴金额')
        data=make_notice(fund,call,r)
        filename='Call-'+call['id'][:8]+'-'+r['interest'][:8]+'.docx'
        action='导出缴款核对稿 '+r['code']
    else:
        require(p['format']=='report' and role in ('prepare','review'),'仅会计与复核人可导出工作底稿',403)
        data=report(fund,call,listing(db,f))
        filename='Reconciliation-'+call['id'][:8]+'.xlsx'
        action='导出分户核对底稿'
    audit(db,user['id'],action,call['number'],f,digest(data))
    return data,filename

