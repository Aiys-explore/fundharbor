"""FundHarbor single-workspace local service. No external listener or updater."""
import argparse
import json
import secrets
import sqlite3
import sys
import webbrowser
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from core import Error,require,connect,init,one,auth,encode

ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'engines'))

class Local(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass
    def respond(self,status,data,content='application/json; charset=utf-8',cookie=None,filename=None):
        if not isinstance(data,bytes):
            data=encode(data).encode()
        self.send_response(status)
        self.send_header('Content-Type',content)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        if cookie is not None:
            self.send_header('Set-Cookie',self.server.sid+'='+cookie+'; Path=/api; HttpOnly; SameSite=Strict'+('' if cookie else '; Max-Age=0'))
        if filename:
            self.send_header('Content-Disposition','attachment; filename="'+filename+'"')
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        path=urlsplit(self.path).path
        if self.headers.get('Host')!=self.server.host:
            return self.respond(403,{})
        if path=='/api/status':
            db=connect(self.server.db)
            try:
                return self.respond(200,{'ready':bool(one(db,'select name from organization')),'demo':self.server.demo})
            finally: db.close()
        files={'/':('index.html','text/html; charset=utf-8'),'/ui.js':('ui.js','text/javascript; charset=utf-8'),'/ui.css':('ui.css','text/css; charset=utf-8')}
        if path.startswith('/je92/') and path[6:] in ('index.html','connect.js','connect.css','version.js','profiles.js','xlsx.js','engine.js','desk.js'):
            ext=path.rsplit('.',1)[-1]
            return self.respond(200,(ROOT/'engines'/path[1:]).read_bytes(),
                'text/'+{'js':'javascript','html':'html','css':'css'}[ext]+'; charset=utf-8')
        if path not in files:return self.respond(404,{})
        name,mime=files[path]
        self.respond(200,(ROOT/'static'/name).read_bytes(),mime)
    def do_POST(self):
        db=connect(self.server.db)
        try:
            require(self.headers.get('Host')==self.server.host and self.headers.get('Origin')=='http://'+self.server.host and self.headers.get('X-FundHarbor')=='1','请从本机启动页访问',403)
            require(self.headers.get_content_type()=='application/json' and self.path.startswith('/api/'),'请求格式不正确',400)
            length=int(self.headers.get('Content-Length',0))
            cap=500000
            if self.path in ('/api/group_preview','/api/group_submit'):cap=12000000
            if self.path=='/api/je_workspace':cap=96000000
            if self.path in ('/api/signing_submit','/api/equity_preview','/api/equity_book'):cap=15000000
            if self.path in ('/api/basis_preview','/api/basis_submit','/api/mark_preview','/api/mark_submit','/api/mark_excel'):cap=5000000
            if self.path in ('/api/assemble','/api/batch_start','/api/batch_plan','/api/bank_preview','/api/bank_submit','/api/bank_columns'):cap=15000000
            if self.path in ('/api/shadow_preview','/api/shadow_book','/api/shadow_mapping'):cap=144000000
            require(0<length<=cap,'请求过大或为空',413)
            body=json.loads(self.rfile.read(length))
            require(type(body) is dict,'参数错误',400)
            path=self.path[5:]
            cookies=SimpleCookie(self.headers.get('Cookie',''))
            token=cookies[self.server.sid].value if self.server.sid in cookies else ''
            db.execute('begin immediate')
            result,session=auth(db,path,body,token,self.server.key,self.server.demo)
            if path not in ('setup','login','logout','training','session'):
                if 'asUser' in body:
                    require(body['asUser']==result['id'],'身份已切换，请刷新页面',409)
                from business import dispatch
                body['_demo']=self.server.demo
                body['_session']=token
                if path in ('shadow_preview','shadow_book','shadow_mapping'):
                    # Do not hold the fund's write transaction while parsing copies or computing reports.
                    import core,team
                    user=result
                    def recheck(role):
                        db.execute('begin immediate')
                        who=core.identity(db,token)
                        require(who['id']==user['id'] and not who['admin'],'Session changed / 会话已变化',403)
                        f=body['fund']
                        row=core.one(db,'select role from grants where fund=? and user=?',f,who['id'])
                        require(row,'Grant removed / 基金授权已撤销',403)
                        ctx=team.actor(db,f,row['role'],who,path,body)
                        require(ctx['role']==role,'Role changed / 岗位已变化',403)
                        team.enforce(db,who,f,ctx,path,body)
                    body['_recheck']=recheck
                result=dispatch(db,result,path,body)
            db.commit()
            if isinstance(result,tuple):
                self.respond(200,result[0],'application/octet-stream',filename=result[1])
            else:
                self.respond(200,result,cookie=session if session!=token else None)
        except Error as e:self.respond(e.status,{'error':str(e)})
        except sqlite3.IntegrityError:self.respond(409,{'error':'编号、账号或来源重复，请刷新核对'})
        except (ValueError,TypeError,KeyError,ArithmeticError):self.respond(422,{'error':'输入格式错误，请核对字段与金额'})
        except Exception as e:
            print('Error:',type(e).__name__,file=sys.stderr)
            self.respond(500,{'error':'处理失败，未提交的修改已回滚'})
        finally:db.close()

def verify_je():
    from core import digest
    release=ROOT.parent
    pins=json.loads((release/'je-lock.json').read_text('utf8'))
    if pins['version']!='0.1.0092':
        raise RuntimeError('Unsupported JE engine')
    files={**pins['port'],**{k:v for k,v in pins['source'].items() if k.startswith('runtime/')}}
    for name,checksum in files.items():
        if digest((release/name).read_bytes())!=checksum:
            raise RuntimeError('JE integrity check failed / JE 组件校验失败 · '+name)
    for file in ('connect.js','connect.css'):
        if not (ROOT/'engines'/'je92'/file).stat().st_size:
            raise RuntimeError('Missing accounting workspace')

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--data',type=Path)
    ap.add_argument('--demo',action='store_true')
    ap.add_argument('--headless',action='store_true')
    ap.add_argument('--check',action='store_true')
    args=ap.parse_args()
    verify_je()
    if args.check:
        import lxml.etree,openpyxl,je0092,template_word,docmailer,pymupdf,office_worker
        import je_guard as je
        empty=je.migrate_database(dict(_ver=4,_rev=0,stores={}))
        je.replay_accounting(empty,{},dict(type='posting',scope=None,books=[]))
        for file in ('static/ui.js','static/ui.css','static/index.html','notice.docx','statement.docx','distribution.docx'):
            if (ROOT/file).stat().st_size==0: raise RuntimeError('Missing resources')
        db=connect(':memory:')
        init(db)
        if args.demo:
            import demo
            demo.setup(db)
        print('Checked '+('sample' if args.demo else 'blank'))
        db.close()
        return
    work=args.data or ROOT.parent/('demo-data' if args.demo else 'data')
    work.mkdir(exist_ok=True,parents=True)
    dbpath=work/('training.sqlite' if args.demo else 'workspace.sqlite')
    db=connect(dbpath)
    init(db)
    if args.demo:
        import demo
        demo.setup(db)
    key=secrets.token_urlsafe(32) if args.demo or not one(db,'select name from organization') else ''
    db.close()
    http=ThreadingHTTPServer(('127.0.0.1',0),Local)
    http.host='127.0.0.1:'+str(http.server_port)
    http.key=key
    http.sid='cx'+str(http.server_port)
    http.db=dbpath
    http.demo=args.demo
    address='http://'+http.host+('/#'+key if key else '/')
    print(address if args.headless else 'FundHarbor | Local '+('training' if args.demo else 'workspace')+' | '+address.split('#')[0],flush=True)
    if not args.headless:
        if not webbrowser.open(address):
            print('Open locally: '+address)
        print('Keep this window open. Press Ctrl+C to stop.')
    try:http.serve_forever()
    except KeyboardInterrupt:pass
    finally:http.server_close()

if __name__=='__main__':main()

