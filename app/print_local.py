"""Text-and-table PDF layout for simple approved letters; no Word or network needed."""
from pathlib import Path
import html
from tempfile import TemporaryDirectory
from core import require
from template_word import report_parts,w

CSS="""@page{size:A4;margin:24mm 24mm 22mm}
body{margin:0;color:#202622;font:11.5pt/1.72 'Microsoft YaHei',sans-serif;font-variant-numeric:tabular-nums;-webkit-print-color-adjust:exact}
header{padding-bottom:13px;border-bottom:1px solid #39453e;font-weight:600;margin-bottom:32px}
footer{margin-top:36px;border-top:1px solid #c9cecb;color:#96482b;padding-top:12px;font-size:9pt}
p{white-space:pre-wrap;overflow-wrap:anywhere;margin:11pt 0;orphans:2;widows:2}p:first-child{color:#ab431c;font-size:10pt}
table{width:100%;border-collapse:collapse;margin:26px 0;table-layout:fixed}td{padding:8pt 10pt;border-bottom:1px solid #d7dbd6}tr{break-inside:avoid}
td p{margin:0!important;font-size:11pt!important;color:inherit!important}td+td{text-align:right}
tr:first-child{background:#27352f;color:white}tr:last-child{background:#fbede4;font-weight:bold}
"""
def paragraph(n):
    chunks=[]
    for el in n.iter():
        if el.tag==w('t'):chunks.append(el.text or '')
        if el.tag==w('tab'):chunks.append('    ')
        if el.tag==w('br'):chunks.append('\n')
    txt=html.escape(''.join(chunks))
    size=n.find('.//'+w('sz'))
    pt=min(25,max(9,int(size.get(w('val'),'22'))/2)) if size is not None else 11
    bold=600 if n.find('.//'+w('b')) is not None else 400
    return f'<p style="font-size:{pt}pt;font-weight:{bold}">'+txt+'</p>' if txt.strip() else ''

def section(node):
    body=[]
    for el in node:
        if el.tag==w('p'):body.append(paragraph(el))
        elif el.tag==w('tbl'):
            body.append('<table>')
            for row in el.findall(w('tr')):
                body.append('<tr>')
                for c in row.findall(w('tc')):
                    body.append('<td>'+section(c)+'</td>')
                body.append('</tr>')
            body.append('</table>')
    return ''.join(body)

def render(path):
    parts=report_parts(path)
    require(len(parts)<=3,'多页眉、附注请使用 Word 原版转档')
    for k,n in parts.items():
        require(k.startswith(('word/document','word/header','word/footer')),'附注模板请使用 Word 原版转档')
        for tag in ('drawing','pict','txbxContent','gridSpan','vMerge','fldChar','fldSimple','sdt','sym','numPr','vanish'):
            require(n.find('.//'+w(tag)) is None,'模板含图片、域或复杂格式，请用 Word 原版转档')
    doc=parts['word/document.xml']
    require(len(list(doc.iter(w('sectPr'))))<=1,'多节模板请使用 Word 原版转档')
    header=''.join(section(v) for k,v in parts.items() if '/header' in k)
    footer=''.join(section(v) for k,v in parts.items() if '/footer' in k)
    main=section(doc.find(w('body')))
    require(main,'没有可打印内容')
    css=CSS
    if main.count('<tr>')>=9:
        css+='body{line-height:1.45} header{margin-bottom:18px} footer{margin-top:18px} p{margin:7pt 0} table{margin:15px 0} td{padding:5pt 9pt}'
    return """<!DOCTYPE html><html lang="zh"><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>"""+css+'</style><body><header>'+header+'</header><main>'+main+'</main><footer>'+footer+'</footer></body></html>'

from io import BytesIO
from threading import Lock
engine=Lock()

def convert(word):
    with engine,TemporaryDirectory() as temp:
        import pymupdf as fitz
        file=Path(temp)/'letter.docx'
        file.write_bytes(word)
        story=fitz.Story(html=render(file),em=11)
        output=BytesIO()
        writer=fitz.DocumentWriter(output)
        page=fitz.paper_rect('a4')
        frame=fitz.Rect(62,56,page.width-62,page.height-56)
        for _ in range(50):
            device=writer.begin_page(page)
            more,_=story.place(frame)
            story.draw(device)
            writer.end_page()
            if not more:break
        writer.close()
        require(not more,'文档超过 50 页或版面无法容纳，请核对模板')
        return output.getvalue()

def verify(data,values,end):
    import pymupdf as fitz
    with engine,fitz.open(stream=data,filetype='pdf') as pdf:
        require(0<pdf.page_count<=50,'请核对 PDF 页数')
        compact=lambda s:''.join(s.split())
        content=compact(''.join(page.get_text() for page in pdf))
        for key in (['NAME','CODE','TOTAL','FUND','NUMBER']+(['ENTITLEMENT','CARRY_HELD'] if 'CARRY_HELD' in values else [])+(['RECEIVED','OUTSTANDING','ASOF'] if end else ['DUE'])):
            require(compact(values[key]) in content,'PDF 回读不一致，请检查模板字段 '+key,409)
        require('{{' not in content and '}}' not in content,'PDF 仍有未填字段',409)
        return pdf.page_count

