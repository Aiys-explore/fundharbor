"""Reconcile each covered reporting month before a cumulative ledger lock."""
from calendar import monthrange
from datetime import date,timedelta
from core import digest,encode
from flow import listing
import operations,carry_note
from performance import measures

def prior_checks(db,f,gl):
    """Use the last close or, on first use, the first approved valuation/accrual as the reporting anchor."""
    rows=listing(db,f)
    actions=operations.effective(rows,gl['end'])
    enabled=[a['payload']['day'] for a in actions if a['payload']['type']=='deal_policy' or
             a['payload']['type']=='terms' and a['payload'].get('terms',{}).get('tiers')]
    if not enabled:return []
    start=gl['start']
    if gl['cutoff']:
        origin=(date.fromisoformat(gl['cutoff'])+timedelta(days=1)).isoformat()
    else:
        anchors=[a['payload']['day'] for a in actions if a['payload']['type'] in
                 ('mark','carry_accrual','carry_release','distribution') and a['payload']['day']>=min(enabled)]
        origin=min(anchors,default=start)
    first=max(min(enabled),origin)
    y,m=map(int,first[:7].split('-'))
    checks=[]
    while date(y,m,1).isoformat()<start:
        end=date(y,m,monthrange(y,m)[1]).isoformat()
        s=operations.model(db,f,end,rows)
        measures(s)
        detail=carry_note.make(s,rows,end[:7]+'-01',end)
        if detail:
            issues=[end[:7]+' · '+x for x in detail['hardStops']]
            checks.append(dict(month=end[:7],hard=issues,hash=digest(encode([s['navBridge'],detail]).encode())))
        if m==12:y+=1;m=1
        else:m+=1
    return checks

def check(db,f,gl):
    from financials import financials
    report=financials(db,f,dict(month=gl['month']))
    prior=prior_checks(db,f,gl)
    issues=[msg for r in prior for msg in r['hard']]
    hard=report.get('carryDetail',{}).get('hardStops',[])+issues
    for key in ('fxReviews','securityReviews'):
        hard.extend(x['issue'] for x in report.get(key,[]) if x['required'] and x['issue'])
    warnings=[x for x in report['blockers'] if not x.startswith('Period open /')]+issues
    pre=report['signature']
    if prior:pre=digest(encode([pre,prior]).encode())
    return dict(precheck=pre,warnings=warnings,hardStops=hard,carryDelta=report['balance']['adjustment'],
                priorChecks=prior)
