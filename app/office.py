"""Local Office bridge. Fixed commands; all variable data stays in the private job directory."""
from pathlib import Path
from contextlib import contextmanager
from email.message import EmailMessage
from email.policy import SMTP
import os,subprocess,json
from core import require,Error

import sys
import secrets,shutil

@contextmanager
def job_folder():
    # External desktop applications need the workspace's inherited Windows permissions.
    base=Path(__file__).resolve().parents[1]
    path=base/('tmp-cx-'+secrets.token_hex(14))
    path.mkdir()
    try:yield path
    finally:
        if path.parent==base and not path.is_symlink() and not path.is_junction():
            shutil.rmtree(path,ignore_errors=True)
def execute(code,folder):
    worker=Path(__file__).resolve().with_name('launch.py')
    return subprocess.run([sys.executable,'-I','-S','-B',str(worker),'--'+code],cwd=folder,stdin=subprocess.DEVNULL,
        capture_output=True,timeout=90,creationflags=subprocess.CREATE_NO_WINDOW)

def convert(word):
    try:
        with job_folder() as temp:
            root=Path(temp)
            (root/'source.docx').write_bytes(word)
            run=execute('word',root)
            # Never echo Office output, which can contain private document paths.
            require(run.returncode!=73,'Word 临时存储不可用。请从 FundHarbor 启动脚本重新打开。若仍失败，请检查 Windows 临时目录权限。合并稿已保留。',409)
            file=root/'result.pdf'
            require(run.returncode==0 and file.is_file(),'Word 转换未完成，请检查桌面 Word 是否已激活、是否有弹窗，关闭后重试。',409)
            pdf=file.read_bytes()
            require(pdf.startswith(b'%PDF-') and b'%%EOF' in pdf[-1024:] and len(pdf)>1000,'未得到有效 PDF',409)
            return pdf
    except subprocess.TimeoutExpired:
        raise Error(409,'Word 转换超时，请检查桌面是否有 Word 提示，合并稿已保留')
    except OSError as e:
        raise Error(409,'无法访问本机转档目录，请核对权限。系统错误 '+str(e.errno))

def rich_body(value):
    from html import escape
    lines=escape(value).replace('\r\n','\n').replace('\r','\n').replace('\n','<br>')
    return ('<!doctype html><html><head><meta charset="utf-8"></head><body>'
            '<div style="font-family:Segoe UI,Microsoft YaHei,sans-serif;color:#223c42;'
            'border-top:3px solid #ca582a;padding:20px 10px;line-height:1.6">'+lines+'</div></body></html>')

def draft_bytes(meta,pdf,slug):
    mail=EmailMessage(policy=SMTP)
    mail['X-Unsent']='1'
    mail['To']=meta['address']
    if meta.get('cc'):mail['Cc']=', '.join(meta['cc'])
    if meta.get('bcc'):mail['Bcc']=', '.join(meta['bcc'])
    mail['Subject']=meta['subject']
    mail.set_content(meta['body'],charset='utf-8')
    if meta.get('style')=='letter':mail.add_alternative(rich_body(meta['body']),subtype='html',charset='utf-8')
    mail.add_attachment(pdf,maintype='application',subtype='pdf',filename=slug+'.pdf')
    return mail.as_bytes()

def outlook(meta,pdf,slug):
    started=False
    try:
        with job_folder() as temp:
            base=Path(temp)
            data={k:meta[k] for k in ('address','subject','body')}
            for key in ('cc','bcc'):
                if meta.get(key):data[key]=meta[key]
            if meta.get('style')=='letter':data['html']=rich_body(meta['body'])
            data['file']=slug+'.pdf'
            (base/data['file']).write_bytes(pdf)
            (base/'mail.json').write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')
            started=True
            try:
                result=execute('draft',base)
            except (OSError,subprocess.TimeoutExpired):
                result=None
            if result is not None and result.returncode==0:
                if (base/'saved').read_text('utf-8').strip() and (base/'readback.pdf').read_bytes()==pdf:
                    return 'saved'
                return 'unknown'
            # The worker writes intent immediately before Save. Never interpret
            # denied access to the marker or a lost job folder as proof of failure.
            try:
                (base/'intent').stat()
            except FileNotFoundError:
                (base/'mail.json').stat()
                return 'failed'
            return 'unknown'
    except (OSError,UnicodeError):
        return 'unknown' if started else 'failed'

