"""Separate agency cash from partners' subscribed capital and investment proceeds."""
from datetime import date
from core import require,clean
from contracts import DAYS,fraction,rounded,option
from flow import day,money

ACCOUNT='代收补偿利息'
EVENTS=('premium_receipt','premium_payout')

def attach(record):
    d=record['payload']['data']
    return dict(id=record['id'],number=record['number'],day=d['day'],payer=d['interest'],beneficiary=d['beneficiaryId'],
        amount=record['payload']['premium'],received=0,paid=0,outstanding=record['payload']['premium'],held=0,
        base=money(d['base'],True),rate=money(d['premium'],True),start=d['start'],end=d['end'],dayCount=d.get('premiumDays','ACT365'))

def apply(entries,persons,record):
    v=record['payload']
    d=v['data']
    if v['type']=='terms' and d.get('premiumMode')=='agency' and v.get('premium') and d.get('beneficiaryId'):
        entries[record['id']]=attach(record)
    elif v['type'] in EVENTS:
        row=entries[d['termsId']]
        n=v['amount']
        if v['type']=='premium_receipt':
            row['received']+=n
            row['outstanding']-=n
            row['held']+=n
            persons[row['payer']]['premiumOut']+=n
        else:
            row['paid']+=n
            row['held']-=n
            persons[row['beneficiary']]['premiumIn']+=n
        require(min(row['held'],row['outstanding'])>=0,'Premium balance mismatch / 补偿款台账异常',409)

def terms(s,v,payer,lookup):
    d=v['data']
    mode=option(d,'premiumMode',('quote','agency'),'quote')
    prior=[x for x in s['premiums'] if x['payer']==payer['id']]
    require(not any(x['outstanding'] or x['held'] for x in prior),
            'Unsettled premium / 原条款仍有补偿款未结清',409)
    if not d.get('premium'):
        require(mode=='quote' and not d.get('beneficiaryId'),'Missing premium / 请填写补偿条款')
        return
    clean(d.get('purpose'),'Purpose / 补偿用途',500)
    start,end=day(d['start']),day(d['end'])
    n=(date.fromisoformat(end)-date.fromisoformat(start)).days
    base=money(d['base'],True)
    rate=money(d['premium'],True)
    require(0<n<=36525 and rate<=10000,'Check premium period and rate / 补偿期间或费率错误')
    basis=option(d,'premiumDays',DAYS,'ACT365')
    total=rounded(fraction(start,end,basis)*base*rate/10000)
    require(total<=9000000000000000,'Premium out of range / 补偿款金额超限')
    if mode=='agency':
        other=lookup(s['people'],d.get('beneficiaryId'))
        require(other['id']!=payer['id'] and other['kind']=='LP' and other['effective']<=v['day'],
                'Another active LP required / 受益人须为本基金另一已生效 LP')
        require(total>0,'Zero premium / 代收金额须大于零')
        require(not d.get('beneficiary'),'Select one named LP / 代收代付使用合同指定的受益户')
        require(not any(x['start']<end and x['end']>start for x in prior),
                'Overlapping premium / 本付款户已有重叠补偿期间',409)
    else:
        clean(d.get('beneficiary'),'Beneficiary / 补偿受益人',500)
    v['premium']=total

def settle(s,v,final,debit,lookup):
    d=v['data']
    target=lookup(s['premiums'],d.get('termsId'))
    payer=lookup(s['people'],target['payer'])
    receiver=lookup(s['people'],target['beneficiary'])
    require(payer['status']==receiver['status']=='admitted','Check both parties / 收付双方均须通过有效 KYC',409)
    require(v['day']>=target['end'],'Premium period open / 补偿计息期间尚未结束',409)
    require(not any(x['type'] in EVENTS and x['data']['termsId']==target['id'] and x['day']>v['day'] for x in final),
            'Later settlement / 此条款已有后续收付',409)
    n=money(d['amount'],True)
    receive=v['type']=='premium_receipt'
    cap=target['outstanding'] if receive else target['held']
    require(n<=cap,'Over settlement / 超出应收未收或已收未付余额',409)
    require(receive or s['cash']>=s['premiumHeld'],'Restricted cash shortage / 账面资金不足以覆盖代收款',409)
    v.update(amount=n,payer=payer['code'],beneficiary=receiver['code'],settlement=target,remaining=cap-n)
    debit('银行存款',n if receive else -n)
    debit(ACCOUNT,-n if receive else n)
    for line in v['lines']:
        line.update(payer=payer['id'],beneficiary=receiver['id'],terms=target['id'])
