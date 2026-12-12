"""Build the neutral DOCX hand-off template at development time."""
from pathlib import Path
from docx import Document
from docx.shared import Pt, RGBColor, Mm
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
doc=Document()
sec=doc.sections[0]
sec.page_width=Mm(210)
sec.page_height=Mm(297)
sec.left_margin=sec.right_margin=Mm(26)
sec.top_margin=sec.bottom_margin=Mm(24)
def line(p,s,size=11,color='20221F',bold=False,after=9):
    r=p.add_run(s)
    r.font.name='Calibri'
    r.font.size=Pt(size)
    r.font.bold=bold
    r.font.color.rgb=RGBColor.from_string(color)
    r._element.get_or_add_rPr().rFonts.set(qn('w:eastAsia'),'Microsoft YaHei')
    p.paragraph_format.space_after=Pt(after)
    p.paragraph_format.line_spacing=1.27
def text(*a,**kw):line(doc.add_paragraph(),*a,**kw)
line(sec.header.paragraphs[0],'{{FUND}}',10,'626A63')
text('DISTRIBUTION    /    {{NUMBER}}',11,'B54422',True)
text('收益分配通知 · 核对稿',24,bold=True,after=18)
text('致 {{NAME}}',13,bold=True)
text('{{INTRO}}',after=16)
table=doc.add_table(rows=0,cols=2)
for i,(k,v) in enumerate([('分配项目','金额（人民币元）'),('毛权益','{{GROSS}}'),('其中返还本金','{{PRINCIPAL}}'),('其中优先回报','{{PREFERRED}}'),('扣除业绩报酬','{{CARRY}}'),('转入业绩报酬','{{CARRY_IN}}'),('本次应付净额','{{TOTAL}}')]):
    for j,(cell,content) in enumerate(zip(table.add_row().cells,(k,v))):
        p=cell.paragraphs[0]
        p.alignment=2 if j else 0
        p.paragraph_format.space_before=Pt(8)
        line(p,content,11,'FFFFFF' if i==0 else '20221F',i in (0,6),8)
        bg=OxmlElement('w:shd')
        bg.set(qn('w:fill'),['26322E','F4F5F2','F4F5F2','F4F5F2','F4F5F2','F4F5F2','FBEDE5'][i])
        cell._tc.get_or_add_tcPr().append(bg)
text('',6)
text('分配决议日　{{DUE}}',bold=True)
text('投资关系　{{CODE}}　　批次版本　{{VERSION}}')
text('本文件用于逐户核对。收款账户、付款安排及对外通知需另行核准。',10,'626A63')
line(sec.footer.paragraphs[0],'内部核对稿    /    不作为付款指令',9,'9D442A')
doc.core_properties.author='FundHarbor'
doc.core_properties.title='收益分配通知核对稿'
doc.core_properties.comments=''
doc.save(Path(__file__).resolve().parents[1]/'app'/'distribution.docx')
