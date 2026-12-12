"""Account and flow identities behind the read-only historical bank checks."""
from collections import defaultdict,Counter
from datetime import date
from fx_trace import locator,source_key,clean_id

GROUPS=['Entity','Row','Institution','Account','CCY','Status','Opening ID','Prior check ID','Ending ID',
        'Expected cents','Actual cents','Delta cents','Flows','Unlinked','Unlinked net cents','Ambiguous','Flow check']
EXCEPTIONS=['Entity','Row','Institution','Account','CCY','Date','Flow ID','Amount cents','Source','Link','Journal',
            'Stored workflow status','Included by source','Voucher field present']
ACTIVITY=['Entity','Row','Institution','Account','CCY','Date','Flow ID','Amount cents','Source','Link','Journal']

def key(book,identity):
    if not source_key(identity):return None
    return (book,source_key(identity))

def day(value):
    if type(value)!=str or len(value)!=10:return None
    try:return date.fromisoformat(value).isoformat()
    except ValueError:return None

class Evidence:
    def __init__(self,stores,start,end,books):
        # Journal is the authoritative display number. Preserve leading zeros, numeric 0
        # and the engine's fallback to the voucher ID without ever matching on display text.
        self.numbers={(book['id'],v['id']):str(v['no']) for book in books for v in book['vouchers']}
        self.start=start
        self.end=end
        self.groups=[]
        self.activity=[]
        self.exceptions=[]
        self.untied=Counter()
        self.counts=Counter()
        self.flows=defaultdict(list)
        self.links=defaultdict(list)
        self.voucher_ids=Counter(key(v['book_id'],v.get('id')) for v in stores.get('vouchers',[]))
        for f in stores.get('flows',[]):
            k=key(f['book_id'],f.get('id'))
            if k:self.flows[k].append(f)
        for v in stores.get('vouchers',[]):
            ids=v.get('source_ids')
            if type(ids)!=list:continue
            for fid in ids:
                k=key(v['book_id'],fid)
                if k:self.links[k].append(v)

    def add(self,entity,bid,i,a,amounts):
        prefix=[entity,i,a.get('institution'),a.get('account'),a['currency']]
        rows=[]
        ids=a.get('ids',[])
        occurrences=Counter(key(bid,fid) for fid in ids)
        for index,fid in enumerate(ids):
            k=key(bid,fid)
            candidates=self.flows.get(k,[])
            unique=len(candidates)==1 and occurrences[k]==1
            f=candidates[0] if unique else {}
            when=day(f.get('date'))
            clean=unique and clean_id(fid) and clean_id(f.get('id')) and when and self.start<=when<=self.end and (
                f.get('bank'),f.get('acct'),f.get('currency'))==tuple(prefix[2:])
            n=amounts[index] if clean and index<len(amounts) else None
            if type(n)!=int or abs(n)>9007199254740991:n=None
            refs=self.links.get(k,[])
            number=None
            if not clean or len(refs)>1:status='ambiguous'
            elif not refs:status='unlinked'
            else:
                v=refs[0]
                dt=day(v.get('date'))
                voucher=key(v['book_id'],v.get('id'))
                valid=clean_id(v.get('id')) and any(clean_id(q) and key(bid,q)==k for q in v['source_ids'])
                if not dt or not valid or voucher is None or self.voucher_ids[voucher]!=1:status='ambiguous'
                else:
                    raw=v.get('no')
                    display=str(raw).strip(' \t\r\n\u00a0\ufeff') if raw is not None else ''
                    number=self.numbers.get((bid,'cash:'+str(v['id'])),display or str(v['id']))
                    status='linked' if self.start<=dt<=self.end else 'outside'
            self.counts[status]+=1
            rows.append((status,n))
            raw_id=fid if type(fid) in (str,int) else None
            record=[*prefix,when,raw_id,n,locator(f),status,number]
            self.activity.append(record)
            if status!='linked':
                workflow=f.get('status')
                known={'excluded','imported','bookable','error','unmatched','pending','booked','generated'}
                label=workflow if type(workflow)==str and workflow in known else 'other'
                if status=='unlinked':self.untied[label]+=1
                self.exceptions.append([*record,label,f.get('include') if type(f.get('include'))==bool else None,
                                        f.get('voucher_id') not in (None,'') if f else None])
        unlinked=[n for k,n in rows if k=='unlinked']
        empty=any(n is None for _,n in rows) or len(rows)!=a['flows']
        if empty:
            check='gap'
            expected=None
        else:
            dr=sum(n for _,n in rows if n>0)
            cr=-sum(n for _,n in rows if n<0)
            expected=a['opening']+dr-cr if a.get('opening') is not None else None
            if a.get('receipts') is None or a.get('payments') is None:check='gap'
            else:check='match' if (dr,cr)==(a['receipts'],a['payments']) else 'difference'
            if a.get('expected') is not None and expected!=a['expected']:check='difference'
        self.groups.append([*prefix,a['status'],a.get('openingID'),a.get('priorID'),a.get('endingID'),
            expected,a.get('closing'),a.get('diff'),a['flows'],len(unlinked),
            None if None in unlinked else sum(unlinked),sum(1 for k,_ in rows if k=='ambiguous'),check])
