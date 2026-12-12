"""Copy one local workspace using the SQLite snapshot API. Restore only to a new directory."""
import argparse
from contextlib import closing
from datetime import datetime
import sqlite3
from pathlib import Path
import secrets

ROOT=Path(__file__).resolve().parent.parent

def snapshot(src, dest):
    if not src.is_file():
        raise SystemExit('Workspace not found. Initialize it before backup.')
    with closing(sqlite3.connect(src.resolve().as_uri()+'?mode=ro',uri=True,timeout=8)) as source:
        if source.execute("select count(*) from organization").fetchone()[0]!=1:
            raise SystemExit('Workspace is empty.')
        dest.parent.mkdir(exist_ok=True,parents=True)
        dest.touch(exist_ok=False)
        with closing(sqlite3.connect(dest)) as target:
            source.backup(target)
            target.execute('delete from sessions')
            target.commit()
            if target.execute('pragma integrity_check').fetchall()!=[('ok',)] or target.execute('pragma foreign_key_check').fetchall():
                raise SystemExit('Backup could not be verified. Do not use.')
    print('Verified: '+str(dest))

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--base',type=Path,default=ROOT)
    parser.add_argument('--restore',type=Path)
    args=parser.parse_args()
    db=args.base/'data/workspace.sqlite'
    if args.restore:
        if db.parent.exists():
            raise SystemExit('Restore requires a fresh program folder without data.')
        snapshot(args.restore,db)
    else:
        name='workspace-'+datetime.now().strftime('%Y%m%d-%H%M%S')+'-'+secrets.token_hex(3)+'.sqlite'
        snapshot(db,args.base/'backups'/name)
