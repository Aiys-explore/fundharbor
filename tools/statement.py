from pathlib import Path
from docx import Document
from docx.shared import Pt
from docx.oxml.ns import qn
from docx.shared import RGBColor
root=Path(__file__).resolve().parents[1]
doc=Document(root/'app/notice.docx')
body=doc._element.body
for e in list(body):
    if not e.tag.endswith('sectPr'):body.remove(e)
def add(s,size=12,bold=False):
    p=doc.add_paragraph()
    p.paragraph_format.space_after=Pt(14)
    r=p.add_run(s)
    r.bold=bold
    r.font.size=Pt(size)
    r.font.name='Calibri'
    r._element.get_or_add_rPr().rFonts.set(qn('w:eastAsia'),'Microsoft YaHei')
    r.font.color.rgb=RGBColor.from_string('222822')
add('STATEMENT    /    {{NUMBER}}',11)
add('分户收款对账单',24,True)
add('{{NAME}}    /    {{CODE}}')
add('截至 {{ASOF}}  ·  人民币元')
add('本批核准应缴　　　 {{TOTAL}}',15)
add('其中投资款　　　　 {{INVESTMENT}}')
add('其中管理费　　　　 {{FEE}}')
add('累计已过账收款　　 {{RECEIVED}}',15)
add('剩余应缴　　　　　 {{OUTSTANDING}}',15,True)
add('仅列本批次已过账收款扣除已过账冲销的净额。未过账来款、其他批次及未迁入的历史余额不在内。',10)
add('账务快照　{{BOOK_SHA}}',9)
doc.core_properties.title='分户收款对账单'
doc.save(root/'app/statement.docx')
