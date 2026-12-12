"""One approved call, one legal interest and one document revision per packet."""
import base64,json,re,zipfile
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
from io import BytesIO
from core import clean,encode,Error,require,uid,now,digest,audit,one,many
from flow import find
from ledger import append,excel,postings

BASE=Path(__file__).parent
NUMERIC={'CARRY_HELD','ENTITLEMENT','GROSS','PRINCIPAL','PREFERRED','CARRY','CARRY_IN','INVESTMENT','FEE','TOTAL','RECEIVED','OUTSTANDING','COMMIT'}
def source(db,f,p):
    a=find(db,f,p['capital'])
    if a['kind']=='op':
        v=a['payload']
        require(v['type']=='distribution' and a['status']=='approved' and not p.get('cutoff') and
            one(db,'select 1 from postings where item=? and fund=?',a['id'],f),'Only posted distributions / 仅限已过账分配',409)
        r=next((r for r in v['rows'] if r['interest']==p['interest'] and r['due']>0),None)
        require(r,'No distribution for this agreement / 本批次无该户分配')
        data=dict(FUND=one(db,'select name from funds where id=?',f)['name'],NAME=r['name'],CODE=r['code'],NUMBER=a['number'],
            PERIOD=v['day'][:7],DUE=v['day'],VERSION='R'+str(a['version']),GROSS=r['gross'],PRINCIPAL=r['principal'],
            PREFERRED=r['preferred'],CARRY=r['carry'],CARRY_IN=r['carryIn'],TOTAL=r['due'])
        if r.get('carryHeld'):
            data.update(CARRY_HELD=r['carryHeld'],ENTITLEMENT=r['due'],TOTAL=r['due']-r['carryHeld'])
        return data,digest(encode([f,a['id'],r['interest'],data,v['signature']]).encode())
    require(a['kind']=='capital' and a['status']=='approved','只可选已核准的缴款批次',409)
    x=a['payload']
    r=next((r for r in x['rows'] if r['interest']==p['interest']),None)
    require(r and r['due']>0,'请选择该批次有应缴金额的合同')
    end=p.get('cutoff','')
    data=dict(FUND=one(db,'select name from funds where id=?',f)['name'],NAME=r['name'],CODE=r['code'],NUMBER=x['number'],
        PERIOD=x['quarter'],DUE=x['due'],VERSION='R'+str(a['version']),COMMIT=r['commit'],INVESTMENT=r['investment'],
        FEE=r['fee'],TOTAL=r['due'])
    if end:
        stamp=one(db,'select signature from periods where fund=? and cutoff=?',f,end)
        require(stamp,'未找到当前基金已锁定的账期',409)
        net=sum((-1 if e.get('original') else 1)*e['amount'] for e in postings(db,f,end)
            if e.get('capital')==a['id'] and e.get('interest')==r['interest'])
        data.update(ASOF=end,RECEIVED=net,OUTSTANDING=r['due']-net,BOOK_SHA=stamp['signature'])
    key=digest(encode([f,a['id'],r['interest'],data]).encode())
    return data,key

def sheet(data,key,email=''):
    from openpyxl import Workbook
    from afs_engine import HEADERS
    from openpyxl.styles import PatternFill
    wb=Workbook()
    ws=wb.active
    ws.title='AFS_Output'
    append(ws,['FundHarbor · 分户字段',key,data['PERIOD']])
    append(ws,['在 D 列填写 EMAIL，核对其他字段。可新增 EXTRA. 开头的大写字段，并在 H 列写明依据。'])
    append(ws,['货币单位为人民币元。保留首行与各字段 ID，金额最多两位小数。公式需有已计算结果。'])
    append(ws,['在 Word 中用双大括号引用字段，例如 {{NAME}}。'])
    append(ws,list(HEADERS))
    for k,v in {**data,'EMAIL':email}.items():
        append(ws,[k,data['CODE'],k,v/100 if k in NUMERIC else v,None,'合同 / '+data['NUMBER'] if k!='EMAIL' else '经办填入',
                '系统校验' if k!='EMAIL' else '必填',None])
        if k in NUMERIC:ws.cell(ws.max_row,4).number_format='#,##0.00'
    raw=excel(wb)
    ws.freeze_panes='D6'
    ws.column_dimensions['A'].width=29
    ws.column_dimensions['D'].width=46
    for c in ws[5]:
        c.fill=PatternFill('solid',fgColor='DFE8E4')
    ws.cell(ws.max_row,4).fill=PatternFill('solid',fgColor='FDE0C2')
    output=BytesIO()
    wb.save(output)
    return output.getvalue()

def safe_zip(path,isword):
    from lxml import etree as et
    with zipfile.ZipFile(path) as z:
        names=z.namelist()
        require(len(names)<800 and len(set(names))==len(names) and sum(i.file_size for i in z.infolist())<=40000000,'文档包过大或含重复项')
        require(('word/document.xml' if isword else 'xl/workbook.xml') in names,'请上传标准 DOCX 和 XLSX 文件')
        for name in names:
            n=name.lower()
            require(not any(x in n for x in ('vbaproject','activex','embeddings/','externallinks/','../','altchunk','comments','customui/')) and not n.endswith(('.bin','.exe','.vbs')),'请移除宏、外链、批注及嵌入对象')
            if not n.endswith(('.rels','.xml')):continue
            buf=z.read(name)
            require(b'<!DOCTYPE' not in buf.upper(),'不支持外部实体')
            tree=et.fromstring(buf,parser=et.XMLParser(resolve_entities=False,no_network=True))
            if n.endswith('.rels'):
                for rel in tree:
                    target=rel.get('Target','')
                    require(rel.get('TargetMode','').lower()!='external' and ':' not in target and not target.startswith(('//','\\')),'模板含外部链接，请转为纯文本并嵌入图片')
            if isword and n.startswith('word/'):
                require(not tree.xpath("//*[local-name()='del' or local-name()='ins' or local-name()='altChunk' or local-name()='mailMerge' or local-name()='object']"),'Word 含修订、外接合并源或对象，请接受修订后另存')
                for el in tree.xpath("//*[local-name()='instrText' or local-name()='fldSimple']"):
                    code=el.text or next((v for k,v in el.attrib.items() if k.endswith('}instr')),'')
                    require(re.fullmatch(r'\s*(PAGE|NUMPAGES)(\s+\\\*\s+MERGEFORMAT)?\s*',code,re.I),'仅支持页码域，请将 Word 域改为双大括号字段')
            if not isword and n.startswith('xl/worksheets/'):
                require(len(tree.findall('.//{*}row'))<1500,'底稿请保留字段与必要的取数页')
    return True

def recipient(address):
    require(isinstance(address,str) and len(address)<=254 and address.count('@')==1,'EMAIL 请填写单一有效邮箱')
    local,domain=address.split('@')
    labels=domain.split('.')
    require(len(local)<=64 and re.fullmatch(r'[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*',local)
            and len(labels)>=2 and len(domain)<=253 and all(
                re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?',x) for x in labels),
            'EMAIL 请填写单一有效邮箱')

def read_sheet(path,expected,key):
    from afs_engine import load_input
    from openpyxl import load_workbook
    wb=load_workbook(path,read_only=True,data_only=True,keep_links=False)
    specs=[]
    seen=set()
    locations={}
    try:
        require('AFS_Output' in wb,'缺少 AFS_Output 工作表')
        ws=wb['AFS_Output']
        require(ws.max_row and ws.max_row<=650 and ws.max_column<=50,'请使用本批次下载的分户底稿，最多 650 行')
        require(ws['B1'].value==key and ws['C1'].value==expected['PERIOD'],'基金、批次、合同或账务快照不匹配')
        for i,row in enumerate(ws.iter_rows(min_row=6,max_col=8),6):
            k=row[0].value
            cell=row[3]
            if not k and cell.value is None:continue
            require(type(k) is str and (k in expected or k=='EMAIL' or re.fullmatch('EXTRA[.][A-Z][A-Z0-9_]{0,39}',k)),f'A{i} 字段未定义，请使用 EXTRA. 前缀')
            require(k not in seen,f'A{i} 重复字段 {k}')
            seen.add(k)
            locations[k]='AFS_Output!D'+str(i)
            require(cell.data_type!='e' and cell.value is not None and str(cell.value).strip(),f'{k} · D{i} 缺值、公式报错或无计算缓存')
            numeric=k in NUMERIC
            if k in expected:
                ok=(type(cell.value) in (int,float) and Decimal(str(cell.value))*100==expected[k]) if numeric else str(cell.value)==expected[k]
                require(ok,f'{k} · D{i} 与核准数据不一致，请重新取数')
            else:
                require(len(str(cell.value))<=1200 and not re.search(r'[{}\x00-\x1f]',str(cell.value)),f'{k} 的值过长或包含无效字符')
            specs.append(dict(id=k,kind='number' if numeric else 'text',places=2,grouping=True,
                initial='需复核' if k.startswith('EXTRA.') else '核准',reference=''))
        missing=(set(expected)|{'EMAIL'})-seen
        require(not missing,'缺少字段 '+'、'.join(sorted(missing)))
    finally:wb.close()
    vals,issues,details=load_input(path,dict(id=key,period=expected['PERIOD'],fields=specs))
    require(not issues,' / '.join(x['field']+' '+x['location']+' '+x['reason'] for x in issues[:4]))
    require(not details,'分户底稿请勿增加 SOI 数据')
    email=vals['EMAIL']
    recipient(email)
    return vals,locations

def assemble(db,f,user,p,data,key):
    from template_word import scan_template,fill_template,report_parts,text,w
    from docmailer import build_field_map,render_with_fields
    end=p.get('cutoff','')
    def decode(field):
        b=base64.b64decode(p[field],validate=True)
        require(0<len(b)<=5000000,'单个文件上限 5 MB')
        return b
    xlsx=decode('excel')
    tpl=decode('template') if p.get('template') else (BASE/('distribution_held.docx' if 'CARRY_HELD' in data else 'distribution.docx' if 'GROSS' in data else 'statement.docx' if end else 'notice.docx')).read_bytes()
    with TemporaryDirectory() as temp:
        src=Path(temp)/'input.docx'
        sheetfile=Path(temp)/'input.xlsx'
        out=Path(temp)/'out.docx'
        src.write_bytes(tpl)
        sheetfile.write_bytes(xlsx)
        safe_zip(src,True)
        safe_zip(sheetfile,False)
        values,locations=read_sheet(sheetfile,data,key)
        mapping=build_field_map({'fields':values,'name':values['NAME']})
        values['INTRO']=render_with_fields('请核对 {{FUND}} {{PERIOD}} 批次的缴款明细，本次合计人民币 {{TOTAL}} 元。',mapping)
        if 'GROSS' in data:values['INTRO']='本次核准分配明细如下，实际付款以银行回单为准。'
        tags=scan_template(src)
        must={'FUND','NAME','CODE','NUMBER','TOTAL'}|({'ASOF','RECEIVED','OUTSTANDING'} if end else {'DUE'})
        if 'CARRY_HELD' in data:must.update(('CARRY_HELD','ENTITLEMENT'))
        require(not must-set(tags),'模板缺少必填字段 '+'、'.join(sorted(must-set(tags))))
        require(not set(tags)-set(values),'未知模板字段 '+'、'.join(sorted(set(tags)-set(values))))
        fill_template(src,out,values)
        content='\n'.join(text(para) for part in report_parts(out).values() for para in part.iter(w('p')))
        require('{{' not in content and '}}' not in content and all(values[k] in content for k in must),'生成结果未通过字段回读')
        word=out.read_bytes()
    purpose='收益分配通知' if 'GROSS' in data else '收款对账单' if end else '缴款通知'
    def mailfield(field,default,maxlen):
        val=p.get(field) or default
        require(isinstance(val,str) and len(val)<=maxlen,'邮件模板过长')
        val=render_with_fields(val,mapping)
        require(not re.search(r'\{\{|\}\}|\?[A-Za-z0-9_.]+\?|\x00',val),'邮件有未匹配字段')
        return val
    subject=mailfield('subject','{{FUND}} · '+purpose+' {{NUMBER}} · {{CODE}}',160)
    require('\r' not in subject and '\n' not in subject and subject.strip() and len(subject)<=240,'请检查主题')
    body=mailfield('body','{{NAME}}：\n\n附件为 {{FUND}} 的'+purpose+'，批次 {{NUMBER}}，请查收并核对。\n\n谢谢。',4000)
    meta=dict(values=values,locations=locations,fields=list(tags),source=key,purpose=purpose,
        subject=subject,body=body,address=values['EMAIL'],wordHash=digest(word),templateHash=digest(tpl),excelHash=digest(xlsx))
    from delivery import mail_options
    meta.update(mail_options(p,values['EMAIL']))
    args=(f,p['capital'],p['interest'],end)
    old=one(db,'select * from packets where fund=? and capital=? and interest=? and cutoff=? order by rev desc limit 1',*args)
    require(not old or old['draft'] not in ('creating','unknown'),'上一份草稿状态不明，请先人工核对',409)
    require(p.get('previous')==(old['id'] if old else None),'当前文件已有新版本，请刷新并核对后再替换',409)
    rev=old['rev']+1 if old else 1
    if old:
        db.execute("update packets set status='superseded' where id=?",(old['id'],))
    i=uid()
    db.execute('''insert into packets(id,fund,capital,interest,cutoff,rev,maker,created,status,note,meta,template,workbook,word)
        values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',(i,*args,rev,user['id'],now(),'prepared','',encode(meta),tpl,xlsx,word))
    audit(db,user['id'],'底稿校验与合并',data['NUMBER'],f,data['CODE']+f' R{rev} '+digest(word))
    return dict(id=i,status='prepared',rev=rev)

def overview(db,f,role):
    if role=='read':return []
    rows=many(db,'''select b.id,b.capital,b.interest,b.cutoff,b.rev,b.maker,b.created,b.status,b.note,b.meta,b.draft,
      b.pdfhash,u.name author,r.name checker from packets b join users u on b.maker=u.id left join users r on b.reviewer=r.id
      where b.fund=? and (?!='ir' or b.status='approved') order by b.rowid desc''',f,role)
    for r in rows:r['meta']=json.loads(r['meta'])
    if role in ('ir','review'):
        import draft_review
        draft_review.overview(db,f,rows)
    return rows
def idle(db,ident):
    import time
    require(not one(db,'select 1 from render_leases where packet=? and expires>?',ident,int(time.time())),
            'Conversion in progress / 此文件正在转档，请稍后刷新',409)

def render(db,user,f,b,p,meta,ref,convert):
    """Reserve across COM without keeping a write transaction open. The Office worker times out in 90 s."""
    import time,team
    from core import identity
    from print_local import verify
    key=b['id']
    owner=uid()
    idle(db,key)
    db.execute('insert or replace into render_leases values(?,?,?)',(key,owner,int(time.time())+300))
    db.commit()
    try:
        pdf=convert(b['word'])
        meta['pages']=verify(pdf,meta['values'],b['cutoff'])
        db.execute('begin immediate')
        require(one(db,'select 1 from render_leases where packet=? and owner=?',key,owner),
                'Conversion expired / 转档已超时，请重新检查',409)
        actor=user['id']
        require(identity(db,p['_session'])['id']==actor,'身份已变更',403)
        g=one(db,'select role from grants where user=? and fund=?',actor,f)
        require(g,'基金授权已失效',403)
        ctx=team.actor(db,f,g['role'],user,'convert',p)
        require(ctx['role']=='prepare','经办权限已失效',403)
        team.permit(ctx,'delivery')
        _,original=source(db,f,dict(b))
        require(original==meta['source'],'底稿已变化，请重新制稿',409)
        sha=digest(pdf)
        changed=db.execute("update packets set pdf=?,pdfhash=?,meta=?,status='pending' where id=? and status='prepared'",(pdf,sha,encode(meta),key))
        require(changed.rowcount==1,'版本已更新，转换结果未写入',409)
        audit(db,actor,'Word 转 PDF',ref,f,sha)
        db.execute('delete from render_leases where packet=? and owner=?',(key,owner))
        return {'status':'pending','hash':sha}
    except Exception:
        db.rollback()
        db.execute('delete from render_leases where packet=? and owner=?',(key,owner))
        raise

def handle(db,user,role,f,path,p):
    require(role in ('prepare','review','ir'),'没有文档权限',403)
    actor=user['id']
    if path in ('sheet','template','assemble'):
        require(role=='prepare','仅经办岗可以制稿',403)
        data,key=source(db,f,p)
        if path=='sheet':return sheet(data,key),'Input-'+key[:10]+'.xlsx'
        if path=='template':
            name='distribution_held.docx' if 'CARRY_HELD' in data else 'distribution.docx' if 'GROSS' in data else 'statement.docx' if p.get('cutoff') else 'notice.docx'
            return (BASE/name).read_bytes(),name
        try:return assemble(db,f,user,p,data,key)
        except Error:raise
        except (ValueError,zipfile.BadZipFile) as ex:raise Error(422,str(ex)[:250])
        except Exception:raise Error(422,'无法读取文件，请核对底稿、模板和字段格式')
    b=one(db,'select * from packets where fund=? and id=?',f,p['id'])
    require(b,'未找到文件',404)
    meta=json.loads(b['meta'])
    v=meta['values']
    require(b['status']!='superseded','该版本已被替代，请使用最新文件',409)
    _,key=source(db,f,dict(b))
    require(key==meta['source'] and digest(b['word'])==meta['wordHash'],'底稿已变化，请重新制稿',409)
    ref=v['NUMBER']+' / '+v['CODE']+' R'+str(b['rev'])
    slug='FH-'+b['id'][:10]+'-R'+str(b['rev'])
    if path in ('outlook','sign') or (path=='artifact' and p.get('format')=='eml'):
        if path!='sign' or p.get('accept'):
            from delivery import mail_options
            recipient(meta['address'])
            mail_options(meta,meta['address'])
            require(meta['address']==v['EMAIL'],'Address mismatch / 收件地址与底稿不一致',409)
    if path in ('draft_check','draft_decision'):
        import draft_review
        return draft_review.review(db,user,role,f,path,p,b)
    if path=='artifact':
        fmt=p['format']
        require(role!='ir' or b['status']=='approved' and fmt in ('pdf','eml'),'请先完成定稿复核，分发岗仅可提取核准 PDF 和邮件',403)
        if fmt in ('pdf','eml') and b['status']=='approved':
            require(b['pdf'] and b['pdfhash']==digest(b['pdf']),'Attachment changed / 核准附件已变更',409)
        if fmt=='eml':
            require(role=='ir' and b['status']=='approved','仅分发岗可取已核准草稿',403)
            require(b['draft']!='manual_absent','Create a new revision / 请另行制稿并重新核准',409)
            from office import draft_bytes
            body=draft_bytes(meta,b['pdf'],slug)
            filename=slug+'.eml'
        else:
            require(fmt in ('word','template','workbook','pdf') and b[fmt],'该文件尚未生成',409)
            body=b[fmt]
            filename=slug+{'word':'.docx','template':'-template.docx','workbook':'.xlsx','pdf':'.pdf'}[fmt]
        audit(db,actor,'提取 '+fmt,ref,f,digest(body))
        return body,filename
    if path=='sign':
        require(role=='review' and actor!=b['maker'],'必须由独立复核岗确认',403)
        require(b['status']=='pending' and b['pdfhash'] and p.get('hash')==b['pdfhash']==digest(b['pdf']),'仅可复核当前已转换的 PDF',409)
        require(type(p['accept']) is bool,'复核结果无效')
        status='approved' if p['accept'] else 'returned'
        note='' if p['accept'] else clean(p['note'],'退回原因',200)
        db.execute('update packets set reviewer=?,status=?,note=? where id=?',(actor,status,note,b['id']))
        audit(db,actor,'核准定稿' if p['accept'] else '退回定稿',ref,f,note or b['pdfhash'])
        return {'status':status}
    if path=='convert':
        require(role=='prepare' and actor==b['maker'],'只有原经办可提交本版转档',403)
        require(b['status']=='prepared','该版本已转档或退回',409)
        engine=p.get('engine','word')
        require(engine in ('word','local'),'请选择排版方式')
        if engine=='word':
            from office import convert
        else:
            from print_local import convert
        meta['renderer']=engine
        return render(db,user,f,b,p,meta,ref,convert)
    if path=='outlook':
        require(role=='ir','仅分发岗可以创建 Outlook 草稿',403)
        require(b['status']=='approved' and p.get('hash')==b['pdfhash']==digest(b['pdf']),'须核对当前核准版本',409)
        require(not p['_demo'],'样例库仅支持下载 EML，不写邮箱',403)
        require(p.get('recipient')==meta['address'] and p.get('confirmed') is True,'请核对收件地址与附件')
        require(b['draft'] in ('','failed'),'已保存或保存结果不明，请查看草稿箱，不可重复创建',409)
        from office import outlook
        import time
        db.execute('insert or replace into draft_inflight values(?,?)',(b['id'],int(time.time())))
        db.execute("update packets set draft='creating' where id=?",(b['id'],))
        audit(db,actor,'请求创建草稿',ref,f,b['pdfhash'])
        db.commit()
        try:
            result=outlook(meta,b['pdf'],slug)
        except OSError:
            # Never invite a retry when the worker's save boundary is unknown.
            result='unknown'
        db.execute('begin immediate')
        db.execute('delete from draft_inflight where packet=?',(b['id'],))
        changed=db.execute("update packets set draft=? where id=? and draft='creating'",(result,b['id']))
        require(changed.rowcount==1,'Status changed / 草稿状态已人工更新',409)
        audit(db,actor,'草稿保存回读',ref,f,result)
        return {'draft':result}
    raise Error(404,'未知的文档操作')

