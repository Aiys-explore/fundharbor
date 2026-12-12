"""Extend the approved distribution layout. Keep the source document untouched."""
from copy import deepcopy
from pathlib import Path
from docx import Document
from docx.shared import Pt
from docx.table import _Row

APP=Path(__file__).resolve().parents[1]/'app'

def replace(p,content):
    run,*other=p.runs
    run.text=content
    for r in other:r.text=''

def main():
    doc=Document(APP/'distribution.docx')
    table=doc.tables[0]
    base,last=table.rows[-2:]
    for label,value in (('获配总额','{{ENTITLEMENT}}'),('其中合同留存','{{CARRY_HELD}}')):
        tr=deepcopy(base._tr)
        last._tr.addprevious(tr)
        row=_Row(tr,table)
        for c,v in zip(row.cells,[label,value]):replace(c.paragraphs[0],v)
    replace(last.cells[0].paragraphs[0],'决议日可付净额')
    replace(doc.paragraphs[-1],'留存部分达到合同约定日期后，须另行申请并经复核方可解付。可付金额不代表已付款，实际收付以银行回单为准。')
    for p in doc.paragraphs:
        p.paragraph_format.space_after=Pt(7)
    for row in table.rows:
        row._tr.get_or_add_trPr()
        for cell in row.cells:
            p=cell.paragraphs[0]
            p.paragraph_format.space_after=Pt(4)
            p.paragraph_format.space_before=Pt(4)
    doc.core_properties.title='FundHarbor · Carry retention'
    doc.save(APP/'distribution_held.docx')

if __name__=='__main__':main()
