"""Trace missing export rates without substituting estimates for evidence.
Only exact journal matches can use saved line sources. Same-day rates are a
separate sensitivity, not a replacement for a trade price or historical cost.
"""
from collections import defaultdict,Counter
from decimal import Decimal,InvalidOperation,ROUND_HALF_UP,localcontext

FIELDS=['Entity','Voucher','Date','Account','Currency','Side','Native cents','JE USD cents',
        'Export location','Origin','Line','Role','Source reference','Saved rate','Saved USD cents',
        'Saved less JE cents','Saved check','Daily source','Daily rate','Daily USD cents',
        'Daily less JE cents','Daily check','Business proof','Accounting basis']

def source_key(value):
    # JE treats IDs as trimmed text. A non-scalar source must never be interpreted as an ID.
    if type(value) not in (str,int):return None
    plain=str(value).replace('\ufeff','').strip()
    return plain or None

def clean_id(value):
    normalized=source_key(value)
    return normalized is not None and normalized==str(value)

def positive(v):
    if isinstance(v,bool) or v is None or len(str(v))>48:return None
    try:
        x=Decimal(str(v))
        if x.is_finite() and Decimal('1e-12')<=x<=Decimal('1e12'):return x
    except InvalidOperation:pass

def comparison(local,actual,rate,reason=''):
    if rate is None or local is None or actual is None:
        return [None if not rate else str(rate),None,None,reason or 'gap']
    with localcontext() as ctx:
        ctx.prec=80
        tested=int((Decimal(local)/rate).to_integral_value(rounding=ROUND_HALF_UP))
    if abs(tested)>9000000000000000:return [str(rate),None,None,reason or 'gap']
    return [str(rate),tested,tested-actual,reason or ('match' if tested==actual else 'difference')]

def amount_cents(raw):
    if isinstance(raw,bool) or raw is None or len(str(raw))>48:return None
    try:
        with localcontext() as ctx:
            ctx.prec=60
            v=Decimal(str(raw))
            if not v.is_finite() or v.copy_abs()>Decimal('9e13') or (v and v.adjusted() < -2):return None
            v=v.copy_abs()*100
            if v==v.to_integral_value():return int(v)
    except (InvalidOperation,ValueError):return None

def locator(v):
    return ' / '.join(str(x) for x in [v.get('source_id'),v.get('source_sheet') or v.get('sheet_name'),
             v.get('source_row') or v.get('row')] if x is not None)[:500]

def rate_set(values):
    if not values:return '',None,'gap'
    rates={positive(v.get('rate')) for v in values}
    locations=sorted({locator(v) for v in values})
    loc=' | '.join(locations[:5])
    if len(locations)>5:loc+=' + '+str(len(locations)-5)
    if len(rates)>1:return loc,None,'conflict'
    rate=rates.pop()
    return loc,rate,'' if rate else 'gap'

class Evidence:
    def __init__(self,stores,books=()):
        self.rebuilt=defaultdict(list)
        for book in books:
            for rec in book.get('source',[]):
                uid=rec.get('uid')
                if uid:self.rebuilt[book['id'],uid].append(rec.get('pass') if rec.get('executed') else None)
            for rec in book.get('investment',[]):
                uid='investment:'+str(rec.get('key'))
                self.rebuilt[book['id'],uid].append(rec.get('match') if rec.get('status')!='missing' else None)
        self.entries=defaultdict(list)
        self.flows=defaultdict(list)
        self.quotes=defaultdict(list)
        self.rows=[]
        self.statistics={'saved':Counter(),'daily':Counter(),'business':Counter()}
        for x in stores.get('vouchers',[]):
            ident=source_key(x.get('id'))
            if ident:self.entries[x.get('book_id'),'cash:'+ident].append(x)
        for x in stores.get('flows',[]):
            ident=source_key(x.get('id'))
            if ident:self.flows[x.get('book_id'),ident].append(x)
        for x in stores.get('meta',[]):
            v=x.get('value')
            if not isinstance(v,dict):continue
            b=x.get('book_id')
            if x.get('key')=='inv.fx':
                self.quotes[b,v.get('date'),v.get('ccy')].append(v)
            if x.get('key')=='inv.journal':
                self.entries[b,'investment:'+str(v.get('key'))].append(v)
        self.daily={k:rate_set(values) for k,values in self.quotes.items()}

    def saved(self,b,uid,i,key):
        if not uid:return '','',None,'unpaired'
        rows=self.entries.get((b,uid),[])
        if len(rows)!=1:return '','',None,'conflict' if rows else 'gap'
        v=rows[0]
        if i is None or i>=len(v.get('lines',[])):return '','',None,'conflict'
        l=v['lines'][i]
        _,_,dt,code,ccy,side,local,usd=key
        if (v['date'],str(l['code']),l['currency'],l['dr_cr'],l['amount_cents'],l['usd_cents'])!=key[2:]:
            return '','',None,'conflict'
        role=l.get('role') or ''
        if uid.startswith('investment:'):
            if role=='cost' and v.get('kind') not in ('BUY','Buy'):why='historical'
            elif role in ('realized','fx','gain','loss'):why='derived'
            else:why=''
            return role,locator(v),positive(v.get('fx')),why
        fid=l.get('source_flow_id')
        if fid is not None:
            if not clean_id(fid):return role,'',None,'conflict'
            sources=self.flows.get((b,source_key(fid)),[])
            if len(sources)!=1:return role,'',None,'conflict' if sources else 'gap'
            f=sources[0]
            loc=locator(f)
            if (not clean_id(f.get('id')) or f.get('currency')!=ccy or
                type(v.get('source_ids'))!=list or sum(source_key(i)==source_key(fid) for i in v['source_ids'])!=1 or
                not any(clean_id(x) and source_key(x)==source_key(fid) for x in v['source_ids'])):
                return role,loc,None,'conflict'
            if loc:loc=str(f.get('date') or '')+' / '+loc
            status='override' if f.get('amount_usd_override') is not None else ''
            return role or 'flow',loc,positive(f.get('fx')),status
        cash=v.get('cash_fx_basis') or {}
        quotes=[x for x in cash.get('rates',[]) if isinstance(x,dict) and x.get('currency')==ccy]
        loc,rate,reason=rate_set(quotes)
        return role or 'cash',loc,rate,reason

    def business(self,key,b,uid,i,role,reason):
        # A matching entry is evidence of posted amounts, never a source for a missing quote.
        verdicts=self.rebuilt.get((b,uid),[])
        if len(verdicts)>1 or reason=='conflict':return 'conflict','Conflicting source or posting'
        if not uid or reason=='unpaired':return 'gap','Unpaired export row'
        entries=self.entries.get((b,uid),[])
        if len(entries)!=1 or i is None or not 0<=i<len(entries[0].get('lines',[])):
            return 'gap','Missing original line'
        item=entries[0]
        result=verdicts[0] if verdicts else None
        if result is False:return 'difference','Rule or event does not reproduce the posting'
        if uid.startswith('investment:'):
            kind=str(item.get('kind','')).upper()
            nature={'historical':'Inventory carrying cost','derived':'Profit or FX balance'}.get(reason)
            if kind=='BUY' and role=='cash':nature='Cash including rounded components'
            return ('replayed' if result is True else 'gap'),(nature or 'Investment event')+' / '+kind
        if result is True:
            if item.get('biz_event_id'):return 'replayed','Business event replay'
            if reason=='override':return 'replayed','Cash rule with explicit USD'
            return 'replayed','Cash rule replay'
        # An absent group proof can still allow a narrower comparison of the two absolute amounts.
        line=item['lines'][i]
        fid=line.get('source_flow_id')
        candidates=self.flows.get((b,source_key(fid)),[]) if clean_id(fid) else []
        if len(candidates)==1 and type(item.get('source_ids'))==list and any(clean_id(t) and source_key(t)==source_key(fid) for t in item['source_ids']):
            flow=candidates[0]
            if flow.get('currency')==key[4] and key[-2] is not None and key[-1] is not None:
                if amount_cents(flow.get('amount'))==key[-2] and amount_cents(flow.get('amount_usd'))==key[-1]:
                    return 'flowOnly','Linked flow amounts only. Group not replayed'
        return 'gap','No matching rule or flow amounts'

    def add(self,key,b,uid,i,location):
        _,_,dt,_,ccy,_,local,usd=key
        role,origin,recorded,reason=self.saved(b,uid,i,key)
        quote,price,flag=self.daily.get((b,dt,ccy),('',None,'gap'))
        direct=comparison(local,usd,recorded,reason)
        daily=comparison(local,usd,price,flag)
        self.statistics['saved'][direct[-1]]+=1
        self.statistics['daily'][daily[-1]]+=1
        proof,basis=self.business(key,b,uid,i,role,reason)
        self.statistics['business'][proof]+=1
        self.rows.append([*key,location,uid,None if i is None else i+1,role,origin,*direct,quote,*daily,proof,basis])
