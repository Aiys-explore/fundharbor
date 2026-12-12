"""Rebuild only the locked Windows crypto runtime from local installed distributions."""
import argparse
import base64
import hashlib
from importlib.metadata import Distribution
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / 'runtime/Lib/site-packages'
LOCK = ROOT / 'crypto-lock.json'
PACKAGES = {'cryptography': '49.0.0', 'cffi': '2.1.0', 'pycparser': '3.0'}
BACKEND = '_cffi_backend.cp314-win_amd64.pyd'


def _local(path):
    if not path.is_absolute() or len(path.drive) != 2 or '..' in path.parts:
        raise ValueError('Use a local absolute directory')
    for part in (*reversed(path.parents), path):
        if part.is_symlink() or part.is_junction():
            raise ValueError('Runtime links are not allowed')
    return path


def _allowed(name):
    parts = name.split('/')
    if any(p in ('', '.', '..') or os.path.isreserved(p) or '\\' in p for p in parts):
        return False
    if name == BACKEND:
        return True
    for pkg, version in PACKAGES.items():
        if parts[0] == pkg and len(parts) > 1 and '__pycache__' not in parts:
            return name.endswith(('.py', '.pyd', '.pyi', '.h', '/py.typed', '/_c_ast.cfg'))
        if parts[0] == f'{pkg}-{version}.dist-info':
            return '/'.join(parts[1:]) in ('METADATA', 'WHEEL', 'licenses/LICENSE',
                                           'licenses/LICENSE.APACHE', 'licenses/LICENSE.BSD')
    return False


def _source(site):
    """Use the installed RECORD hashes as an additional check, without importing package code."""
    result = {}
    for pkg, version in PACKAGES.items():
        folder = f'{pkg}-{version}.dist-info'
        dist = Distribution.at(_local(site / folder))
        if dist.version != version or dist.name.lower() != pkg:
            raise ValueError('Local package mismatch: ' + pkg)
        for entry in dist.files or []:
            name = entry.as_posix()
            if not _allowed(name):
                continue
            data = _local(site / name).read_bytes()
            hashed = hashlib.sha256(data)
            b64 = base64.urlsafe_b64encode(hashed.digest()).decode('ascii').rstrip('=')
            if not entry.hash or entry.hash.mode != 'sha256' or entry.hash.value != b64 or entry.size != len(data):
                raise ValueError('Local RECORD mismatch: ' + name)
            result[name] = hashed.hexdigest()
        required = [pkg + '/__init__.py', folder + '/licenses/LICENSE', folder + '/METADATA']
        if not all(name in result for name in required):
            raise ValueError('Missing package or license: ' + pkg)
    if BACKEND not in result or 'cryptography/hazmat/bindings/_rust.pyd' not in result:
        raise ValueError('Missing Windows native code')
    return result


def _checked(folder, name, expected):
    if not _allowed(name):
        raise ValueError('Invalid runtime path')
    data = _local(folder / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError('Fingerprint mismatch: ' + name)
    return data


def install(source, destination, manifest):
    """Validate all inputs and all existing files before any copy. Never truncate."""
    missing = []
    for name, digest in manifest.items():
        _checked(source, name, digest)
        dest = _local(destination / name)
        if dest.exists():
            _checked(destination, name, digest)
        else:
            missing.append((name, digest))
    for name, digest in missing:
        data = _checked(source, name, digest)
        dest = _local(destination / name)
        dest.parent.mkdir(exist_ok=True, parents=True)
        with dest.open('xb') as out:
            out.write(data)
        _checked(destination, name, digest)
    return len(missing)


def _host():
    if (sys.version_info[:3] != (3, 14, 6) or sys.maxsize != 2**63 - 1 or
            Path(sys.executable).resolve() != ROOT / 'runtime/python.exe'):
        raise ValueError('Use the bundled 3.14.6 x64 interpreter')


def verify():
    _host()
    manifest = json.loads(LOCK.read_text('utf8'))
    for name, digest in manifest.items():
        _checked(SITE, name, digest)
    import cryptography
    import _cffi_backend
    import cffi
    import pycparser
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.exceptions import InvalidTag
    for mod in (cryptography, cffi, pycparser, _cffi_backend):
        if Path(mod.__file__).relative_to(SITE).as_posix() not in manifest:
            raise ValueError('Package outside the lock')
        # pycparser 3.0 reports "3.00" in the module and "3.0" in METADATA.
        version = PACKAGES['cffi' if mod is _cffi_backend else mod.__name__]
        if tuple(map(int, mod.__version__.split('.'))) != tuple(map(int, version.split('.'))):
            raise ValueError('Unexpected version')
    # AES-256-GCM, zero-length plaintext and AAD, NIST test vector.
    aes = AESGCM(bytes(32))
    tag = aes.encrypt(bytes(12), b'', b'')
    if tag.hex() != '530f8afbc74536b9a963b4f1c4cb738b' or aes.decrypt(bytes(12), tag, b'') != b'':
        raise ValueError('AES-256-GCM self-test failed')
    try:
        aes.decrypt(bytes(12), tag, b'x')
    except InvalidTag:
        return len(manifest)
    raise ValueError('GCM authentication self-test failed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--verify', action='store_true')
    modes.add_argument('--source', type=Path, help='installed CPython 3.14.6 x64 site-packages')
    args = parser.parse_args()
    _host()
    if args.source:
        local = _source(_local(args.source))
        manifest = json.loads(LOCK.read_text('utf8'))
        if manifest != local:
            raise ValueError('Local packages do not match crypto-lock.json')
        print('Added files:', install(args.source, SITE, manifest))
    print('Verified files:', verify(), 'AES-256-GCM OK')


if __name__ == '__main__':
    main()
