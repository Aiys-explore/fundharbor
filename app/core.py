import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from datetime import datetime
from pathlib import Path

class Error(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status=status

def require(condition, message, status=422):
    if not condition:
        raise Error(status, message)

def clean(s, label='内容', size=80):
    require(isinstance(s,str) and 0<len(s.strip())<=size and
            not re.search(r'[\x00-\x1f\x7f{}]',s),label+'为空、过长或含控制字符')
    return s.strip()

def now():
    return datetime.now().astimezone().isoformat(timespec='seconds')

def encode(a):
    return json.dumps(a,ensure_ascii=False,separators=(',',':'),sort_keys=True)

def digest(b):
    return hashlib.sha256(b).hexdigest()

def uid():
    return secrets.token_hex(12)

def hashpw(password,salt):
    return hashlib.scrypt(password.encode(),salt=bytes.fromhex(salt),n=32768,r=8,p=1,maxmem=100000000).hex()

def connect(path):
    db=sqlite3.connect(path,timeout=10,isolation_level=None)
    db.row_factory=sqlite3.Row
    db.execute('pragma foreign_keys=on')
    return db

def one(db,sql,*args):
    return db.execute(sql,args).fetchone()

def many(db,sql,*args):
    return [dict(row) for row in db.execute(sql,args)]

def init(db):
    db.executescript(Path(__file__).with_name('schema.sql').read_text('utf8'))
    import bank_match,signing,vehicles
    bank_match.install(db)
    signing.install(db)
    vehicles.install(db)
    import consolidation
    consolidation.install(db)

def account(db,user,password,admin=0):
    user=clean(user,'用户名',32)
    require(isinstance(password,str) and 12<=len(password)<=128,'密码应为 12–128 位')
    salt=secrets.token_hex(16)
    db.execute('insert into users(id,name,salt,pw,admin) values(?,?,?,?,?)',
               (uid(),user,salt,hashpw(password,salt),admin))

def audit(db,actor,action,ref='',fund='',note=''):
    db.execute('insert into audit(dt,actor,action,ref,fund,note) values(?,?,?,?,?,?)',
               (now(),actor,action,ref,fund,note))

def identity(db,token):
    u=one(db,'select u.* from users u join sessions s on u.id=s.user where s.token=? and s.expires>? and u.active=1',digest(token.encode()),int(time.time()))
    require(u,'会话已失效，请重新登录',401)
    return u

def auth(db,path,p,token,key,demo=False):
    org=one(db,'select name from organization')
    if path=='setup':
        require(not org,'已初始化',409)
        require(p.get('key')==key and key,'请使用启动器打开初始化页',403)
        db.execute('insert into organization(name) values(?)',(clean(p.get('org'),'机构名称'),))
        account(db,p.get('user'),p.get('password'),1)
    if path in ('login','setup','training'):
        if path=='training':
            require(demo and key and key==p.get('key'),'请用样例启动器打开',403)
            require(p.get('user') in ('管理05','经办01','复核02','分发03','只读04'),'仅限内置演示用户',403)
        user=clean(p.get('user'),'账号',32)
        pw=p.get('password')
        require(isinstance(pw,str) and len(pw)<=128,'密码无效')
        row=one(db,'select * from users where name=?',user)
        t=int(time.time())
        require(not row or row['blocked']<=t,'登录失败次数过多，请一分钟后重试',429)
        correct=hmac.compare_digest(hashpw(pw,row['salt'] if row else '00'*16),row['pw'] if row else '0'*128)
        if not row or (path!='training' and not correct) or not row['active']:
            if row:
                fails=row['fails']+1
                db.execute('update users set fails=?, blocked=? where id=?',(fails%5,t+60 if fails>=5 else 0,row['id']))
                audit(db,row['id'],'登录未通过')
                db.commit()
            raise Error(401,'账号或密码不正确，或账号已停用')
        db.execute('update users set fails=0, blocked=0 where id=?',(row['id'],))
        db.execute('delete from sessions where token=? or expires<=?',(digest(token.encode()),t))
        token=secrets.token_urlsafe(32)
        db.execute('insert into sessions values(?,?,?)',(digest(token.encode()),row['id'],t+28800))
        audit(db,row['id'],'登录')
    if path=='logout':
        db.execute('delete from sessions where token=?',(digest(token.encode()),))
        return {},''
    u=identity(db,token)
    result={'org':one(db,'select name from organization')['name'],'user':u['name'],'admin':bool(u['admin']),'id':u['id']}
    return result,token

