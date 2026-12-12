"""Reconstruct a private, isolated Windows runtime from pinned upstream archives.

Run on Windows x64. Existing runtime directories are never overwritten.
Only Python standard library modules are needed to prepare the runtime.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import ssl
import struct
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SPECS = json.loads((ROOT / 'dependencies.json').read_text(encoding='utf8'))
SITE = 'Lib/site-packages/'
UPSTREAM = {'www.python.org', 'files.pythonhosted.org', 'nodejs.org'}
INPUTS = ('python', 'node', 'openpyxl', 'et_xmlfile', 'lxml', 'typing_extensions',
          'pymupdf', 'pywin32', 'cryptography', 'pycparser', 'cffi')


def require(ok, label):
    if not ok:
        raise ValueError(label)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def local(path):
    path = path.absolute()
    for p in (*reversed(path.parents),path):
        require(not p.is_symlink() and not p.is_junction(),'Use a local folder without links')
    require(len(path.drive)==2 and '..' not in path.parts,'Use a local Windows drive')
    return path


def destination(root, name):
    require('\\' not in name and not name.startswith('/') and
            all(part not in ('', '.', '..') and not os.path.isreserved(part) for part in name.split('/')),
            'Invalid archive entry')
    return local(root.joinpath(*PurePosixPath(name).parts))


def write(root, name, data):
    path = destination(root, name)
    path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('xb') as stream:
        stream.write(data)


def get(name, cache, offline):
    spec=SPECS[name]
    url=urllib.parse.urlsplit(spec['url'])
    require(url.scheme=='https' and url.netloc in UPSTREAM and url.path.split('/')[-1]==spec['path'],
            'Unapproved distribution source for '+name)
    target=destination(cache, spec['path'])
    if not target.exists():
        require(not offline, 'Missing offline input '+spec['path'])
        with urllib.request.urlopen(spec['url'], timeout=140, context=ssl.create_default_context()) as response:
            final=urllib.parse.urlsplit(response.geturl())
            require(final.scheme=='https' and final.netloc in UPSTREAM, 'Unexpected download redirect')
            data=response.read(spec['size']+1)
        require(len(data)==spec['size'] and sha(data)==spec['sha256'], 'Digest mismatch for '+name)
        write(cache,spec['path'],data)
    require(target.is_file() and target.stat().st_size==spec['size']
            and sha(target.read_bytes())==spec['sha256'], 'Corrupt input '+name)
    print('Verified',spec['path'],flush=True)
    return target


def x64(raw):
    if raw[:2]!=b'MZ' or len(raw)<100:
        return False
    offset=struct.unpack_from('<I',raw,60)[0]
    return raw[offset:offset+6]==b'PE\x00\x00\x64\x86'


def pin(name):
    return json.loads((ROOT/(name+'-lock.json')).read_text(encoding='utf8'))


def build(inputs, folder):
    # Standard archives, upstream binaries untouched. Keep the interpreter isolated.
    with zipfile.ZipFile(inputs['python']) as z:
        for f in z.namelist():
            if f in ('python314._pth','pythonw.exe','pythonw._pth','python.cat'):
                continue
            raw=z.read(f)
            if f.endswith(('.exe','.pyd','.dll')):
                require(x64(raw),'Not x64: '+f)
            write(folder, f, raw)
    paths=['python314.zip','.','DLLs','Lib','Lib\\site-packages','..\\app','..\\app\\engines',
           'Lib\\site-packages\\win32','Lib\\site-packages\\win32\\lib']
    write(folder,'python314._pth',('\n'.join(paths)+'\n').encode('ascii'))
    node_license='LICENSE-node-v24.18.0.txt'
    with zipfile.ZipFile(inputs['node']) as z:
        node=z.read('node-v24.18.0-win-x64/node.exe')
        require(x64(node), 'Expected Node x64')
        write(folder,'je-node.exe',node)
        write(folder,node_license,z.read('node-v24.18.0-win-x64/LICENSE').replace(b'\r\n',b'\n'))
    for pkg in ('openpyxl','et_xmlfile','lxml','typing_extensions'):
        with zipfile.ZipFile(inputs[pkg]) as z:
            for name in z.namelist():
                if name.endswith('/') or name.endswith('.pyc'):
                    continue
                data=z.read(name)
                if name.endswith(('.dll','.pyd')):
                    require(x64(data),'Not x64: '+name)
                write(folder, SITE+name,data)
    for group,pkgs in [('crypto',('cryptography','pycparser','cffi')),('pdf',('pymupdf',)),('office',('pywin32',))]:
        wanted=pin(group)
        for pkg in pkgs:
            with zipfile.ZipFile(inputs[pkg]) as z:
                for entry in z.namelist():
                    if group=='office':
                        name='DLLs/'+Path(entry).name if entry.startswith('pywin32_system32/') else SITE+entry
                    else:
                        name=entry
                    if name not in wanted:
                        continue
                    raw=z.read(entry)
                    require(sha(raw)==wanted[name], 'Unrecognized wheel member '+entry)
                    if name.endswith(('.dll','.pyd')):
                        require(x64(raw),'Not x64: '+name)
                    write(folder, name if group=='office' else SITE+name,raw)
                    del wanted[name]
        require(not wanted, 'Required files missing: '+', '.join(wanted))
    for name,expected in pin('je')['source'].items():
        require(name.startswith('runtime/') and sha(destination(folder,name[8:]).read_bytes())==expected,
                'Node or license digest failed')


def verify():
    root=local(ROOT/'runtime')
    require(root.is_dir(),'Run Prepare Windows.cmd first')
    for group in ['crypto','pdf','office']:
        for name,h in pin(group).items():
            rel=name if group=='office' else SITE+name
            require(sha(destination(root,rel).read_bytes())==h,'Runtime mismatch '+rel)
    locked=pin('je')
    for path,h in {**locked['source'],**locked['port']}.items():
        require(sha(destination(ROOT,path).read_bytes())==h,'Review JE component '+path)
    for executable in ('python.exe','python314.dll','je-node.exe'):
        require(x64((root/executable).read_bytes()),'Unexpected architecture '+executable)
    py=str(root/'python.exe')
    subprocess.run([py,'-B','-c',"import sys, sqlite3, openpyxl, lxml.etree, pymupdf, office_worker, core, server; "
                    "assert sys.flags.isolated and sys.flags.no_site and sys.version_info[:3]==(3,14,6); "
                    "db=core.connect(':memory:'); core.init(db); db.close(); server.verify_je()"],cwd=ROOT,check=True)
    subprocess.run([py,'-B','tools/crypto_runtime.py','--verify'],cwd=ROOT,check=True)
    print('FundHarbor runtime verified.')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--offline',action='store_true',help='Use verified cached packages only')
    parser.add_argument('--cache',type=Path,default=ROOT/'.downloads')
    parser.add_argument('--verify',action='store_true')
    args=parser.parse_args()
    require(os.name=='nt' and sys.version_info[:2]>=(3,13) and sys.maxsize==2**63-1 and __debug__,
            'Run on Windows x64 with Python 3.13+ or double-click Prepare Windows.cmd')
    local(ROOT)
    if not args.verify and not (ROOT/'runtime').exists():
        cache=local(args.cache)
        cache.mkdir(parents=True,exist_ok=True)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            inputs=dict(zip(INPUTS,pool.map(lambda n:get(n,cache,args.offline),INPUTS)))
        stage=Path(tempfile.mkdtemp(prefix='.runtime-',dir=ROOT))
        build(inputs,stage)
        stage.rename(ROOT/'runtime')
    verify()


if __name__=='__main__':
    main()
