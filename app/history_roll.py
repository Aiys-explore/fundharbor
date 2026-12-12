"""Trace prior-period changes by stable journal id and account. Preserve both versions."""
from collections import defaultdict,Counter
from core import require

def index(doc):
    result={}
    for book in doc['books']:
        for voucher in book['vouchers']:
            key=book['name'],str(voucher['id'])
            require(key not in result and voucher['id'] not in ('',None),'Duplicate or missing journal key / 重复或缺失凭证标识',409)
            result[key]=voucher
    return result

def fingerprint(x):
    return (x['date'],str(x['no']),Counter((str(l['code']),l['side'],l['currency'],l.get('native'),l['usd'])
                                            for l in x['lines']))

def compare(left,right,check):
    a,b=index(left),index(right)
    delta=defaultdict(int)
    changes=[];legs=[]
    for entity,key in sorted(set(a)|set(b)):
        first=a.get((entity,key));second=b.get((entity,key))
        if first and second and fingerprint(first)==fingerprint(second):
            check('previousJE',entity,key,'match')
            continue
        kind='added' if not first else 'removed' if not second else 'changed'
        check('previousJE',entity,key,'difference',note=kind)
        info=[entity,key,kind]
        for i,v in enumerate((first,second)):
            if not v:
                info.extend(['','',0,0])
                continue
            info.extend([v['no'],v['date'],len(v['lines']),sum(l['usd'] for l in v['lines'] if l['side']=='D')])
            for l in v['lines']:
                value=l['usd']*(1 if l['side']=='D' else -1)*(1 if i else -1)
                delta[(entity,str(l['code']))]+=value
                legs.append([entity,key,kind,'current' if i else 'prior',v['no'],v['date'],str(l['code']),
                             l['side'],l['currency'],l.get('native'),l['usd'],value])
        changes.append(info)
    return changes,legs,delta
