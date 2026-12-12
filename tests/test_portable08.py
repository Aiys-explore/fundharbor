"""Synthetic Windows workspaces only. All files stay under .qa/portable08."""
import base64
from contextlib import closing, redirect_stderr, redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa/portable08'
HOST = ROOT / 'runtime/python.exe'
sys.path.insert(0, str(ROOT / 'app'))
sys.path.insert(0, str(ROOT / 'tools'))
import core
import flow
import signing
import team
import portable_backup as pb
import crypto_runtime as runtime


def secret():
    return secrets.token_urlsafe(30)


def fixture(root, signed=True):
    data = root / 'data'
    data.mkdir(parents=True)
    path = data / 'workspace.sqlite'
    login = secret()
    with closing(core.connect(path)) as db:
        core.init(db)
        db.execute("insert into organization values('ONLY-SYNTHETIC-PORTABLE08')")
        db.execute("insert into funds values('F','Synthetic')")
        for uid, duty in [('a', 'admin'), ('m', 'prepare'), ('r', 'review'), ('q', 'read'), ('i', 'ir')]:
            db.execute('insert into users(id,name,admin) values(?,?,?)', (uid, 'Test-' + uid, uid == 'a'))
            if uid != 'a':
                db.execute("insert into grants values(?,'F',?)", (uid, duty))
        salt = secrets.token_bytes(16).hex()
        db.execute("update users set salt=?,pw=? where id='r'", (salt, core.hashpw(login, salt)))
        old = secret()
        for user, token in [('q', old), ('r', secret()), ('m', secret())]:
            db.execute('insert into sessions values(?,?,4102444800)', (core.digest(token.encode()), user))
        duty = team.admin(db, dict(id='a', admin=True), 'F', 'duty_grant',
                          dict(uid='q', role='review', scope='investor', start=team.today(), end=team.today(),
                               reason='Synthetic', limit='120.00'))['id']
        team.actor(db, 'F', 'read', dict(id='q'), 'switch_duty', dict(id=duty, _session=old))
        # Stale choice with no session is NOT cleaned by release_role.
        db.execute("insert into role_choices values(?,'F','q',?)", (core.digest(secret().encode()), duty))
        if signed:
            _documents(db, old, duty)
    return path, login, old


def call(db, action, who, role, **params):
    return signing.handle(db, dict(id=who), role, 'F', 'signing_' + action,
                          dict(fund='F', asUser=who, asDuty='', _session='') | params)


def _documents(db, token, duty):
    import pymupdf
    payload = flow.interest(dict(kind='LP', commit='100.00', name='Test LP', code='LP08', rate='1',
                                 effective='2025-01-02', clause='Synthetic'))
    item = flow.create(db, 'F', 'm', 'interest', 'LP08', payload)
    flow.change(db, 'F', 'r', 'review', 'decision', dict(id=item['id'], version=1, accept=True))
    lp = call(db, 'overview', 'm', 'prepare')['contracts'][0]
    previous = ''
    for v, decision in enumerate([True, False, True, None], 1):
        with pymupdf.open() as doc:
            doc.new_page().insert_text((16, 30), 'Synthetic v%d' % v)
            raw = doc.tobytes()
        row = call(db, 'submit', 'm', 'prepare', interest=lp['id'], contractStamp=lp['stamp'],
                   kind='contract', series='MAIN', previous=previous, filename='合成.pdf',
                   signed='2025-01-01', effective='2025-01-02', parties='Synthetic',
                   file=base64.b64encode(raw).decode(), sha256=core.digest(raw))
        previous = row['id']
        ref = dict(id=previous, signature=row['signature'])
        if v == 1:
            call(db, 'download', 'r', 'review', **ref)
            call(db, 'review', 'q', 'review', **ref, accept=True, _session=token, asDuty=duty)
        elif decision is not None:
            call(db, 'review', 'r', 'review', **ref, accept=decision, note='Synthetic decision')


def fingerprint(path):
    return (path.stat().st_mtime_ns, sha256(path.read_bytes()).digest(), sorted(p.name for p in path.parent.iterdir()))


def rows(db, table):
    return [tuple(r) for r in db.execute('select rowid,* from ' + table + ' order by rowid')]


def scratch():
    QA.mkdir(exist_ok=True, parents=True)
    td = tempfile.TemporaryDirectory(dir=QA, prefix='synthetic-')
    return td, Path(td.name)


class Portable(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        td, folder = scratch()
        cls.addClassCleanup(td.cleanup)
        cls.base = folder / '合成 工作区'
        cls.path, cls.login, cls.old = fixture(cls.base)
        cls.before = fingerprint(cls.path)
        cls.key = secret()
        cls.pack = folder / '双岗 验证.fhb'
        cls.count = pb.backup(cls.base, cls.pack, cls.key)
        cls.encrypted = cls.pack.read_bytes()

    def setUp(self):
        td, self.tmp = scratch()
        self.addCleanup(td.cleanup)
        self.target = self.tmp / '新 工作区'
        self.candidate = self.tmp / 'test.fhb'

    def tearDown(self):
        self.assertEqual(self.before, fingerprint(self.path))
        self.assertTrue(self.pack.read_bytes() == self.encrypted)

    def reject(self, func, *args):
        with self.assertRaises(pb.BackupError):
            func(*args)

    def test_roundtrip_password_roles_originals_and_history(self):
        self.assertEqual(4, self.count)
        self.assertEqual(4, pb.verify(self.pack, self.key))
        self.assertEqual(4, pb.restore(self.pack, self.target, self.key))
        out = self.target / 'data/workspace.sqlite'
        self.assertEqual([out], list(out.parent.iterdir()))
        self.assertEqual([out.parent], list(self.target.iterdir()))
        self.assertNotIn(core.digest(self.old.encode()).encode(), out.read_bytes())
        with closing(core.connect(':memory:')) as source, closing(core.connect(out)) as restored:
            image = self.path.read_bytes()
            source.deserialize(image[:18] + b'\1\1' + image[20:])
            for (name,) in source.execute("select name from sqlite_schema where type='table'"):
                if name in ('role_choices', 'sessions'):
                    self.assertTrue(rows(source, name))
                    self.assertFalse(rows(restored, name))
                else:
                    self.assertTrue(rows(source, name) == rows(restored, name), name)
            self.assertEqual('ok', restored.execute('pragma integrity_check').fetchone()[0])
            self.assertFalse(restored.execute('pragma foreign_key_check').fetchall())
            with self.assertRaises(core.Error):
                core.identity(restored, self.old)
            self.assertEqual('read', team.actor(restored, 'F', 'read', dict(id='q'), 'state',
                                               dict(_session=self.old))['role'])
            core.init(restored)
            info, token = core.auth(restored, 'login', dict(user='Test-r', password=self.login), '', '')
            self.assertEqual('r', info['id'])
            docs = call(restored, 'overview', 'r', 'review', _session=token)['rows']
            self.assertEqual(['pending', 'approved', 'returned', 'approved'], [r['status'] for r in docs])
            approved = dict(id=docs[1]['id'], signature=docs[1]['signature'])
            for who, role in [('m', 'prepare'), ('q', 'read'), ('i', 'ir')]:
                with self.assertRaises(core.Error) as denied:
                    call(restored, 'download', who, role, **approved)
                self.assertEqual(403, denied.exception.status)
            self.assertNotIn('signature', call(restored, 'overview', 'q', 'read')['rows'][1])
            duty = team.duties(restored, 'F', 'q')[0]['id']
            new_token = secret()
            restored.execute("insert into sessions values(?,'q',4102444800)", (core.digest(new_token.encode()),))
            ctx = team.actor(restored, 'F', 'read', dict(id='q'), 'switch_duty', dict(id=duty, _session=new_token))
            self.assertEqual(('review', 'investor', 12000), (ctx['role'], ctx['scope'], ctx['limit']))
            data, _ = call(restored, 'download', 'q', 'review', _session=new_token, asDuty=duty, **approved)
            self.assertEqual(docs[1]['sha256'], core.digest(data))
            for row in docs:
                ref = dict(id=row['id'], signature=row['signature'], _session=token)
                if row['status'] == 'returned':
                    with self.assertRaises(core.Error):
                        call(restored, 'download', 'r', 'review', **ref)
                else:
                    original, _ = call(restored, 'download', 'r', 'review', **ref)
                    self.assertEqual(row['sha256'], core.digest(original))
        self.assertEqual(4, pb.backup(self.target, self.candidate, self.key))

    def test_random_salt_nonce_and_no_plaintext(self):
        with patch.object(pb.hashlib, 'scrypt', wraps=pb.hashlib.scrypt) as kdf:
            pb.backup(self.base, self.candidate, self.key)
        params = kdf.call_args.kwargs
        self.assertEqual((2**17, 8, 1, 32), tuple(params[x] for x in ('n', 'r', 'p', 'dklen')))
        other = self.candidate.read_bytes()
        self.assertEqual(len(self.encrypted), len(other))
        self.assertTrue(self.encrypted[8:40] != other[8:40])
        self.assertTrue(self.encrypted[40:52] != other[40:52])
        self.assertTrue(self.encrypted[52:] != other[52:])
        for value in (b'SQLite format 3', b'ONLY-SYNTHETIC-PORTABLE08', b'%PDF-', self.key.encode()):
            self.assertFalse(value in other)

    def test_wrong_secret_never_writes(self):
        self.reject(pb.verify, self.pack, secret())
        self.reject(pb.restore, self.pack, self.target, secret())
        self.assertFalse(self.target.exists())

    def test_tamper_header_cipher_tag_and_length(self):
        for pos in (0, 7, 8, 40, 52, -1):
            b = bytearray(self.encrypted)
            b[pos] ^= 1
            path = self.tmp / ('bad%d.fhb' % pos)
            path.write_bytes(b)
            self.reject(pb.restore, path, self.target, self.key)
        for i, data in enumerate((b'', b'SQLite format 3\0', self.encrypted[:60], self.encrypted[:-1],
                                  self.encrypted + b'x', self.encrypted + self.encrypted)):
            path = self.tmp / ('size%d.fhb' % i)
            path.write_bytes(data)
            self.reject(pb.restore, path, self.target, self.key)
        self.assertFalse(self.target.exists())

    def test_reject_wrong_file_types_and_over_limit_before_kdf(self):
        self.candidate.write_bytes(b'PK\x03\x04' + b'X' * 500)
        with patch.object(pb.hashlib, 'scrypt', side_effect=AssertionError):
            self.reject(pb.verify, self.candidate, self.key)
            self.reject(pb.verify, self.path, self.key)
            self.reject(pb.backup, self.base, self.tmp / 'x.zip', self.key)
            with patch.object(pb, 'MAX_BYTES', 1024):
                self.reject(pb.verify, self.pack, self.key)
                self.reject(pb.backup, self.base, self.tmp / 'limit.fhb', self.key)
        self.assertEqual([self.candidate], list(self.tmp.iterdir()))

    def test_exclusive_new_output_empty_target_only(self):
        self.candidate.write_bytes(b'keep')
        self.reject(pb.backup, self.base, self.candidate, self.key)
        self.assertEqual(b'keep', self.candidate.read_bytes())
        self.target.mkdir()
        (self.target / 'data').mkdir()
        self.reject(pb.restore, self.pack, self.target, self.key)
        self.assertFalse(list((self.target / 'data').iterdir()))
        self.reject(pb.restore, self.pack, self.tmp, self.key)
        empty = self.tmp / 'empty'
        empty.mkdir()
        pb.restore(self.pack, empty, self.key)
        image = empty / 'data/workspace.sqlite'
        before = fingerprint(image)
        self.reject(pb.restore, self.pack, empty, self.key)
        self.assertEqual(before, fingerprint(image))

    def test_unsafe_paths_refused_locally(self):
        bad = ['', 'data', 'x.fhb', r'C:x.fhb', r'\\invalid\folder\x.fhb', r'\\?\C:\file.fhb',
               r'\\.\CON', 'file:///x.fhb', str(self.tmp / 'NUL.fhb'), str(self.tmp / 'sub/../x.fhb'),
               str(self.tmp / 'test:ads.fhb'), str(self.tmp / 'a.') + r'\x.fhb', str(self.tmp / 'x.fhb '),
               str(self.tmp / 'x*name.fhb'), str(self.tmp / 'bad\x00name.fhb')]
        with patch.object(pb.hashlib, 'scrypt', side_effect=AssertionError):
            for path in bad:
                self.reject(pb.backup, self.base, path, self.key)
                self.reject(pb.restore, self.pack, path, self.key)
            self.reject(pb.backup, self.base, self.base / 'data/extra.fhb', self.key)
        self.assertEqual([], list(self.tmp.iterdir()))

    def test_open_and_sidecar_sources_refused(self):
        src = self.tmp / 'source'
        path, _, _ = fixture(src, False)
        with closing(core.connect(path)) as db:
            db.execute("insert into audit(action) values('synthetic')")
            before = fingerprint(path)
            self.reject(pb.backup, src, self.candidate, self.key)
            self.assertEqual(before, fingerprint(path))
        for suffix in ('-wal', '-shm', '-journal'):
            base = self.tmp / suffix
            file, _, _ = fixture(base, False)
            sidecar = file.with_name(file.name + suffix)
            sidecar.write_bytes(b'keep')
            self.reject(pb.backup, base, self.candidate, self.key)
            self.assertEqual(b'keep', sidecar.read_bytes())
        self.assertFalse(self.candidate.exists())

    def test_without_originals_no_dpapi_needed(self):
        src = self.tmp / 'without'
        fixture(src, False)
        with patch.object(signing, '_unprotect', side_effect=AssertionError):
            self.assertEqual(0, pb.backup(src, self.candidate, self.key))
            self.assertEqual(0, pb.verify(self.candidate, self.key))
            self.assertEqual(0, pb.restore(self.candidate, self.target, self.key))

    def test_dpapi_failure_even_for_superseded_or_returned(self):
        unprotect = signing._unprotect
        n = 0
        def fail_second(*args):
            nonlocal n
            n += 1
            if n == 2:
                raise core.Error(503, signing.PROTECTION)
            return unprotect(*args)
        for func, args in [(pb.backup, (self.base, self.candidate)), (pb.verify, (self.pack,)),
                           (pb.restore, (self.pack, self.target))]:
            n = 0
            with patch.object(signing, '_unprotect', side_effect=fail_second):
                with self.assertRaisesRegex(pb.BackupError, 'DPAPI'):
                    func(*args, self.key)
            self.assertEqual(2, n)
            self.assertFalse(self.candidate.exists())
            self.assertFalse(self.target.exists())

    def test_bad_source_schema_fk_evidence_and_integrity(self):
        mutations = [
            "delete from organization",
            "insert into grants values('NONE','F','prepare')",
            "create trigger extra after delete on sessions begin delete from users; end",
            "drop trigger signing_reviews_no_update; update signing_reviews set note='bad'",
            "drop trigger audit_noupdate; update audit set note='{}' where action='提交签约档案'",
            "drop trigger signing_files_no_update; update signing_files set encrypted=x'00'",
            "drop trigger audit_noupdate; update audit set actor='missing' where action='下载签约原件'",
            "update duties set uid='m'",
            "pragma ignore_check_constraints=on; update grants set role='invalid'",
        ]
        for i, sql in enumerate(mutations):
            root = self.tmp / str(i)
            (root / 'data').mkdir(parents=True)
            path = root / 'data/workspace.sqlite'
            path.write_bytes(self.path.read_bytes())
            with closing(sqlite3.connect(path)) as db:
                db.execute('pragma foreign_keys=off')
                db.executescript(sql)
                core.init(db)  # restore immutable triggers; detect changed content
                db.commit()
            before = fingerprint(path)
            self.reject(pb.backup, root, self.candidate, self.key)
            self.assertEqual(before, fingerprint(path))
            self.assertFalse(self.candidate.exists())

    def test_authenticated_invalid_payloads(self):
        with closing(core.connect(':memory:')) as db:
            raw = self.path.read_bytes()
            db.deserialize(raw[:18] + b'\1\1' + raw[20:])
            images = [b'x' * 4096, db.serialize()]  # the latter still contains sessions
            db.execute('delete from sessions')
            images.append(db.serialize())  # contains a stale role choice
            db.execute('delete from role_choices')
            db.execute('pragma foreign_keys=off')
            db.execute("insert into grants values('missing','F','read')")
            images.append(db.serialize())
        for i, data in enumerate(images):
            pack = self.tmp / ('forged%d.fhb' % i)
            pack.write_bytes(pb._seal(data, self.key))
            self.reject(pb.restore, pack, self.target, self.key)
            self.assertFalse(self.target.exists())

    def test_fault_during_readback_does_not_publish(self):
        with patch.object(pb, '_readback', side_effect=OSError):
            self.reject(pb.backup, self.base, self.candidate, self.key)
            self.reject(pb.restore, self.pack, self.target, self.key)
        self.assertFalse(self.candidate.exists())
        self.assertFalse(self.target.exists())

    def test_password_minimum_and_cli_no_secret_arguments_or_pipes(self):
        for key in ('', 'x' * 11, ' ' * 16, 'p' * 257, secret() + '\0'):
            self.reject(pb.backup, self.base, self.candidate, key)
        with patch.object(pb.getpass, 'getpass', side_effect=AssertionError):
            with redirect_stdout(io.StringIO()) as out, redirect_stderr(out):
                self.assertNotEqual(0, pb.main(['backup', '--password', self.key]))
            self.assertFalse(self.key in out.getvalue())
        for mode in ('backup', 'restore', 'verify'):
            result = subprocess.run([HOST, '-B', 'app/portable_backup.py', mode], cwd=ROOT,
                                    input=b'', capture_output=True, timeout=15)
            self.assertNotEqual(0, result.returncode)
            self.assertNotIn(b'Traceback', result.stderr)
        self.assertFalse(self.candidate.exists())

    def test_interactive_hidden_confirmation_and_modes(self):
        for mode, paths, keys, ok in [
                ('backup', [self.base, self.candidate], [self.key, secret()], False),
                ('backup', [self.base, self.candidate], [self.key, self.key], True),
                ('verify', [self.candidate], [self.key], True),
                ('restore', [self.candidate, self.target], [self.key], True)]:
            with patch.object(pb, '_console', return_value=True), patch('builtins.input', side_effect=list(map(str, paths))), \
                    patch.object(pb.getpass, 'getpass', side_effect=keys) as prompt, \
                    redirect_stdout(io.StringIO()) as out, redirect_stderr(out):
                self.assertEqual(ok, pb.main([mode]) == 0)
                self.assertEqual(len(keys), prompt.call_count)
            self.assertFalse(self.key in out.getvalue())
            if not ok:
                self.assertFalse(self.candidate.exists())
        self.assertTrue((self.target / 'data/workspace.sqlite').is_file())


    def test_real_getpass_menu_does_not_echo(self):
        self.assertEqual('win_getpass', pb.getpass.getpass.__name__)
        output = io.StringIO()
        with patch.object(pb, '_console', return_value=True), \
                patch('builtins.input', side_effect=['2', '"' + str(self.pack) + '"']), \
                patch.object(pb.msvcrt, 'getwch', side_effect=iter(self.key + '\r')), \
                patch.object(pb.msvcrt, 'putwch', side_effect=output.write), \
                redirect_stdout(output), redirect_stderr(output):
            self.assertEqual(0, pb.main(['menu']))
        self.assertFalse(self.key in output.getvalue())
        self.assertIn('不回显', output.getvalue())
        self.assertIn('验证通过', output.getvalue())

    def test_runtime_integrity_before_secret_or_workspace(self):
        for bad in ('crypto-lock.json', '_rust.pyd', '_cffi_backend.cp314-win_amd64.pyd'):
            original = Path.read_bytes
            def damage(path):
                return b'changed' if path.name == bad else original(path)
            with patch.object(pb, '_console', return_value=True), patch.object(Path, 'read_bytes', damage), \
                    patch('builtins.input', side_effect=AssertionError) as ask, \
                    patch.object(pb.getpass, 'getpass', side_effect=AssertionError) as password, \
                    redirect_stdout(io.StringIO()) as out, redirect_stderr(out):
                self.assertEqual(1, pb.main(['backup']))
            ask.assert_not_called()
            password.assert_not_called()
            self.assertIn('加密组件', out.getvalue())

    def test_archived_role_may_be_revoked_after_signing(self):
        src = self.tmp / 'source'
        path, _, _ = fixture(src)
        with closing(core.connect(path)) as db:
            db.execute("update duties set revoked='2030-01-01T00:00:00+08:00'")
            db.execute("update users set active=0 where id='q'")
        self.assertEqual(4, pb.backup(src, self.candidate, self.key))
        self.assertEqual(4, pb.restore(self.candidate, self.target, self.key))
        with closing(core.connect(self.target / 'data/workspace.sqlite')) as db:
            self.assertEqual(0, db.execute("select active from users where id='q'").fetchone()[0])
            self.assertFalse(team.duties(db, 'F', 'q'))
            self.assertEqual(3, len(rows(db, 'signing_reviews')))

    def test_junction_is_rejected_at_each_boundary(self):
        import _winapi
        real = self.tmp / 'real'
        real.mkdir()
        link = self.tmp / 'alias'
        try:
            _winapi.CreateJunction(str(real), str(link))
        except PermissionError:
            self.skipTest('Sandbox denies junction creation. Rerun this synthetic case with Windows file access.')
        self.assertTrue(link.is_junction())
        with patch.object(pb.hashlib, 'scrypt', side_effect=AssertionError):
            self.reject(pb.restore, self.pack, link, self.key)
            self.reject(pb.restore, self.pack, link / 'new', self.key)
            self.reject(pb.backup, self.base, link / 'tempt.fhb', self.key)
            self.reject(pb.verify, link / 'any.fhb', self.key)
        self.assertEqual([], list(real.iterdir()))
        fixture(real, False)
        self.reject(pb.backup, link, self.candidate, self.key)
        self.assertFalse(self.candidate.exists())

    def test_hardlinks_and_occupied_files(self):
        self.candidate.write_bytes(self.encrypted)
        with self.candidate.open('rb'):
            self.reject(pb.verify, self.candidate, self.key)
        hard = self.tmp / 'other.fhb'
        try:
            hard.hardlink_to(self.candidate)
        except PermissionError:
            self.skipTest('Sandbox denies hardlink creation. Rerun this synthetic case with Windows file access.')
        self.reject(pb.verify, hard, self.key)
        self.reject(pb.restore, self.candidate, self.target, self.key)
        root = self.tmp / 'base'
        path, _, _ = fixture(root, False)
        (self.tmp / 'second.sqlite').hardlink_to(path)
        self.reject(pb.backup, root, self.tmp / 'new.fhb', self.key)
        self.assertFalse(self.target.exists())

    def test_process_abort_removes_unverified_output(self):
        script = (
            "import os,sys,portable_backup as p;from pathlib import Path;"
            "p._publish(Path(sys.argv[1]),b'only-synthetic',lambda:os._exit(71))"
        )
        result = subprocess.run([HOST, '-B', '-c', script, self.candidate], cwd=ROOT,
                                capture_output=True, timeout=20)
        self.assertEqual(71, result.returncode)
        self.assertFalse(os.path.lexists(self.candidate))

    def test_write_race_and_actual_readback_mismatch(self):
        checked = pb._readback
        def corrupt(stream, data):
            stream.seek(0)
            stream.write(bytes([data[0] ^ 1]))
            checked(stream, data)
        self.target.mkdir()
        with patch.object(pb, '_readback', side_effect=corrupt):
            self.reject(pb.backup, self.base, self.candidate, self.key)
            self.reject(pb.restore, self.pack, self.target, self.key)
        self.assertFalse(self.candidate.exists())
        self.assertEqual([], list(self.target.iterdir()))

        def race(stream, data):
            (self.target / 'unrelated.txt').write_bytes(b'keep')
            checked(stream, data)
        with patch.object(pb, '_readback', side_effect=race):
            self.reject(pb.restore, self.pack, self.target, self.key)
        self.assertEqual(b'keep', (self.target / 'unrelated.txt').read_bytes())
        self.assertFalse((self.target / 'data').exists())

    def test_gcm_interoperability_and_exact_cap(self):
        import hashlib
        import struct
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        encrypted = self.encrypted
        header = encrypted[:60]
        magic, salt, nonce, length = struct.unpack('>8s32s12sQ', header)
        self.assertEqual(b'FHBAK\0\1\0', magic)
        self.assertEqual(length + 76, len(encrypted))
        raw_key = hashlib.scrypt(self.key.encode('utf8'), salt=salt, n=131072, r=8, p=1,
                                 maxmem=192*1024*1024, dklen=32)
        dec = Cipher(algorithms.AES(raw_key), modes.GCM(nonce, encrypted[-16:])).decryptor()
        dec.authenticate_additional_data(header)
        clear = dec.update(encrypted[60:-16]) + dec.finalize()
        self.assertTrue(clear.startswith(b'SQLite format 3\0'))
        self.assertFalse(core.digest(self.old.encode()).encode() in clear)
        with patch.object(pb, 'MAX_BYTES', length):
            self.assertEqual(4, pb.verify(self.pack, self.key))
        with patch.object(pb, 'MAX_BYTES', length - 1):
            self.reject(pb.verify, self.pack, self.key)

    def test_real_limit_rejects_oversized_files_without_kdf(self):
        self.assertEqual(256 * 1024**2, pb.MAX_BYTES)
        root = self.tmp / 'large'
        source = root / 'data/workspace.sqlite'
        source.parent.mkdir(parents=True)
        for path, extra in ((self.candidate, 77), (source, 1)):
            with path.open('xb') as f:
                f.truncate(pb.MAX_BYTES + extra)
        with patch.object(pb.hashlib, 'scrypt', side_effect=AssertionError):
            self.reject(pb.restore, self.candidate, self.target, self.key)
            self.reject(pb.backup, root, self.tmp / 'never.fhb', self.key)
        self.assertFalse(self.target.exists())

    def test_real_dpapi_wrong_binding(self):
        unprotect = signing._unprotect
        def wrong_binding(data, binding):
            return unprotect(data, ('0' if binding[0] != '0' else '1') + binding[1:])
        with patch.object(signing, '_unprotect', side_effect=wrong_binding):
            with self.assertRaisesRegex(pb.BackupError, 'DPAPI'):
                pb.restore(self.pack, self.target, self.key)
        self.assertFalse(self.target.exists())

    def test_cmd_wrappers_fail_closed_without_console(self):
        for cmd in ('FundHarbor Encrypted Backup.cmd', 'FundHarbor Restore Backup.cmd'):
            result = subprocess.run(['cmd.exe', '/d', '/c', 'call', cmd], cwd=ROOT,
                                    input=b'', capture_output=True, timeout=20)
            self.assertEqual(1, result.returncode)
            self.assertNotIn(b'Traceback', result.stderr)
            self.assertIn('交互控制台'.encode(sys.stderr.encoding), result.stderr)


class Runtime(unittest.TestCase):
    def test_lock_licenses_embedded_and_idempotence(self):
        self.assertEqual(HOST, Path(sys.executable))
        self.assertEqual((3, 14, 6), sys.version_info[:3])
        import cryptography
        self.assertEqual('49.0.0', cryptography.__version__)
        manifest = json.loads((ROOT / 'crypto-lock.json').read_text('utf8'))
        self.assertTrue(all(any(k.startswith(dist + '-') and k.endswith('/licenses/LICENSE')
                                 for k in manifest) for dist in ('cryptography', 'cffi', 'pycparser')))
        for name, digest in manifest.items():
            self.assertEqual(digest, sha256((runtime.SITE / name).read_bytes()).hexdigest())
        runtime.verify()
        td, folder = scratch()
        self.addCleanup(td.cleanup)
        runtime.install(runtime.SITE, folder, manifest)
        before = {n: fingerprint(folder / n) for n in manifest}
        runtime.install(runtime.SITE, folder, manifest)
        self.assertEqual(before, {n: fingerprint(folder / n) for n in manifest})

    def test_runtime_collision_and_source_drift_fail_before_copy(self):
        td, work = scratch()
        self.addCleanup(td.cleanup)
        manifest = json.loads((ROOT / 'crypto-lock.json').read_text('utf8'))
        name = list(manifest)[-1]
        collision = work / 'dst' / name
        collision.parent.mkdir(parents=True)
        collision.write_bytes(b'keep')
        with self.assertRaises(ValueError):
            runtime.install(runtime.SITE, work / 'dst', manifest)
        self.assertEqual(b'keep', collision.read_bytes())
        self.assertEqual([collision], [p for p in work.rglob('*') if p.is_file()])
        with self.assertRaises(ValueError):
            runtime.install(runtime.SITE, work / 'stale', manifest | {name: '0' * 64})
        self.assertFalse((work / 'stale').exists())
        with self.assertRaises(ValueError):
            runtime.install(runtime.SITE, work / 'stale', {'../bad': '0' * 64})


def capacity_probe():
    """Optional true 256 MiB boundary. Keep routine parallel discovery light."""
    from time import perf_counter
    td, work = scratch()
    with td:
        src = work / 'source'
        path, _, old = fixture(src)
        with closing(core.connect(path)) as db:
            page = db.execute('pragma page_size').fetchone()[0]
            used = db.execute('pragma page_count').fetchone()[0] - db.execute('pragma freelist_count').fetchone()[0]
            # Small local cell and N payload overflow pages. No data file outside this workspace.
            n = (pb.MAX_BYTES // page - used) * (page - 4)
            db.execute("insert into je_sources values('F','synthetic-size-probe',zeroblob(?))", (n,))
        before = fingerprint(path)
        pack, target = work / 'large.fhb', work / 'restored'
        check = unittest.TestCase()
        check.assertEqual(256*1024**2, path.stat().st_size)
        key = secret()
        metrics = {'sourceBytes': path.stat().st_size}
        for func, args in [(pb.backup, (src, pack)), (pb.verify, (pack,)), (pb.restore, (pack, target))]:
            start = perf_counter()
            check.assertEqual(4, func(*args, key))
            metrics[func.__name__ + 'Seconds'] = round(perf_counter() - start, 3)
        check.assertEqual(before, fingerprint(path))
        metrics['archiveBytes'] = pack.stat().st_size
        check.assertEqual(pb.MAX_BYTES + 76, metrics['archiveBytes'])
        output = target / 'data/workspace.sqlite'
        check.assertEqual(pb.MAX_BYTES, output.stat().st_size)
        with closing(core.connect(output)) as db:
            check.assertEqual(n, db.execute('select length(content) from je_sources').fetchone()[0])
            check.assertFalse(rows(db, 'sessions') or rows(db, 'role_choices'))
            check.assertEqual('ok', db.execute('pragma integrity_check').fetchone()[0])
            check.assertFalse(db.execute('pragma foreign_key_check').fetchall())
            with check.assertRaises(core.Error):
                core.identity(db, old)
        print(json.dumps(metrics, sort_keys=True))


if __name__ == '__main__':
    if sys.argv[1:] == ['--capacity']:
        capacity_probe()
    else:
        unittest.main()
