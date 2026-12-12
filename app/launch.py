"""Isolated entry point for both the bundled and a matching installed interpreter."""
from pathlib import Path
import sys

APP=Path(__file__).resolve().parent
RUNTIME=APP.parent/'runtime'

def main():
    if (sys.implementation.name!='cpython' or sys.version_info[:2]!=(3,14)
            or sys.maxsize!=2**63-1 or getattr(sys,'abiflags','') or not sys.flags.isolated or not sys.flags.no_site):
        return 72
    # -I -S excludes the working directory, PYTHONPATH and installed site packages.
    site=RUNTIME/'Lib'/'site-packages'
    for folder in (APP,APP/'engines',site,site/'win32',site/'win32'/'lib',RUNTIME/'DLLs'):
        if str(folder) not in sys.path:
            sys.path.append(str(folder))
    if sys.argv[1:]==['--probe']:
        import office_worker
        office_worker.check_storage()
        return 0
    if sys.argv[1:] in (['--word'],['--draft']):
        import office_worker
        if sys.argv[1]=='--word':
            office_worker.word(Path.cwd())
        else:
            office_worker.save(Path.cwd())
        return 0
    import server
    server.main()
    return 0

if __name__=='__main__':
    raise SystemExit(main())
