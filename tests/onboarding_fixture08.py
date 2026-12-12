"""Isolated demo seed, native snapshot round trip and independent SQLite checks."""
import hashlib
import io
import json
import sqlite3
import sys
from contextlib import closing, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'onboard08'
FUND = '示例成长二期'
BOOK = 'ONBOARD08'
FILES = ('agreement-v1.pdf', 'kyc-proof.png', 'agreement-v2.pdf')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def originals(folder):
    import pymupdf
    folder.mkdir()
    for index, name in enumerate(FILES):
        with pymupdf.open() as doc:
            page = doc.new_page(width=420, height=140)
            page.insert_text((24, 38), 'ONBOARD08 | SYNTHETIC ONLY | LP-01')
            page.insert_text((24, 70), name + ' | 2026-01-01')
            page.insert_text((24, 102), 'No real person, signature, identity or authority.')
            raw = page.get_pixmap().tobytes('png') if index == 1 else doc.tobytes()
            with (folder / name).open('xb') as f:
                f.write(raw)


def baseline(db, fund):
    # Compare all original investor relationships and KYC decisions, including the payloads.
    records = db.execute("""select id,kind,number,payload,version,status,reviewer from actions
                            where fund=? and (kind='interest' or
                            (kind='op' and json_extract(payload,'$.type')='kyc')) order by id""", (fund,)).fetchall()
    assert len(records) == 6 and all(r[5] == 'approved' for r in records)
    return sha(json.dumps([tuple(row) for row in records]).encode())


def seed(work):
    import core
    import demo
    import je_workspace
    folder = work / 'demo'
    folder.mkdir()
    originals(work / 'inputs')
    with closing(core.connect(folder / 'training.sqlite')) as db:
        core.init(db)
        demo.setup(db)
        fund = db.execute('select id from funds where name=?', (FUND,)).fetchone()[0]
        maker = db.execute("select user from grants where fund=? and role='prepare'", (fund,)).fetchone()[0]
        doc, control = je_workspace.load(db, fund)
        assert doc['_rev'] == 0 and not doc['stores']['books']
        doc['_rev'] = 1
        tb = dict(date='2025-12-31', status='verified',
                  rows=[dict(code='100', cents=1000), dict(code='300', cents=-1000)])
        doc['stores'].update(
            books=[dict(id=BOOK, name='Onboard 08', period_kind='month')],
            coa=[dict(book_id=BOOK, code=k, name=n) for k, n in [('100', '银行存款'), ('300', '期初权益')]],
            meta=[dict(id=1, book_id=BOOK, key='historical_opening_tb', value=tb)])
        db.execute('begin immediate')
        je_workspace.save(db, fund, maker, doc, control, 'Synthetic verified TB only')
        db.commit()
        assert not db.execute('select 1 from postings where fund=?', (fund,)).fetchone()
        return dict(fundName=FUND, book=BOOK, tb=tb, originalRecords=baseline(db, fund),
                    files={f: sha((work / 'inputs' / f).read_bytes()) for f in FILES})


def inspect(work, file):
    assert file.is_file() and file.resolve().is_relative_to(work)
    with closing(sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)) as db:
        fund = db.execute('select id from funds where name=?', (FUND,)).fetchone()[0]
        audit = db.execute("""select a.action, g.role, count(*) from audit a join signing_files s
                              on a.ref=s.id and a.fund=s.fund join grants g on g.user=a.actor and g.fund=a.fund
                              where a.fund=? group by a.action,g.role order by a.action,g.role""", (fund,)).fetchall()
        files = db.execute("""select s.sha256,s.cipherhash,s.encrypted,r.accepted,s.maker!=r.reviewer
                              from signing_files s left join signing_reviews r on s.id=r.document
                              where s.fund=? order by s.sha256""", (fund,)).fetchall()
        copies = [(work / 'inputs' / f).read_bytes() for f in FILES]
        actions = db.execute("""select a.number,a.status,a.version,a.creator!=a.reviewer,p.actor=a.reviewer,
                                p.day,json_extract(a.payload,'$.amount') from actions a
                                left join postings p on p.item=a.id and p.fund=a.fund
                                where a.fund=? and a.kind='manual' order by p.day""", (fund,)).fetchall()
        return dict(integrity=db.execute('pragma integrity_check').fetchone()[0],
                    foreignKeys=len(db.execute('pragma foreign_key_check').fetchall()),
                    sessions=db.execute('select count(*) from sessions').fetchone()[0],
                    originalRecords=baseline(db, fund), audit=audit, postings=actions,
                    digests=[row[0] for row in files],
                    encrypted=all(sha(blob) == cipherhash and blob not in copies and sha(blob) != digest
                                  for digest, cipherhash, blob, _, _ in files),
                    independent=all(accepted == distinct == 1 for _, _, _, accepted, distinct in files),
                    plaintextFound=any(raw in file.read_bytes() for raw in copies))


def restore(work):
    from snapshot import snapshot
    src = work / 'demo' / 'training.sqlite'
    backup = work / 'backup' / 'synthetic.sqlite'
    dst = work / 'restored' / 'training.sqlite'
    assert src.resolve().is_relative_to(work) and not backup.parent.exists() and not dst.parent.exists()
    before = inspect(work, src)
    # Use the shipped backup and restore function with the training filename at both ends.
    with redirect_stdout(io.StringIO()):
        snapshot(src, backup)
        snapshot(backup, dst)
    return dict(source=before, backup=inspect(work, backup), restored=inspect(work, dst))


def paper(work, kind):
    from openpyxl import load_workbook
    path = work / 'downloads' / (kind + '.xlsx')
    assert path.resolve().is_relative_to(work)
    with closing(load_workbook(path, read_only=True, data_only=True)) as wb:
        ev = dict(wb['Evidence'].values)
        return dict(sheets=wb.sheetnames, evidence=ev, holdings=wb['Holdings'].max_row - 1,
                    rows=list(wb['Balances'].values)[1:], sha256=sha(path.read_bytes()))


if __name__ == '__main__':
    command, raw = sys.argv[1:]
    work = Path(raw).resolve(strict=True)
    if (QA.resolve() != QA or work.parent != QA or not work.name.startswith('run-')
            or not work.is_dir() or Path.cwd().resolve() != ROOT):
        raise SystemExit('Expected a new local onboarding run in the independent repository')
    if any(f.is_symlink() or f.is_junction() for f in work.rglob('*')):
        raise SystemExit('Linked paths are not supported')
    if command == 'seed':
        result = seed(work)
    elif command == 'papers':
        result = [paper(work, kind) for kind in ('opening', 'fx')]
    elif command == 'restore':
        result = restore(work)
    elif command == 'inspect':
        result = inspect(work, work / 'restored' / 'training.sqlite')
    else:
        raise SystemExit('Unknown operation')
    print(json.dumps(result, ensure_ascii=True))
