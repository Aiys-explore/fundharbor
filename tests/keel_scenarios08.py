"""Replay whole-yuan Cobalt sales in new, in-memory Keel books. No external services."""
from contextlib import closing
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import sys
from uuid import uuid4
import tempfile

REPO = Path(__file__).resolve().parents[1]
ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else REPO
sys.path[:0] = [str(ROOT / 'app'), str(ROOT / 'app/engines')]
import core, business, deal_example

DATE = '2026-01-01'
CASES = [900000, 1000000, 1250000, 1500000, 1750000, 2000000, 2500000, 3000000,
         999999, 1000001, 1499999, 1500001, 1999999, 2000001]

def verify(condition, label):
    if not condition:
        raise AssertionError(label)

def check_sale(db, gross):
    core.init(db)
    db.execute("insert into organization values('Training')")
    users = []
    for i, role in enumerate(('Maker', 'Reviewer', 'Distributions', 'Viewer', 'Owner')):
        core.account(db, role, uuid4().hex, int(i == 4))
        users.append(core.one(db, 'select id,name,admin from users where name=?', role))
    fund, members, projects, lots = deal_example.seed(db, users[4], users[:4], ending=False)

    def call(k, path, **fields):
        return business.dispatch(db, users[k], path, dict(fund=fund, **fields))

    def snap():
        return call(1, 'ops', asof=DATE)

    def transact(op, no, date=DATE, **values):
        payload = dict(type=op, number=no, day=date, ref='Keel synthetic test', **values)
        preview = call(0, 'op_preview', data=payload)
        item = call(0, 'op_submit', data=payload, signature=preview['signature'])
        call(1, 'op_review', id=item['id'], version=1, accept=True)
        if preview['lines']:
            verify(sum((1 if l['dr_cr']=='D' else -1)*l['amount_cents'] for l in preview['lines'])==0, no)
            call(1, 'post', id=item['id'], version=2)
        return dict(preview, id=item['id'])

    for i, project in enumerate(projects):
        transact('mark', f'OPEN-FV-{i}', '2025-12-31', project=project, amount='1000000')
    for invalid in ('', '0'):
        try:
            call(0, 'op_preview', data=dict(type='sell', number='EMPTY-EXIT', day=DATE, ref='Training',
                 project=projects[0], lot=lots[0], trade=DATE, units='100', amount=invalid))
        except core.Error:
            pass
        else:
            raise AssertionError('Missing or zero exit should require explicit treatment')
    sale = transact('sell', 'EXIT-A', project=projects[0], lot=lots[0], trade=DATE, units='100', amount=str(gross))
    transact('collect', 'RECEIVE-A', sale=sale['id'], bank='CASH-EXIT', amount=str(gross))
    transact('mark', 'FV-B', project=projects[1], amount='400000')
    # The independent calculation uses gross portfolio-level widths, then participation.
    def cents(profit, share, rate):
        return int((Decimal(profit)*share*rate/100).quantize(Decimal(1), rounding=ROUND_HALF_UP))

    band = [cents(max(0, min(gross, hi)-low), 60, rate) for low, hi, rate in
            [(1000000,1500000,10), (1500000,2000000,20), (2000000,gross,30)]]
    a = sum(band)
    b = cents(max(0, gross-1000000), 30, 15)
    expected = [gross*60-a, gross*30-b, gross*10+a+b]
    bridge = snap()['navBridge']
    verify(bridge['estimatedCarry'] == a+b, 'accrual')
    verify(bridge['net'] == (gross+400000)*100-a-b, 'net')
    if a+b:
        ac = transact('carry_accrual', 'ACCRUE')
        verify(ac['delta'] == a+b and snap()['navBridge']['bookNet']==bridge['net'], 'posted accrual')
    else:
        try:
            call(0, 'op_preview', data=dict(type='carry_accrual', number='NO-FEE', ref='Training', day=DATE))
        except core.Error:
            pass
        else:
            raise AssertionError('zero-accrual entry')
    dist = transact('distribution', 'DIST', project=projects[0], amount=str(gross))
    state = snap()
    verify(dist['carry']==a+b and dist.get('releaseCarry',0)==a+b, 'no double charge')
    by_member={x['interest']:x for x in state['distributions'][0]['rows']}
    due = [by_member[key]['due'] for key in members]
    observed = [0,0,0]
    for row in by_member[members[0]].get('bands', []):
        observed[row['index']]=row['carry']
    verify(observed==band and by_member[members[1]]['carry']==b,'each tier')
    verify(due==expected and sum(due)==gross*100,'distribution')
    verify(state['carryBalance']==0 and state['reserved']==gross*100 and state['cash']==gross*100,'control accounts')
    verify(state['navBridge']['net']==40000000,'remaining NAV')
    return dict(saleCNY=gross, driftBandCents=observed, pineCents=b, carryCents=dist['carry'],
                netCents=bridge['net'], dueCents=due, remainingCents=state['navBridge']['net'])

def main():
    verify(all(Path(m.__file__).resolve().is_relative_to(ROOT) for m in (core,business,deal_example)), 'source mismatch')
    results=[]
    for gross in CASES:
        with closing(core.connect(':memory:')) as db:
            results.append(check_sale(db,gross))
    (REPO/'.qa').mkdir(exist_ok=True)
    folder=Path(tempfile.mkdtemp(prefix='keel-scenarios-',dir=REPO/'.qa'))
    (folder/'keel.json').write_text(json.dumps(results,indent=2), encoding='utf8')
    print('PASS', len(results), 'sales, 28 empty/zero checks, independent cents, approval and posting', folder.name)

if __name__=='__main__':
    main()
