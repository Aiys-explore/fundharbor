"""Build fresh synthetic inputs and independently inspect the resulting evidence. No HTTP."""
import hashlib
import json
import sqlite3
import sys
import zlib
from contextlib import closing
from decimal import Decimal
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook

BASE = Path(__file__).resolve().parents[1] / '.qa' / 'verify-native08'
DATES = ('2026-02-01', '2026-02-28')
FUND = 'AUDIT-F'
ROLES = ('prepare', 'review', 'ir', 'admin', 'read')
MARKERS = ('QA_NO_IDENTITY', 'QA_NO_ATTACHMENT', 'QA_NO_AUDIT', 'QA_NO_TRACE')
REFS = ('TB_Parallel.xlsx', 'JE_Parallel.xlsx')


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def pack(v):
    return zlib.compress(json.dumps(v, ensure_ascii=False, separators=(',', ':')).encode())


def synthetic(bid, name, opening, jan, *, live=False):
    coa = [dict(id=i+1, book_id=bid, code=c, name=n) for i, (c, n) in enumerate(
        [('100', 'Cash'), ('300', 'Capital')])]
    rows = [dict(code=x['code'], name=x['name'], cents=opening * (-1 if i else 1),
                 source='QA_LIVE_PROOF' if live else 'QA_REFERENCE') for i, x in enumerate(coa)]
    tb = dict(id=5, key='historical_opening_tb', book_id=bid,
              value=dict(status='verified', date='2025-12-31', rows=rows))
    vouchers = []
    for i, (day, usd, currency, amount, reverse) in enumerate([
            ('2026-01-31', jan, 'USD', jan, False), (DATES[0], 20, 'HKD', 156, False),
            (DATES[1], 3, 'USD', 3, True), ('2026-03-01', 777, 'USD', 777, False)], 1):
        no = ('LIVE-' + bid + '-' + str(i)) if live else ('=1+2' if i == 3 else 'PAR-'+str(i))
        lines = [dict(code=a['code'], account=a['name'], currency=currency, dr_cr=side,
                      amount_cents=amount, usd_cents=usd, desc='QA_LIVE_MEMO' if live else 'Synthetic line')
                 for a, side in zip(coa, 'CD' if reverse else 'DC')]
        vouchers.append(dict(book_id=bid, entity=name, id=i, no=no, date=day, lines=lines,
                             source_ids=[], description='QA_LIVE_MEMO' if live else 'Parallel'))
    return dict(books=[dict(id=bid, name=name)], coa=coa, meta=[tb], vouchers=vouchers)


def add_evidence(s, wrong_balance):
    """Two signed flows and independent statement balances for the positive control."""
    s['checkpoints'] = []
    rule = dict(code='QA_CAPITAL', lines=[
        dict(side='debit', account_expr='"100"', currency_expr='currency'),
        dict(side='credit', account_expr='"300"', currency_expr='currency')])
    for i, (ccy, amount, usd, rate, first, last) in enumerate([
            ('HKD', 1.56, .20, 7.8, 0, 1.57 if wrong_balance else 1.56),
            ('USD', -.03, -.03, 1, 10.10, 10.07)], 1):
        key = dict(entity='Parallel Alpha', book_id='P', bank='Synthetic Bank', acct='QA', currency=ccy)
        flow = dict(key, id=i, row=i+1, date=DATES[i-1], amount=amount, amount_rounded=amount,
                    amount_usd=usd, fx=rate, description='Synthetic line', include=True)
        s['flows'].append(flow)
        s['vouchers'][i].update(source_ids=[i], rule_code=rule['code'], rule_snapshot=rule)
        s['checkpoints'].extend([
            dict(key, id=i*2, date=DATES[0], kind='opening', balance=first),
            dict(key, id=i*2+1, date=DATES[1], kind='ending', balance=last)])


def snapshot(fmt, *, jan=10, no_opening=False, supported=False, prior_only=False, wrong_balance=False):
    s = synthetic('P', 'Parallel Alpha', 1000, jan)
    if no_opening:
        s['meta'] = []
    s['flows'] = []
    s['sources'] = [dict(id='fixture', name='QA_ATTACHMENT', content_b64=MARKERS[1])]
    s['vouchers'][1]['_trace'] = MARKERS[3]
    if prior_only:
        s['vouchers'] = s['vouchers'][:1]
    if supported:
        add_evidence(s, wrong_balance)
    header = dict(_ver=9, _rev=31 if jan == 10 and not prior_only else 30, stores=list(s),
                  _control=dict(users=[MARKERS[0]], audit=[MARKERS[2]]))
    with closing(sqlite3.connect(':memory:')) as db:
        db.executescript("""
            create table workspace(singleton primary key,format,header,snapshot_sha);
            create table source_document(id,payload);
        """)
        db.execute('insert into workspace values(1,?,?,?)', (fmt, pack(header), 'synthetic'))
        db.execute('insert into source_document values(?,?)', ('fixture', MARKERS[1].encode()))
        if fmt == 1:
            db.execute('create table ledger(store,ordinal,payload)')
            for store, items in s.items():
                for i in range(0, len(items), 2):
                    db.execute('insert into ledger values(?,?,?)', (store, i, pack(items[i:i+2])))
        else:
            db.executescript("""
                create table store_rows(store,id,ordinal,book_id,key_col,payload);
                create table fx_rates(ordinal,payload);
                create table security_master(ordinal,payload);
            """)
            for store, items in s.items():
                for i, r in reversed(list(enumerate(items, 1))):
                    db.execute('insert into store_rows values(?,?,?,?,?,?)',
                               (store, r['id'], i, r.get('book_id'), r.get('key'), json.dumps(r)))
            fx = dict(id='fx-qa', book_id='P', key='inv.fx', value={})
            db.execute('insert into fx_rates values(?,?)', (0, pack([[0, fx]])))
        db.commit()
        return db.serialize()


def refs(out):
    for wrong in [False, True]:
        w = Workbook()
        sh = w.active
        sh.title = 'Parallel JE'
        sh.append(['Journal No.', 'Period', 'Value Date', 'Code', 'Account', 'Currency', 'FX Rate',
                   'Debit SUM', 'Credit SUM', 'Converted Debit SUM', 'Converted Credit SUM'])
        sh.append(['PAR-2', 2, DATES[0], '100', 'Cash', 'HKD', 7.8, 1.56, None, .21 if wrong else .20, None])
        sh.append(['PAR-2', 2, DATES[0], '300', 'Capital', 'HKD', 7.8, None, 1.56, None, .20])
        sh.append(['=1+2', 2, DATES[1], '100', 'Cash', 'USD', 1, None, .03, None, .03])
        sh.append(['=1+2', 2, DATES[1], '300', 'Capital', 'USD', 1, .03, None, .03, None])
        for ref in ('A4', 'A5'):
            sh[ref].data_type = 's'
        w.save(out / ('JE_wrong.xlsx' if wrong else REFS[1]))
    for variant in ('good', 'wrong', 'period'):
        w = Workbook()
        sh = w.active
        sh.title = 'Parallel TB'
        sh.append(['Entity', 'Parallel Alpha', 'From', DATES[0], 'Through',
                   '2026-02-27' if variant == 'period' else DATES[1]])
        sh.append(['科目', '名称', '期初USD', '借USD', '贷USD', '期末USD'])
        sh.append(['100', 'Cash', 10.10, .20, .03, 10.28 if variant == 'wrong' else 10.27])
        sh.append(['300', 'Capital', -10.10, .03, .20, -10.27])
        w.save(out / (REFS[0] if variant == 'good' else 'TB_'+variant+'.xlsx'))


def setup(work, params):
    # Imports are from the selected app root's embedded interpreter, never a data path.
    import core
    import je_workspace
    data, inputs = work / 'workspace', work / 'inputs'
    data.mkdir()
    inputs.mkdir()
    for name, raw in [('format1', snapshot(1)), ('format2', snapshot(2)),
                      ('prior', snapshot(1, jan=6)), ('missing', snapshot(2, no_opening=True)),
                      ('prior_ok', snapshot(1, prior_only=True)), ('supported', snapshot(2, supported=True)),
                      ('bank_wrong', snapshot(2, supported=True, wrong_balance=True))]:
        (inputs / (name+'.sqlite3')).write_bytes(raw)
    refs(inputs)
    with closing(core.connect(data / 'workspace.sqlite')) as db:
        core.init(db)
        db.execute("insert into organization values('Synthetic audit only')")
        db.executemany('insert into funds values(?,?)', [(FUND, 'Synthetic fund'), ('AUDIT-G', 'Other synthetic fund')])
        ids = {}
        for role in ROLES:
            username = 'QA-' + role
            core.account(db, username, params[role], int(role == 'admin'))
            uid = db.execute('select id from users where name=?', (username,)).fetchone()[0]
            ids[role] = uid
            if role != 'admin':
                db.execute('insert into grants values(?,?,?)', (uid, FUND, role))
            if role == 'review':
                db.execute('insert into grants values(?,?,?)', (uid, 'AUDIT-G', role))
        live, controls = je_workspace.load(db, FUND)
        live['_rev'] = 7
        for bid, opening in [('A', 2000), ('B', 3500)]:
            records = synthetic(bid, 'Working '+bid, opening, 10, live=True)
            for store, items in records.items():
                for item in items:
                    if bid == 'B' and store != 'books':
                        item['id'] += 100
                live['stores'][store].extend(items)
        je_workspace.save(db, FUND, ids['prepare'], live, controls, 'QA baseline')
        db.commit()
    return dict(ids=ids, fund=FUND)


def fingerprint(work):
    dbpath = work / 'workspace' / 'workspace.sqlite'
    with closing(sqlite3.connect(dbpath.as_uri()+'?mode=ro', uri=True)) as db:
        db.execute('pragma query_only=1')
        db.execute('begin')
        assert db.execute('select name from organization').fetchall() == [('Synthetic audit only',)]
        tables = [x[0] for x in db.execute("select name from sqlite_master where type='table' order by name")]
        state = {}
        for t in tables:
            if t in ('sessions', 'audit'):
                continue
            assert t.replace('_', '').isalnum()
            # Hash full rows, including compressed JE data. Return only digests and row counts.
            rows = sorted(sha(repr(r).encode()) for r in db.execute('select * from "' + t + '"'))
            state[t] = [len(rows), sha(''.join(rows).encode())]
        log = [list(x) for x in db.execute('''select u.name, a.action, a.fund, a.note
                    from audit a left join users u on u.id=a.actor order by a.seq''')]
        return dict(state=state, audit=log, sessions=db.execute('select count(*) from sessions').fetchone()[0],
                    inputs={f.name:sha(f.read_bytes()) for f in (work/'inputs').iterdir()})


def validate(work, spec):
    file = work / spec['name']
    assert file.resolve().parent == work and file.suffix == '.xlsx'
    data = file.read_bytes()
    with ZipFile(BytesIO(data)) as archive:
        assert archive.testzip() is None
        assert not any('externalLinks' in n or n.lower().endswith('.bin') for n in archive.namelist())
    wb = load_workbook(BytesIO(data), data_only=False)
    cells = [c for sh in wb for row in sh for c in row]
    for c in cells:
        assert not c.hyperlink
        assert not any(tag in str(c.value) for tag in MARKERS)
    if spec['kind'] == 'shadow':
        assert all(c.data_type != 'f' for c in cells)
        assert {'Evidence','Journal','Trial balance','Openings','Reconciliation','Exceptions','Checks'} <= set(wb.sheetnames)
        ev = dict(list(wb['Evidence'].values)[1:])
        assert ev['signature'] == spec['signature']
        assert (ev['start'], ev['end'], ev['format'], ev['revision']) == (*DATES, spec['format'], 31)
        supported = spec.get('supported', False)
        current = 'supported.sqlite3' if supported else 'format%d.sqlite3' % spec['format']
        prior = 'prior_ok.sqlite3' if supported else 'prior.sqlite3'
        for field, source in [('hash', current), ('priorHash', prior),
                              ('Reference 1', REFS[0]), ('Reference 2', REFS[1])]:
            assert ev[field] == sha((work/'inputs'/source).read_bytes()), field
        delta = list(wb['Openings'].values)[1:]
        old = 1010 if supported else 1006
        assert sorted(delta) == [('Parallel Alpha','100',old,1010,1010,1010-old),
                                 ('Parallel Alpha','300',-old,-1010,-1010,old-1010)]
        bridge = sorted(list(wb['Opening bridge'].values)[1:])
        changes = list(wb['Prior journals'].values)[1:]
        legs = list(wb['Changed lines'].values)[1:]
        assert len(bridge) == 2
        for r in bridge:
            assert r[1] in ('100', '300')
            sign = 1 if r[1] == '100' else -1
            impact = sum(x[11] for x in legs if x[6] == r[1])
            assert r[2:] == (old*sign, 1010*sign, (1010-old)*sign, impact, 0)
            assert r[3] - r[2] == impact
        sources = list(wb['Cash replay'].values)[1:]
        banks = list(wb['Bank checkpoints'].values)[1:]
        if supported:
            assert changes == legs == []
            assert [s[1:6] for s in sources] == [('PAR-2','match',1,156,156), ('=1+2','match',1,3,3)]
            assert sorted(b[2:] for b in banks) == [
                ('pass','HKD',0,156,0,156,0,1), ('pass','USD',1010,0,3,1007,0,1)]
        else:
            assert len(sources) == 2 and all(s[2] == 'gap' for s in sources) and banks == []
            assert changes == [('Parallel Alpha','cash:1','changed','PAR-1','2026-01-31',2,6,'PAR-1','2026-01-31',2,10)]
            assert [(x[3], x[6], x[7], x[10], x[11]) for x in legs] == [
                ('prior','100','D',6,-6), ('prior','300','C',6,6),
                ('current','100','D',10,10), ('current','300','C',10,-10)]
        journal = list(wb['Journal'].values)[1:]
        expected = [('PAR-2',DATES[0],'100','HKD','D',156,20), ('PAR-2',DATES[0],'300','HKD','C',156,20),
                    ('=1+2',DATES[1],'100','USD','C',3,3), ('=1+2',DATES[1],'300','USD','D',3,3)]
        assert [r[1:8] for r in journal] == expected
        for i,r in enumerate(journal,2):
            assert r[0] == 'Parallel Alpha' and r[8] == 'R2 / Parallel JE / '+str(i) and r[9]
        assert wb['Journal']['B4'].data_type == 's'
        actual = sorted(list(wb['Trial balance'].values)[1:], key=lambda r:r[1])
        assert len(actual) == 2
        for i,(row, amounts) in enumerate(zip(actual, [(1010,20,3,1027),(-1010,3,20,-1027)]),3):
            assert row[3:7] == row[7:11] == amounts
            assert row[11] == 'R1 / Parallel TB / '+str(i)
            dr,cr = (sum(j[7] for j in journal if j[3]==row[1] and j[5]==side) for side in 'DC')
            assert row[3] + dr - cr == row[6]
        issues = list(wb['Exceptions'].values)[1:]
        if supported:
            assert issues == []
        else:
            assert sum(x[0]=='originalOpening' and x[3]=='difference' for x in issues)==2
            assert sum(x[0]=='cashSource' and x[3]=='gap' for x in issues)==2
            assert sum(x[0]=='previousJE' and x[3]=='difference' for x in issues)==1
        assert all('Working ' not in str(x.value) for x in cells)
    else:
        assert {'全科目 TB','期初依据','期前明细','序时账','原币发生','核对说明'} <= set(wb.sheetnames)
        assert all(wb['全科目 TB'][c+'2'].data_type=='f' for c in 'CDEF')
        assert wb.calculation.fullCalcOnLoad
        assert all('Parallel Alpha' not in str(x.value) for x in cells)
        values = load_workbook(BytesIO(data), data_only=True)
        tb = list(values['全科目 TB'].values)
        cents = lambda x: Decimal(str(x))*100
        assert [tuple(cents(n) for n in r[2:6]) for r in tb[1:3]] == [(2010,20,3,2027),(-2010,3,20,-2027)]
        assert [r[0] for r in tb[1:3]] == ['100','300']
        assert values['期前明细'].max_row == 3 and values['序时账'].max_row == 5
        assert [cents(r[10]) for r in list(values['序时账'].values)[1:]] == [2030,-2030,2027,-2027]
        assert [r[7] for r in list(values['序时账'].values)[1:]] == [156,156,3,3]
    return dict(sha256=sha(data), sheets=len(wb.sheetnames), size=len(data))


if __name__ == '__main__':
    mode, arg = sys.argv[1:]
    work = Path(arg).resolve(strict=True)
    if work.parent != BASE.resolve() or not work.name.startswith('run-') or not __debug__:
        raise SystemExit('Expected new verify-native08/run-* directory and assertions enabled')
    payload = json.load(sys.stdin)
    if mode == 'create':
        result = setup(work, payload)
    elif mode == 'fingerprint':
        result = fingerprint(work)
    elif mode == 'inspect':
        result = validate(work, payload)
    else:
        raise SystemExit('Unknown synthetic test mode')
    print(json.dumps(result, ensure_ascii=True))
