"""Synthetic data and independent CNY workpapers for equity_ui08.cjs. No Office."""
import hashlib
import json
import sqlite3
import sys
import zipfile
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

COMMAND, DIRECTORY, CANDIDATE, *ARGS = sys.argv[1:]
WORK = Path(DIRECTORY).resolve(strict=True)
ROOT = Path(CANDIDATE).resolve(strict=True)
QA = Path(__file__).resolve().parents[1] / '.qa' / 'equity-ui08'
if (WORK.parent != QA or not WORK.name.startswith('run-')
        or Path(sys.executable).resolve() != ROOT / 'runtime' / 'python.exe'):
    raise ValueError('Unexpected run directory or Python runtime')
DB = WORK / 'demo' / 'training.sqlite'
MONTH, END = '2026-01', '2026-01-31'
HARBOR, TWIN = 'Harbor I', 'QA Twin 08'
sha = lambda data: hashlib.sha256(data).hexdigest()


def local(name):
    file = (WORK / name).resolve()
    if file.parent != WORK or file.suffix != '.xlsx':
        raise ValueError('Unexpected XLSX path')
    return file


def seed():
    import business
    import core
    import demo
    import team
    for mod in (business, core, demo, team):
        if Path(mod.__file__).resolve().parent != ROOT / 'app':
            raise RuntimeError('Incorrect application path')
    DB.parent.mkdir(exist_ok=False)
    db = core.connect(DB)
    try:
        core.init(db)
        demo.setup(db)
        assert '样例' in core.one(db, 'select name from organization')['name']
        db.execute('begin immediate')
        admin = dict(core.one(db, 'select id,admin from users where admin=1'))
        first = core.one(db, 'select id from funds where name=?', HARBOR)['id']
        users = {role: dict(id=uid, admin=False) for role, uid in db.execute(
            'select role,user from grants where fund=?', (first,))}
        second = business.dispatch(db, admin, 'fund', dict(name=TWIN))['id']
        for role in ('prepare', 'review'):
            business.dispatch(db, admin, 'grant', dict(role=role, uid=users[role]['id'], fund=second))

        def call(role, path, **p):
            return business.dispatch(db, users[role], path, dict(fund=fund, _demo=True, **p))

        def approve(item, op=False, post=False):
            result = call('review', 'op_review' if op else 'decision', id=item['id'], version=1, accept=True)
            if post:
                call('review', 'post', id=item['id'], version=result['version'])
            return item['id']

        def event(kind, number, day, **p):
            data = dict(type=kind, number=number, day=day, ref='Synthetic equity 08 / '+number, **p)
            v = call('prepare', 'op_preview', data=data)
            item = call('prepare', 'op_submit', data=data, signature=v['signature'])
            return approve(item, True, bool(item['payload']['lines']))

        # Two independently attributed GPs. Only the two base business roles have access.
        fund = second
        start = '2025-01-01'
        amounts = dict(L1='600', L2='200', G1='100', G2='100')
        ids = {}
        for code, amount in amounts.items():
            ids[code] = approve(call('prepare', 'interest', code=code, name='QA '+code,
                                     kind=code[0]+'P', commit=amount, rate='0', effective=start,
                                     clause='Synthetic 08'))
            event('kyc', 'KYC-'+code, start, interest=ids[code], category='entity', owners='Sample',
                  identity='Synthetic', signer='Sample', clearance='passed', screening='Cleared',
                  suitability='Checked', signed=start, expires='2029-12-31')
        for lp, gp, rate in [('L1', 'G1', '20'), ('L2', 'G2', '15')]:
            event('terms', 'TERM-'+lp, start, interest=ids[lp], gp=ids[gp], hurdle='0', carry=rate,
                  catchup='0', tierMetric='moic', tiers=json.dumps([dict(at='2', rate='25')]))
        terms = dict(number='CC-08', quarter='2025-Q1', investment='1000', fee=False, due=start)
        cap = approve(call('prepare', 'capital', **terms, signature=call('prepare', 'preview', **terms)['signature']))
        for code, amount in amounts.items():
            approve(call('prepare', 'journal', capital=cap, interest=ids[code], day=start,
                         source='SUB-'+code, amount=amount), post=True)
        project = event('project', 'IC-08', start, name='Synthetic 08', instrument='Equity',
                        approval='IC', contract='SPA', conditions='Closed', limit='1000')
        lot = event('buy', 'BUY-08', start, project=project, trade=start, units='100', amount='1000', bank='B08')
        event('mark', 'FV-08', '2025-12-31', project=project, amount='1000')
        sale = event('sell', 'SALE-08', '2026-01-01', project=project, lot=lot, trade='2026-01-01',
                     units='100', amount='1500', costs='0')
        event('collect', 'BANK-08', '2026-01-01', sale=sale, bank='IN08', amount='1500')

        books = {}
        for fund, key in [(first, 'H'), (second, 'T')]:
            ident = event('carry_accrual', 'EQ08-'+key, END)
            view = call('review', 'ledger', month=MONTH, precheck=True)
            if view['warnings'] or view.get('hardStops'):
                raise ValueError('Synthetic close failed: '+str(view['warnings'] or view['hardStops']))
            call('review', 'close', month=MONTH, signature=view['signature'], precheck=view['precheck'])
            # Exact source rows and hashes come from posted transactions, never from the comparison API.
            rows = db.execute("""select p.seq,a.number,a.id,a.version,a.payload,a.creator,a.reviewer,p.actor
                from postings p join actions a on a.id=p.item where p.fund=? and p.day<=? order by p.seq""",
                (fund, END)).fetchall()
            evidence = [[seq, no, i, ver, sha(core.encode(json.loads(payload)).encode())]
                        for seq, no, i, ver, payload, *_ in rows]
            row = next(r for r in rows if r[2] == ident)
            assert tuple(row[5:]) == (users['prepare']['id'], users['review']['id'], users['review']['id'])
            lines = json.loads(row[4])['lines']
            totals = [sum(x['amount_cents'] for x in lines if x['dr_cr'] == side) for side in ('D', 'C')]
            people = {json.loads(payload)['code']: i for i, payload in db.execute(
                "select id,payload from actions where kind='interest' and fund=?", (fund,))}
            codes = {v: k for k, v in people.items()}
            links = [[codes[l['interest']], codes[l['gp']], l['amount_cents']] for l in lines if l['dr_cr'] == 'D']
            cutoff = db.execute("select cutoff from periods where fund=?", (fund,)).fetchone()[0]
            books[key] = dict(fund=fund, name=HARBOR if key == 'H' else TWIN, people=people,
                              cutoff=cutoff, posted=totals, evidence=evidence, booked=links)
        today = team.today()
        duties = {scope: business.dispatch(db, admin, 'duty_grant', dict(fund=first, role='review',
                  uid=users['ir']['id'], scope=scope, start=today, end=today, reason='Synthetic UI08'))['id']
                  for scope in ('ledger', 'reporting')}
        db.commit()
        return dict(books=books, duties=duties, ids={k: v['id'] for k, v in dict(users, admin=admin).items()})
    finally:
        db.close()


def evidence():
    if DB.resolve(strict=True).parent.parent != WORK:
        raise ValueError('Unexpected database location')
    db = sqlite3.connect(DB.as_uri()+'?mode=ro', uri=True)
    try:
        state = {}
        for table in ('actions', 'revisions', 'postings', 'periods', 'financial_reports', 'financial_formats', 'packets'):
            rows = db.execute('select * from '+table+' order by rowid').fetchall()
            state[table] = [len(rows), sha(repr(rows).encode())]
        log = db.execute("""select actor,action,ref,fund,note from audit
                         where action like '%权益核对%' order by seq""").fetchall()
        return dict(state=state, audit=log, integrity=db.execute('pragma quick_check').fetchone()[0])
    finally:
        db.close()


def independent(key):
    """Integer cents. Fixed, independently specified contributions, proceeds and assignments."""
    days = (date.fromisoformat(END)-date(2025, 1, 1)).days
    assert days == 395
    inputs = [('A', 6000000, 8, 20, 'GP'), ('B', 3800000, 6, 15, 'GP'), ('GP', 200000, 0, 0, '')] if key == 'H' else [
        ('L1', 600, 0, 20, 'G1'), ('L2', 200, 0, 15, 'G2'), ('G1', 100, 0, 0, ''), ('G2', 100, 0, 0, '')]
    values, roles, links, booked = {}, {}, {}, {}
    for code, amount, hurdle, rate, gp in inputs:
        paid = amount * 100
        gross = paid * 3 // 2
        pref = int((Decimal(paid*hurdle*days)/36500).to_integral_value(rounding=ROUND_HALF_UP))
        charge = int((Decimal((gross-paid-pref)*rate)/100).to_integral_value(rounding=ROUND_HALF_UP))
        roles[code] = 'LP' if gp else 'GP'
        row = values[code] = dict(paid=paid, distributed=0, paidOut=0, unpaid=0,
                                  gross=gross, net=gross-charge, nav=gross-charge)
        if gp:
            row.update(declaredCarry=0, carryAccrued=charge, carry=charge)
            links[code] = [gp, charge]
            booked[gp] = booked.get(gp, 0)+charge
        else:
            row.update(gpAccrued=booked[code], carryIn=booked[code], carryPaid=0)
    for group in ('LP', 'GP', 'ALL'):
        totals = values['@total' if group == 'ALL' else '@'+group] = {}
        for code, kind in roles.items():
            if group in ('ALL', kind):
                for metric, cents in values[code].items():
                    totals[metric] = totals.get(metric, 0)+cents
    total = values['@total']
    values['@fund'] = dict(gross=total['gross'], estimatedCarry=total['carry'], carryBalance=sum(booked.values()),
                         adjustment=0, bookNet=total['net'], net=total['net'], nav=total['nav'])
    assert (total['carry'], total['nav']) == ((74409863, 1425590137) if key == 'H' else (7500, 142500))
    return values, links


def read_book(filename):
    import openpyxl
    if not Path(openpyxl.__file__).resolve().is_relative_to(ROOT / 'runtime'):
        raise ValueError('Unexpected XLSX parser')
    with zipfile.ZipFile(local(filename)) as zf:
        assert all('externalLinks/' not in n and 'vbaProject' not in n for n in zf.namelist())
    book = openpyxl.load_workbook(local(filename), data_only=False, keep_links=False)
    for ws in book:
        assert ws.sheet_state == 'visible'
        assert not any(c.data_type in ('f', 'e') or c.hyperlink for row in ws for c in row)
    return book


def inspect(filename):
    book = read_book(filename)
    return {ws.title: list(ws.values) for ws in book}


def prepare(key, template, prefix):
    from openpyxl import Workbook
    values, links = independent(key)
    book = read_book(template)
    sheet = book['Equity']
    # Build a separate supporting workbook, including explicit zeros and independent totals.
    wp = Workbook()
    ref = wp.active
    ref.title = 'WP-'+prefix
    ref.append(['Owner', 'Metric', 'CNY'])
    mapping = {}
    for owner, row in values.items():
        for metric, cents in row.items():
            ref.append([owner, metric, Decimal(cents)/100])
            ref.cell(ref.max_row, 3).number_format = '#,##0.00'
            mapping[owner, metric] = ref.title+'!C'+str(ref.max_row)
    index = {}
    for cells in sheet.iter_rows(min_row=2):
        owner = cells[8].value if cells[0].value in ('TOTAL', 'FUND') else cells[1].value
        identity = (owner, cells[3].value)
        assert identity not in index
        index[identity] = cells[0].row
        if identity in mapping:
            cells[6].value = Decimal(values[owner][identity[1]])/100
            cells[7].value = mapping[identity]
    assert set(mapping) <= set(index)
    wp.save(local(prefix+'-support.xlsx'))
    book.save(local(prefix+'-approved.xlsx'))
    if prefix == 'T':
        # Keep F and identifying columns intact. Change the external source sheet too.
        def change(name, edits, drop=None):
            from copy import deepcopy
            new = deepcopy(wp)
            new.active.title = 'WP-'+name
            data = book['Equity']
            saved = []
            for identity, address in mapping.items():
                row = index[identity]
                saved.append((row, data['G'+str(row)].value, data['H'+str(row)].value))
                data['H'+str(row)].value = address.replace('WP-T!', 'WP-'+name+'!')
            for identity, (amount, source) in edits.items():
                row = index[identity]
                data['G'+str(row)].value = amount
                if source is not None:
                    data['H'+str(row)].value = source
                if identity in mapping:
                    new.active[mapping[identity].split('!')[1]].value = amount
            if drop:
                data.delete_rows(index[drop])
                new.active[mapping[drop].split('!')[1]].value = None
            new.save(local(name+'-support.xlsx'))
            book.save(local(name+'.xlsx'))
            if not drop:
                for row, amount, source in saved:
                    data['G'+str(row)].value, data['H'+str(row)].value = amount, source

        # Larger valid XML representation of the same values, without ZIP compression.
        with zipfile.ZipFile(local('T-approved.xlsx')) as source, zipfile.ZipFile(
                local('stored.xlsx'), 'x', compression=zipfile.ZIP_STORED) as target:
            for part in source.namelist():
                blob = source.read(part)
                if part == 'docProps/app.xml':
                    blob += b' ' * 410000
                target.writestr(part, blob)
        assert inspect('stored.xlsx') == inspect('T-approved.xlsx')
        cell = sheet.cell(index['L1', 'paid'], 7)
        for name, value in [('formula', '=600+0'), ('precision', '600.001')]:
            cell.value = value
            book.save(local(name+'.xlsx'))
        cell.value = 600
        system = sheet.cell(cell.row, 6)
        original = system.value
        system.value = 600.01
        book.save(local('fixed.xlsx'))
        system.value = original
        sheet.append([c.value for c in sheet[cell.row]])
        book.save(local('duplicate.xlsx'))
        sheet.delete_rows(sheet.max_row)
        change('offset', {('G1', 'gpAccrued'): (Decimal('60.01'), None),
                          ('G2', 'gpAccrued'): (Decimal('14.99'), None)})
        change('exceptions', {('L1', 'paid'): (None, None), ('G1', 'carryPaid'): (0, ''),
                              ('L2', 'unpaid'): (0, 'Equity!F'+str(index['L2', 'unpaid'])),
                              ('L1', 'carryIn'): (0, 'QA exception'),
                              ('@fund', 'nav'): (Decimal('1425.01'), None),
                              ('@total', 'gross'): (Decimal('1499.99'), None)}, drop=('L2', 'net'))
    return dict(values=values, links=links, positions={a+'/'+b: i for (a, b), i in index.items()},
                refs={a+'/'+b: r for (a, b), r in mapping.items()})


if __name__ == '__main__':
    fn = dict(seed=seed, evidence=evidence, inspect=inspect, prepare=prepare)[COMMAND]
    print(json.dumps(fn(*ARGS), ensure_ascii=True))
