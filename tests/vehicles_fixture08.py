"""Local demo only. Seed synthetic permissions, read ledger evidence and parse actual downloads."""
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

command, directory, candidate, *args = sys.argv[1:]
work = Path(directory).resolve(strict=True)
qa = Path(__file__).resolve().parents[1] / '.qa' / 'vehicles-accept08'
root = Path(candidate).resolve(strict=True)
if (work.parent != qa or not work.name.startswith('run-')
        or Path(sys.executable).resolve() != root / 'runtime' / 'python.exe'):
    raise ValueError('Unexpected QA directory or runtime')
dbfile = work / 'demo' / 'training.sqlite'
fund_name = 'Keel Opportunities'


def seed():
    import business
    import core
    import demo
    import team
    import operations
    import vehicles
    for module in (business, core, demo, operations, team, vehicles):
        if Path(module.__file__).resolve().parent != root / 'app':
            raise ValueError('Unexpected module location')
    dbfile.parent.mkdir(exist_ok=False)
    db = core.connect(dbfile)
    try:
        core.init(db)
        demo.setup(db)
        org = core.one(db, 'select name from organization')['name']
        assert '样例' in org
        f = core.one(db, 'select id from funds where name=?', fund_name)['id']
        owner = core.one(db, 'select id,admin from users where admin=1')
        today = team.today()
        db.execute('begin immediate')

        def admin(path, **kw):
            return business.dispatch(db, owner, path, dict(fund=f, reason='VH08 demo controls', **kw))

        def duty(name, scope, limit=''):
            person = core.one(db, 'select id from users where name=?', name)['id']
            return admin('duty_grant', uid=person, role='review', scope=scope,
                         start=today, end=today, limit=limit)['id']

        policy = admin('team_limit', threshold='3500000', version=0)
        roles = dict(selfReview=duty('经办01', 'operations'), ledger=duty('分发03', 'ledger'),
                     short=duty('分发03', 'operations', '3499999.99'),
                     full=duty('分发03', 'operations', '3500000'),
                     exitShort=duty('分发03', 'operations', '2499999.99'),
                     exitExact=duty('分发03', 'operations', '2500000'))
        db.commit()
        return dict(fund=f, duties=roles, threshold=policy['threshold'], day=today)
    finally:
        db.close()


def evidence():
    with sqlite3.connect(dbfile.resolve(strict=True).as_uri() + '?mode=ro', uri=True) as db:
        def rows(sql, *params):
            return db.execute(sql, params).fetchall()
        f, = rows('select id from funds where name=?', fund_name)[0]
        ledger = {}
        for table in ('actions', 'revisions', 'postings'):
            records = rows('select * from ' + table + ' order by rowid')
            ledger[table] = [len(records), hashlib.sha256(json.dumps(records).encode()).hexdigest()]
        log = rows("""select a.action,b.number,u.name,a.note from audit a
                      join users u on u.id=a.actor left join vehicle_batches b on b.id=a.ref
                      where a.fund=? and a.action like '%载体%' order by a.seq""", f)
        batches = rows("""select b.number,r.accepted,b.signature,r.seal from vehicle_batches b
                          left join vehicle_reviews r on b.id=r.batch where b.fund=? order by b.rowid""", f)
        sources = rows("""select a.number,p.seq,a.version from actions a left join postings p on p.item=a.id
                          where a.fund=? and a.kind='op' order by a.rowid""", f)
        return dict(ledger=ledger, log=[[a, b, u, json.loads(note)['sha256']] for a, b, u, note in log],
                    batches=batches, sources={n: [s, v] for n, s, v in sources},
                    outside=rows('select count(*) from vehicle_batches where fund<>?', f)[0][0])


def workbook(filename):
    import openpyxl
    if not Path(openpyxl.__file__).resolve().is_relative_to(root / 'runtime'):
        raise ValueError('Unexpected XLSX reader')
    file = (work / filename).resolve(strict=True)
    if file.parent != work or file.suffix != '.xlsx':
        raise ValueError('Unexpected download')
    book = openpyxl.load_workbook(file, read_only=True, data_only=False)
    result = {}
    try:
        for sheet in book:
            data = []
            for row in sheet:
                if any(cell.data_type in ('f', 'e') for cell in row):
                    raise ValueError('Formula or error cell in ' + sheet.title)
                data.append([cell.value for cell in row])
            result[sheet.title] = data
    finally:
        book.close()
    return result


if __name__ == '__main__':
    print(json.dumps(dict(seed=seed, evidence=evidence, workbook=workbook)[command](*args)))
