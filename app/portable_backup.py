"""FundHarbor v0.8: interactive Windows backup, offline verification and fresh restore."""
from contextlib import closing, contextmanager, ExitStack
import ctypes as c
from ctypes import wintypes as w
from functools import wraps
import getpass
import hashlib
import hmac
import json
import msvcrt
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import struct
import sys
import unicodedata

import core
import signing

ROOT = Path(__file__).resolve().parents[1]
LOCK_SHA256 = '48fcd3099f396409dd7e13e6a9ce42e36cd11b64c2a4943fb346c5c712e3eca9'
MAX_BYTES = 256 * 1024 * 1024
MAGIC = b'FHBAK\x00\x01\x00'
HEADER = struct.Struct('>8s32s12sQ')  # format, salt, nonce, exact image length
TAG = 16
DB_NAME = 'workspace.sqlite'
PATH_ERROR = '请选择本机磁盘上的完整路径，禁止链接、设备名、特殊字符和相对路径。'
FORMAT_ERROR = '备份格式、版本或长度无效，或超过 256 MiB 数据库上限。'
DB_ERROR = '工作区结构、完整性或外键检查失败，请核对版本及原库。'
EVIDENCE_ERROR = '签约原件、审批或审计核验失败。请使用原电脑、原 Windows 用户配置和可用的 DPAPI 密钥。'
BUSY = '请先正常关闭工作区。发现占用或 SQLite 日志，请勿自行删除日志。'
EMPTY = '恢复目标必须为新目录或完全空的目录，不能已有 data。'


class BackupError(Exception):
    """Messages contain no private data, paths or exception details."""


def _require(ok, message):
    if not ok:
        raise BackupError(message)


def _operation(func):
    @wraps(func)
    def guarded(*args, **kwargs):
        try:
            return func(*args, **kwargs)
        except BackupError:
            raise
        except (sqlite3.Error, ValueError, OverflowError, TypeError, KeyError, IndexError, core.Error):
            raise BackupError(DB_ERROR) from None
        except MemoryError:
            raise BackupError('可用内存不足，未完成操作。') from None
        except FileExistsError:
            raise BackupError('文件或目录已存在，拒绝覆盖。') from None
        except OSError:
            raise BackupError('无法独占读写或验证文件，请检查路径、权限、磁盘空间和工作区占用。') from None
    return guarded


def _runtime():
    """Check the shipped lock and its files before asking for paths or secrets."""
    error = '随包加密组件缺失或指纹不符，请核对同版程序包。'
    try:
        _require(Path(sys.executable) == ROOT / 'runtime/python.exe' and
                 sys.version_info[:3] == (3, 14, 6) and sys.flags.isolated and sys.flags.no_site, error)
        lock = (ROOT / 'crypto-lock.json').read_bytes().replace(b'\r\n', b'\n')
        _require(hashlib.sha256(lock).hexdigest() == LOCK_SHA256, error)
        site = ROOT / 'runtime/Lib/site-packages'
        for name, expected in json.loads(lock).items():
            _require(hashlib.sha256((site / name).read_bytes()).hexdigest() == expected, error)
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        _require(callable(AESGCM), error)
    except (OSError, ImportError, ValueError):
        raise BackupError(error) from None


def _password(value):
    _require(isinstance(value, str) and 12 <= len(value) <= 256 and value.strip()
             and not any(unicodedata.category(ch) in ('Cc', 'Cs') for ch in value),
             '口令须为 12–256 个字符，不能全为空白或包含控制字符。')
    return value.encode('utf8')


def _aes(password, salt):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    key = hashlib.scrypt(_password(password), salt=salt, n=2**17, r=8, p=1,
                         maxmem=192 * 1024 * 1024, dklen=32)
    return AESGCM(key)


def _seal(image, password):
    salt, nonce = secrets.token_bytes(32), secrets.token_bytes(12)
    header = HEADER.pack(MAGIC, salt, nonce, len(image))
    return header + _aes(password, salt).encrypt(nonce, image, header)


def _open(envelope, password):
    from cryptography.exceptions import InvalidTag
    _require(len(envelope) >= HEADER.size + TAG, FORMAT_ERROR)
    header = envelope[:HEADER.size]
    magic, salt, nonce, size = HEADER.unpack(header)
    _require(magic == MAGIC and 512 <= size <= MAX_BYTES and size % 512 == 0
             and len(envelope) == HEADER.size + size + TAG, FORMAT_ERROR)
    try:
        return _aes(password, salt).decrypt(nonce, memoryview(envelope)[HEADER.size:], header)
    except InvalidTag:
        raise BackupError('口令错误或备份已损坏，认证失败。') from None


# Keep the selected path pinned on Windows. Neither SQLite nor a shell opens user paths.
_kernel = c.WinDLL('kernel32.dll', use_last_error=True, winmode=0x800)
_create = _kernel.CreateFileW
_create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
_create.restype = w.HANDLE
_close = _kernel.CloseHandle
_close.argtypes = [w.HANDLE]
_close.restype = w.BOOL
_info = _kernel.GetFileInformationByHandleEx
_info.argtypes = [w.HANDLE, c.c_int, w.LPVOID, w.DWORD]
_info.restype = w.BOOL
_set = _kernel.SetFileInformationByHandle
_set.argtypes = [w.HANDLE, c.c_int, w.LPVOID, w.DWORD]
_set.restype = w.BOOL
_drive = _kernel.GetDriveTypeW
_drive.argtypes = [w.LPCWSTR]
_drive.restype = w.UINT


def _path(value, *, archive=False):
    raw = os.fspath(value)
    _require(isinstance(raw, str) and len(raw) > 3 and raw[0].isascii() and raw[0].isalpha()
             and raw[1] == ':' and raw[2] in '\\/', PATH_ERROR)
    parts = raw[3:].replace('/', '\\').split('\\')
    _require(all(p not in ('', '.', '..') and not os.path.isreserved(p) for p in parts), PATH_ERROR)
    path = Path(raw)
    _require(_drive(path.anchor) in (2, 3), PATH_ERROR)  # removable or fixed local disk
    if archive:
        _require(path.suffix.lower() == '.fhb', '加密备份文件须使用 .fhb 扩展名。')
    return path


def _handle(path, *, directory=False, new=False):
    # FILE_READ_ATTRIBUTES for directories; data files are exclusive. No sharing of DELETE.
    access = 0x80 if directory else (0xC0010000 if new else 0x80000000)
    flags = 0x00200000 | (0x02000000 if directory else 0)  # OPEN_REPARSE_POINT, BACKUP_SEMANTICS
    handle = _create(str(path), access, 3 if directory else 0, None, 1 if new else 3, flags, None)
    if handle == w.HANDLE(-1).value:
        raise c.WinError(c.get_last_error())
    try:
        attrs = (w.DWORD * 2)()
        if not _info(handle, 9, c.byref(attrs), c.sizeof(attrs)):  # FileAttributeTagInfo
            raise c.WinError(c.get_last_error())
        _require(not attrs[0] & stat.FILE_ATTRIBUTE_REPARSE_POINT and
                 bool(attrs[0] & stat.FILE_ATTRIBUTE_DIRECTORY) == directory, PATH_ERROR)
        return handle
    except BaseException:
        _close(handle)
        raise


@contextmanager
def _directory(path):
    with ExitStack() as stack:
        for part in (*reversed(path.parents), path):
            if part != Path(path.anchor):
                stack.callback(_close, _handle(part, directory=True))
        yield


def _disposition(handle, remove):
    # Mark ONLY our exclusively created final file for deletion until verified.
    # Windows also removes it on abrupt process exit while this flag is set.
    flag = w.BOOL(remove)
    if not _set(handle, 4, c.byref(flag), c.sizeof(flag)):  # FileDispositionInfo
        raise c.WinError(c.get_last_error())


@contextmanager
def _file(path, *, new=False):
    handle = _handle(path, new=new)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_BINARY | (os.O_RDWR if new else os.O_RDONLY))
    except BaseException:
        _close(handle)
        raise
    # The CRT descriptor now owns the handle.
    with os.fdopen(fd, 'r+b' if new else 'rb', buffering=0) as stream:
        meta = os.fstat(fd)
        _require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, PATH_ERROR)
        if new:
            _disposition(handle, True)
        yield stream
        if new:
            _disposition(handle, False)


def _readback(stream, data):
    stream.seek(0)
    view = memoryview(data)
    for offset in range(0, len(view), 1024 * 1024):
        chunk = view[offset:offset + 1024 * 1024]
        _require(stream.read(len(chunk)) == chunk, '磁盘回读不一致，已中止。')
    _require(not stream.read(1), '磁盘文件长度异常，已中止。')


def _publish(path, data, check):
    with _file(path, new=True) as stream:
        _require(stream.write(data) == len(data), '写入不完整，已中止。')
        os.fsync(stream.fileno())
        _readback(stream, data)
        return check()


def _source(base):
    path = base / 'data' / DB_NAME
    with _directory(path.parent):
        try:
            with _file(path) as stream:
                for suffix in ('-wal', '-shm', '-journal'):
                    try:
                        path.with_name(path.name + suffix).lstat()
                    except FileNotFoundError:
                        continue
                    raise BackupError(BUSY)
                size = os.fstat(stream.fileno()).st_size
                _require(512 <= size <= MAX_BYTES, FORMAT_ERROR)
                image = bytearray(size)
                _require(stream.readinto(image) == size, DB_ERROR)
                return image
        except FileNotFoundError:
            raise BackupError('所选工作区缺少 data/workspace.sqlite。') from None
        except PermissionError:
            raise BackupError(BUSY) from None


def _schema(db):
    return [tuple(r) for r in db.execute('select type,name,tbl_name,sql from sqlite_schema order by type,name')]


def _check_structure(db):
    # Reject unrecognised tables, trigger bodies and views before executing any DML.
    with closing(core.connect(':memory:')) as expected:
        core.init(expected)
        _require(_schema(db) == _schema(expected), DB_ERROR)
    _require([tuple(r) for r in db.execute('pragma integrity_check(1)')] == [('ok',)]
             and db.execute('pragma foreign_key_check').fetchone() is None, DB_ERROR)
    org = db.execute('select name from organization limit 2').fetchall()
    _require(len(org) == 1 and isinstance(org[0][0], str) and org[0][0].strip(), '工作区尚未初始化或机构信息异常。')


def _evidence(db):
    """Match the immutable file and review seals to their original audit events in order."""
    files = {r['id']: r for r in db.execute("""
        select s.id,s.fund,s.maker,s.duty,s.version,s.previous,s.sha256,s.seal,
               r.reviewer,r.duty review_duty,r.accepted,r.seal review_seal
        from signing_files s left join signing_reviews r on r.document=s.id""")}
    submit, approve, reject, download = '提交签约档案', '核准签约归档', '退回签约档案', '下载签约原件'
    submitted, decided = set(), set()
    for event in db.execute("""select ref,action,fund,actor,note from audit
            where action in (?,?,?,?) order by seq""", (submit, approve, reject, download)):
        ident, action, fund, actor, note = event
        row = files[ident]
        _require(fund == row['fund'] and
                 db.execute('select 1 from users where id=? and admin=0', (actor,)).fetchone(),
                 EVIDENCE_ERROR)
        if action == submit:
            _require(ident not in submitted and actor == row['maker']
                     and (row['previous'] is None or row['previous'] in decided), EVIDENCE_ERROR)
            submitted.add(ident)
            seal, duty = row['seal'], row['duty']
        elif action == download:
            _require(ident in submitted and actor and actor != row['maker']
                     and (ident not in decided or row['accepted'] == 1), EVIDENCE_ERROR)
            seal = row['review_seal'] if ident in decided else row['seal']
            duty = json.loads(note)['duty']
            _require(isinstance(duty, str), EVIDENCE_ERROR)
        else:
            _require(ident in submitted and ident not in decided and actor == row['reviewer']
                     and action == (approve if row['accepted'] else reject), EVIDENCE_ERROR)
            decided.add(ident)
            seal, duty = row['review_seal'], row['review_duty']
        if duty:
            # A historical authorisation may now have expired or been revoked.
            role = 'prepare' if action == submit else 'review'
            _require(db.execute("""select 1 from duties where id=? and uid=? and fund=?
                                 and role=? and scope in ('all','investor')""",
                                (duty, actor, fund, role)).fetchone(), EVIDENCE_ERROR)
        _require(note == core.encode(dict(sha256=row['sha256'], signature=seal,
                                          version=row['version'], duty=duty)), EVIDENCE_ERROR)
    _require(submitted == files.keys() and
             decided == {k for k, r in files.items() if r['reviewer'] is not None}, EVIDENCE_ERROR)
    return len(files)


def _originals(db):
    # Reuse the production validator. Rewrapping DPAPI would invalidate the signed history.
    try:
        count = _evidence(db)
        checked = 0
        for (fund,) in db.execute('select distinct fund from signing_files'):
            contracts = signing._contracts(db, fund)
            records = signing._rows(db, fund, contracts, None, {'role': 'read'})
            checked += len(records)  # includes returned, superseded and pending versions
        _require(count == checked, EVIDENCE_ERROR)
        _require(not db.execute("""select 1 from signing_files where typeof(encrypted) != 'blob'
                          or length(encrypted) not between 1 and ? limit 1""",
                                (signing.MAX_BYTES + 65536,)).fetchone(), EVIDENCE_ERROR)
        for row in db.execute('select * from signing_files order by rowid'):
            signing._original(row)
        return count
    except (core.Error, ValueError, TypeError, AttributeError, KeyError, IndexError, OSError, RecursionError):
        raise BackupError(EVIDENCE_ERROR) from None


def _database(image, *, source=False):
    """The only writable SQLite connection is in RAM; never initialise a supplied database."""
    _require(512 <= len(image) <= MAX_BYTES and image[:16] == b'SQLite format 3\0', DB_ERROR)
    page = int.from_bytes(image[16:18], 'big')
    page = 65536 if page == 1 else page
    _require(512 <= page <= 65536 and not page & (page - 1)
             and page * int.from_bytes(image[28:32], 'big') == len(image), DB_ERROR)
    if source and image[18:20] == b'\2\2':
        # deserialize() only accepts rollback format. The closed source was locked exclusively
        # and has no WAL, SHM or journal. Change only the private in-memory header.
        image[18:20] = b'\1\1'
    _require(image[18:20] == b'\1\1', DB_ERROR)
    with closing(core.connect(':memory:')) as db:
        db.setconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE, True)
        db.setconfig(sqlite3.SQLITE_DBCONFIG_TRUSTED_SCHEMA, False)
        db.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_TRIGGER, False)
        db.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_VIEW, False)
        db.execute('pragma temp_store=memory')
        db.deserialize(image)
        db.execute('pragma journal_mode=memory')
        db.execute('pragma secure_delete=on')
        db.execute('pragma foreign_keys=on')
        db.execute('pragma query_only=on')
        _check_structure(db)
        count = _originals(db)
        if source:
            db.execute('pragma query_only=off')
            db.execute('begin')
            db.execute('delete from role_choices')
            db.execute('delete from sessions')
            db.commit()
            db.execute('pragma query_only=on')
        _require(not db.execute('select 1 from sessions limit 1').fetchone()
                 and not db.execute('select 1 from role_choices limit 1').fetchone(),
                 '备份含会话或岗位选择，拒绝恢复。')
        if source:
            return db.serialize(), count
        return count


def _load(path, password):
    with _directory(path.parent), _file(path) as stream:
        length = os.fstat(stream.fileno()).st_size
        _require(HEADER.size + 512 + TAG <= length <= HEADER.size + MAX_BYTES + TAG, FORMAT_ERROR)
        envelope = stream.read(length)
        _require(len(envelope) == length, FORMAT_ERROR)
    image = _open(envelope, password)
    del envelope
    return image, _database(image)


@_operation
def backup(workspace, archive, password):
    _password(password)
    base, path = _path(workspace), _path(archive, archive=True)
    _require(not path.is_relative_to(base / 'data'), PATH_ERROR)
    with _directory(path.parent):
        _require(not os.path.lexists(path), '目标文件已存在，拒绝覆盖。')
        image, count = _database(_source(base), source=True)
        sealed = _seal(image, password)
        del image

        def check():
            # _readback has compared every byte on this same exclusive file handle.
            _require(_database(_open(sealed, password)) == count, DB_ERROR)
            return count

        return _publish(path, sealed, check)


@_operation
def verify(archive, password):
    _password(password)
    return _load(_path(archive, archive=True), password)[1]


def _empty(directory):
    _require(not os.path.lexists(directory) or
             (directory.is_dir() and next(directory.iterdir(), None) is None), EMPTY)


@contextmanager
def _fresh(directory):
    # Only undo empty directories created by this operation. Never remove a pre-existing root.
    created = []
    try:
        if not os.path.lexists(directory):
            directory.mkdir()
            created.append(directory)
        with _directory(directory):
            _empty(directory)
            data = directory / 'data'
            data.mkdir()
            created.append(data)
            with _directory(data):
                _empty(data)
                yield data
    except BaseException:
        for path in reversed(created):
            try:
                path.rmdir()
            except OSError:
                pass
        raise


@_operation
def restore(archive, target, password):
    _password(password)
    path, directory = _path(archive, archive=True), _path(target)
    with _directory(directory.parent):
        if os.path.lexists(directory):
            with _directory(directory):
                _empty(directory)
        image, count = _load(path, password)
        with _fresh(directory) as data:
            output = data / DB_NAME

            def check():
                _require(list(directory.iterdir()) == [data] and list(data.iterdir()) == [output], EMPTY)
                return count

            return _publish(output, image, check)


def _console():
    # getpass.win_getpass falls back to echoing if sys.stdin is replaced.
    return sys.stdin is sys.__stdin__ and sys.stdin is not None and sys.stdin.isatty() and sys.stdout.isatty()


def _ask(prompt):
    value = input(prompt)
    return value[1:-1] if value.startswith('"') and value.endswith('"') else value


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    try:
        _require(args in (['menu'], ['backup'], ['verify'], ['restore']),
                 '请通过加密备份或恢复入口启动，勿在命令行提供口令。')
        _require(_console(), '请在交互控制台运行，禁止重定向口令。')
        _runtime()
        mode = args[0]
        if mode == 'menu':
            choice = input('1  加密备份    2  验证已有备份    其他键退出\n请选择 [1/2] ')
            _require(choice in ('1', '2'), '已取消。')
            mode = 'backup' if choice == '1' else 'verify'
        print('签约档案依赖原电脑、原 Windows 用户配置和 DPAPI 密钥。单凭备份口令无法迁移原件。')
        print('请输入本机绝对路径。不要输入网络路径。按 Ctrl+C 可取消。')
        if mode == 'backup':
            print('请先正常退出 FundHarbor。备份不包含外部文件。口令遗失无法找回。')
            first = _ask('工作区根目录（包含 data）  ')
            second = _ask('新备份文件（含文件名和 .fhb 扩展名）  ')
        else:
            first = _ask('已有加密备份文件（.fhb）  ')
            if mode == 'restore':
                print('恢复后新目录内将保留正常可读的工作区数据库，请妥善保护。')
                second = _ask('新的空目录（将在其下创建 data）  ')
        password = getpass.getpass('备份口令（12–256 个字符，不回显）  ')
        _password(password)
        if mode == 'backup':
            again = getpass.getpass('再次输入备份口令  ')
            _require(hmac.compare_digest(_password(password), _password(again)), '两次口令不一致。')
            count = backup(first, second, password)
            print('加密备份已写入并回读验证。')
        elif mode == 'restore':
            count = restore(first, second, password)
            print('已恢复并回读验证 data/workspace.sqlite。请重新登录并选择工作角色。')
        else:
            count = verify(first, password)
            print('加密备份验证通过，未写入工作区。')
        print(f'完整性和外键检查通过。已核验签约原件 {count} 件。')
        return 0
    except BackupError as exc:
        print(str(exc), file=sys.stderr)
    except (KeyboardInterrupt, EOFError):
        print('\n已取消。', file=sys.stderr)
    except Exception:
        print('操作失败，请核对运行时、文件和 Windows 保护环境。', file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
