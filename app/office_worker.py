"""One Office job per process. Runs only for a requested conversion or confirmed draft."""
import ctypes,json,os,sys,gc
from pathlib import Path
dlls=Path(__file__).resolve().parents[1]/'runtime'/'DLLs'
handle=os.add_dll_directory(str(dlls))
loaded=[ctypes.WinDLL(str(dlls/n)) for n in ('pywintypes314.dll','pythoncom314.dll')]
import win32com.client as com

def check_storage():
    """Use the same implicit OLE scratch storage Word needs, deleted on release."""
    import pythoncom
    from win32com.storagecon import STGM_CREATE,STGM_DELETEONRELEASE,STGM_READWRITE,STGM_SHARE_EXCLUSIVE
    try:
        storage=pythoncom.StgCreateDocfile(None,STGM_DELETEONRELEASE|STGM_CREATE|STGM_READWRITE|STGM_SHARE_EXCLUSIVE,0)
        del storage
    except (OSError,pythoncom.com_error):
        raise SystemExit(73) from None

def word(folder):
    check_storage()
    w=com.DispatchEx('Word.Application')
    if w.Visible or w.Documents.Count:raise RuntimeError('Not an isolated Word instance')
    doc=None
    try:
        w.Visible=False
        w.DisplayAlerts=0
        w.AutomationSecurity=3
        target=folder/'source.docx'
        opened=w.Documents.Open(str(target),ReadOnly=True,AddToRecentFiles=False,ConfirmConversions=False)
        if Path(opened.FullName)!=target or not opened.ReadOnly:raise ValueError('Unexpected document')
        doc=opened
        doc.ExportAsFixedFormat(str(folder/'result.pdf'),17)
    finally:
        try:
            if doc is not None:doc.Close(0)
        finally:
            if not w.Visible and w.Documents.Count==0:w.Quit(0)
        doc=None
        w=None
        gc.collect()

def verified_recipients(mail,m):
    if not (m.get('cc') or m.get('bcc')):
        return (mail.Recipients.Count==1 and not mail.CC and not mail.BCC and
                m['address'] in (mail.To,mail.Recipients.Item(1).Address))
    expected={(1,m['address'].lower())}
    for k,typ in [('cc',2),('bcc',3)]:expected.update((typ,v.lower()) for v in m.get(k,[]))
    if mail.Recipients.Count!=len(expected):return False
    actual=set()
    for i in range(1,mail.Recipients.Count+1):
        contact=mail.Recipients.Item(i)
        actual.add((contact.Type,(contact.Address or contact.Name or '').strip().lower()))
    return actual==expected

def verified_text(mail,m):
    if m.get('html'):return mail.Body.split()==m['body'].split()
    return mail.Body.replace('\r','').rstrip()==m['body'].replace('\r','').rstrip()

def compose(mail,m,folder):
    mail.BodyFormat=2 if m.get('html') else 1
    mail.To=m['address']
    mail.Subject=m['subject']
    if m.get('cc'):mail.CC='; '.join(m['cc'])
    if m.get('bcc'):mail.BCC='; '.join(m['bcc'])
    if m.get('html'):mail.HTMLBody=m['html']
    else:mail.Body=m['body']
    mail.InternetCodepage=65001
    mail.Attachments.Add(str(folder/m['file']),1)
    if (mail.Attachments.Count!=1 or not verified_recipients(mail,m) or mail.To!=m['address']
        or mail.Subject!=m['subject'] or not verified_text(mail,m)):
        raise ValueError('Draft preflight mismatch')

def save(folder):
    m=json.loads((folder/'mail.json').read_text('utf8'))
    app=com.Dispatch('Outlook.Application')
    mail=app.CreateItem(0)
    compose(mail,m,folder)
    (folder/'intent').write_text('saving')
    mail.Save()
    read=app.Session.GetItemFromID(mail.EntryID,mail.Parent.StoreID)
    if (read.Sent or read.Subject!=m['subject'] or read.Attachments.Count!=1
        or not verified_recipients(read,m)
        or not verified_text(read,m)):
        raise ValueError('Draft readback mismatch')
    read.Attachments.Item(1).SaveAsFile(str(folder/'readback.pdf'))
    (folder/'saved').write_text(read.EntryID,encoding='utf8')

if __name__=='__main__':
    if len(sys.argv)==2 and sys.argv[1]=='word':word(Path.cwd())
    elif len(sys.argv)==2 and sys.argv[1]=='draft':save(Path.cwd())
    else:raise SystemExit(2)
