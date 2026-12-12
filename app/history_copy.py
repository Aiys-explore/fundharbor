"""Read the accounting stores of a closed JE snapshot entirely in RAM. Never attach to a live database."""
from contextlib import closing
import hashlib,json,math,sqlite3,zlib

STORES=('meta','flows','checkpoints','rules','coa','bank_accounts','fx','investments','vouchers','batches',
        'sources','books','batch_books','quality_rules','quality_runs','quality_issues')
MAX_BYTES=96*1024*1024
MAX_DECODED=300*1024*1024

def check(ok,reason='Invalid JE snapshot / JE 副本损坏或结构不支持'):
    if not ok: raise ValueError(reason)

def obj(pairs):
    result=dict(pairs)
    check(len(pairs)==len(result))
    return result

def finite(s):
    n=float(s)
    check(math.isfinite(n))
    return n

def unpack(raw,limit=32*1024*1024,meter=None):
    check(isinstance(raw,(bytes,str)) and 0<len(raw)<=limit)
    if isinstance(raw,bytes) and raw[:1]==b'x':
        ds=zlib.decompressobj()
        raw=ds.decompress(raw,limit+1)
        check(len(raw)<=limit and ds.eof and not ds.unused_data)
    if meter is not None:
        meter[0]+=len(raw)
        check(meter[0]<=MAX_DECODED)
    return json.loads(raw,object_pairs_hook=obj,parse_constant=finite,parse_float=finite)

def decode(content):
    check(isinstance(content,bytes) and 100<len(content)<=MAX_BYTES and content[:16]==b'SQLite format 3\x00')
    pagesize=int.from_bytes(content[16:18],'big')
    check(len(content)==(65536 if pagesize==1 else pagesize)*int.from_bytes(content[28:32],'big'),
          'Incomplete SQLite copy / 数据库不完整，请在关闭原程序后重新制作副本')
    try:
        with closing(sqlite3.connect(':memory:')) as con:
            con.deserialize(content)
            con.execute('PRAGMA trusted_schema=OFF')
            con.execute('PRAGMA query_only=1')
            con.setlimit(sqlite3.SQLITE_LIMIT_LENGTH,MAX_BYTES)
            con.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED,0)
            from time import monotonic
            start=monotonic()
            con.set_progress_handler(lambda: int(monotonic()-start>45),100000)
            tables={
                row[1] for row in con.execute('pragma table_list') if row[0]=='main' and row[2]=='table'}
            check('workspace' in tables)
            check(con.execute('pragma quick_check(1)').fetchone()==('ok',))
            fmt,header=con.execute('select format,header from workspace where singleton=1').fetchone()
            check(fmt in (1,2),'Unknown JE format / 仅接受历史格式 1 或 2 的账套副本')
            # No identity, authorization, session, audit or embedded document crosses this boundary.
            meter=[0]
            hdr=unpack(header,meter=meter)
            check(type(hdr.get('_rev')) is int and hdr['_rev']>=0 and type(hdr.get('_ver')) is int)
            names=hdr['stores']
            check(type(names) is list and {'books','meta','vouchers'}<=set(names)<=set(STORES))
            data={'_rev':hdr['_rev'],'_ver':hdr['_ver'],'stores':{k:[] for k in STORES}}
            s=data['stores']
            del hdr
            order=[]
            if fmt==1:
                check('ledger' in tables)
                for k,payload in con.execute('select store,payload from ledger order by store,ordinal'):
                    check(k in names)
                    if k.startswith('quality_'):continue
                    part=unpack(payload,meter=meter)
                    check(type(part) is list)
                    s[k].extend(part)
            else:
                check({'store_rows','fx_rates','security_master'}<=tables)
                for k,i,payload in con.execute('select store,ordinal,payload from store_rows order by store,ordinal'):
                    check(k in names)
                    if k.startswith('quality_'):continue
                    row=unpack(payload,meter=meter)
                    if k=='meta':order.append((i,row))
                    else:s[k].append(row)
                for payload, in con.execute('select payload from fx_rates order by ordinal'):
                    part=unpack(payload,meter=meter)
                    if type(part) is list:order.extend(part)
                    else:order.append((part.get('_ord',0),part))
                for i,payload in con.execute('select ordinal,payload from security_master order by ordinal'):
                    order.append((i,unpack(payload,meter=meter)))
                s['meta']=[item for _,item in sorted(order,key=lambda a:a[0])]
            check(0<len(s['books'])<=500 and sum(map(len,s.values()))<=400000)
            ids={b['id'] for b in s['books']}
            check(len(ids)==len(s['books']) and all(type(x) in (str,int) and x for x in ids))
            for name,rows in s.items():
                for row in rows:
                    check(type(row) is dict)
                    row.pop('_trace',None)
                    if name=='sources':row.pop('content_b64',None)
                    if name in ('vouchers','flows','coa','checkpoints','bank_accounts') or (
                         name=='meta' and row.get('key') in ('inv.event','inv.journal','historical_opening_tb')):
                        check(row.get('book_id') in ids,'Unknown entity / 数据行无法归属核算主体')
            return dict(format=fmt,sha256=hashlib.sha256(content).hexdigest(),data=data)
    except (sqlite3.Error,KeyError,TypeError,AttributeError,IndexError,OverflowError,RecursionError,zlib.error,UnicodeError) as e:
        raise ValueError('Invalid or incomplete JE copy / 无法读取完整 JE 账套副本') from e

def replay(data,start,end,*,soi_start=None,debug=False):
    from datetime import date
    from pathlib import Path
    import subprocess
    check(date.fromisoformat(start).isoformat()==start and date.fromisoformat(end).isoformat()==end and
          '0001-01-01'<start<=end,'Invalid period / 核对期间无效')
    soi_start=soi_start or start
    check(date.fromisoformat(soi_start).isoformat()==soi_start and '0001-01-01'<soi_start<=end,
          'Invalid SOI period / 请核对投资报表起日')
    here=Path(__file__).resolve().parent
    node=here.parent/'runtime/je-node.exe'
    with node.open('rb') as stream:sha=hashlib.file_digest(stream,'sha256').hexdigest()
    check(sha=='9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de',
          'Invalid JE runtime / 核算运行时指纹不符')
    raw=json.dumps(dict(data=data,start=start,end=end,soiStart=soi_start),allow_nan=False,ensure_ascii=False,separators=(',',':')).encode()
    args=[str(node),str(here/'history_replay.cjs')]
    if debug:args.append('--debug')
    try:
        proc=subprocess.run(args,timeout=150,capture_output=True,input=raw,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        if debug and proc.stderr:print(proc.stderr.decode(errors='replace')[:1000])
        check(proc.returncode==0 and proc.stdout,'JE replay failed / 核算重放失败')
        return json.loads(proc.stdout)
    except (OSError,subprocess.TimeoutExpired,RecursionError) as e:
        raise ValueError('JE replay unavailable / 无法完成核算重放') from e
