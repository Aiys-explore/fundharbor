"""Fund-scoped LP originals. Current-user Windows DPAPI only, no Office or file staging."""
import base64
import binascii
import ctypes
import io
import json
import posixpath
import re
import struct
import sys
import unicodedata
import zipfile
import zlib
from contextlib import contextmanager
from datetime import date

import team
from core import Error, audit, digest, encode, now, one, require, uid

MAX_BYTES = 10_000_000
MAX_PIXELS = 24_000_000
MAX_EXPANDED = 40_000_000
MIME = {'pdf': 'application/pdf', 'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'png': 'image/png'}
CONTEXT = {'fund', 'asUser', 'asDuty', '_session', '_demo'}
FIELDS = {
    'signing_overview': set(),
    'signing_submit': {'interest', 'contractStamp', 'kind', 'series', 'previous', 'filename',
                       'file', 'mime', 'sha256', 'signed', 'parties', 'effective', 'expires'},
    'signing_review': {'id', 'signature', 'accept', 'note'},
    'signing_download': {'id', 'signature'}
}
DAMAGED = 'Archive integrity check failed / 归档完整性核验失败，请核对原件及恢复环境'
PROTECTION = ('Windows user protection unavailable. Use the original PC and Windows profile'
              ' / 无法使用当前用户的 Windows 保护，请在原电脑使用原 Windows 用户配置及密钥')
INVALID = 'Unsupported, active or damaged document / 文件格式不支持、含主动内容或文件损坏'
LARGE = 'File or expanded content too large / 原件或解压内容超限'
DENIED = 'No access to this archive / 无权访问此档案'
STALE = 'Document changed. Refresh and verify the version / 档案已更新，请刷新核对版本'


def install(db):
    """Only append to these tables. Keep installation inside the caller's transaction."""
    db.execute("""create table if not exists signing_files(
        id text primary key not null, fund text not null references funds,
        interest text not null references actions, kind text not null check(kind in ('contract','addendum','kyc')),
        series text not null, version integer not null check(version>=1),
        previous text references signing_files, maker text not null references users, duty text not null,
        created text not null, sha256 text not null, metadata text not null, cipherhash text not null,
        seal text not null, encrypted blob not null,
        unique(fund,interest,kind,series,version), unique(previous))""")
    db.execute('create index if not exists signing_sha on signing_files(fund,sha256)')
    db.execute("""create table if not exists signing_reviews(
        document text primary key not null references signing_files, reviewer text not null references users,
        duty text not null, decided text not null, accepted integer not null check(accepted in (0,1)),
        note text not null, seal text not null)""")
    # SQLite REPLACE can skip delete triggers. Guard every unique key including explicit rowid.
    for table, conflict in {
        'signing_files': """id=new.id or previous=new.previous or (fund=new.fund and interest=new.interest
                          and kind=new.kind and series=new.series and version=new.version)""",
        'signing_reviews': 'document=new.document'
    }.items():
        db.execute(f"""create trigger if not exists {table}_no_replace before insert on {table}
                   when exists(select 1 from {table} where rowid=new.rowid or {conflict})
                   begin select raise(abort,'immutable signing record'); end""")
        for action in ('update', 'delete'):
            db.execute(f"""create trigger if not exists {table}_no_{action} before {action} on {table}
                        begin select raise(abort,'immutable signing record'); end""")


@contextmanager
def _atomic(db):
    db.execute('savepoint signing_request')
    try:
        yield
    except BaseException:
        db.execute('rollback to signing_request')
        raise
    finally:
        db.execute('release signing_request')


class _Blob(ctypes.Structure):
    _fields_ = [('size', ctypes.c_uint32), ('data', ctypes.c_void_p)]


def _dpapi(raw, binding, protect):
    """Use CryptProtectData without LOCAL_MACHINE. Keep all buffers in memory."""
    require(sys.platform == 'win32', PROTECTION, 503)
    try:
        c = ctypes
        crypt = c.WinDLL('crypt32.dll', winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
        kernel = c.WinDLL('kernel32.dll', winmode=0x800)
        api = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
        ptr = c.POINTER(_Blob)
        api.argtypes = [ptr, c.c_void_p, ptr, c.c_void_p, c.c_void_p, c.c_uint32, ptr]
        api.restype = c.c_int
        free = kernel.LocalFree
        free.argtypes, free.restype = [c.c_void_p], c.c_void_p
        source = c.create_string_buffer(raw)
        entropy = c.create_string_buffer(b'FundHarbor/LP/v1/' + bytes.fromhex(binding))
        data = _Blob(len(raw), c.addressof(source))
        salt = _Blob(len(entropy) - 1, c.addressof(entropy))
        out = _Blob()
        try:
            # CRYPTPROTECT_UI_FORBIDDEN, same user, no prompts or settings changes.
            ok = api(c.byref(data), None, c.byref(salt), None, None, 1, c.byref(out))
            require(ok and out.data and 0 < out.size <= MAX_BYTES + 65536, PROTECTION, 503)
            return c.string_at(out.data, out.size)
        finally:
            c.memset(c.addressof(source), 0, len(source))
            if out.data:
                c.memset(out.data, 0, out.size)
                free(out.data)
    except (AttributeError, OSError, ValueError, ctypes.ArgumentError):
        raise Error(503, PROTECTION) from None


def _protect(raw, binding):
    return _dpapi(raw, binding, True)


def _unprotect(encrypted, binding):
    return _dpapi(encrypted, binding, False)


def _hash(obj):
    return digest(encode(obj).encode('utf8'))


def _context(db, user, role, f, path, p):
    who = user['id']
    grant = one(db, """select g.role from grants g join users u on u.id=g.user
        where g.fund=? and g.user=? and u.active=1 and u.admin=0""", f, who)
    require(grant and not dict(user).get('admin') and role in ('prepare', 'review', 'read'), DENIED, 403)
    require(p.get('fund', f) == f and p.get('asUser', who) == who,
            'User or fund changed / 用户或基金已切换', 409)
    require(isinstance(p.get('_session', ''), str), DENIED, 403)
    ctx = team.actor(db, f, grant['role'], user, path, p)
    require(ctx['role'] == role, DENIED, 403)
    team.permit(ctx, 'investor')
    if path != 'signing_overview':
        require(role == ('prepare' if path == 'signing_submit' else 'review'), DENIED, 403)
    return ctx


def _contracts(db, f):
    result = {}
    for a in db.execute("""select id,number,version,payload from actions where fund=? and kind='interest'
                            and status='approved' order by number""", (f,)):
        v = json.loads(a['payload'])
        if v['kind'] != 'LP':
            continue
        require(v['code'] == a['number'] and type(v['commit']) is int and v['commit'] > 0, DAMAGED, 409)
        result[a['id']] = dict(id=a['id'], code=v['code'], name=v['name'], effective=v['effective'],
                               commit=v['commit'], stamp=_hash([f, a['id'], a['version'], v]))
    return result


def _text(value, size, optional=False):
    message = 'Check text, length and formula prefixes / 请核对文字、长度及公式前缀'
    require(isinstance(value, str) and len(value) <= size, message)
    normalized = unicodedata.normalize('NFKC', value)
    require(not any(unicodedata.category(ch)[0] == 'C' or ch in '\u2028\u2029' for ch in value)
            and (optional or normalized.strip()) and not normalized.strip().startswith(('=', '@', '+', '-')), message)
    return value.strip()


def _date(value):
    try:
        if isinstance(value, str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
            return date.fromisoformat(value).isoformat()
    except ValueError:
        pass
    raise Error(422, 'Use a valid date / 请填写有效日期')


def _filename(value):
    message = 'Use a plain filename with one supported extension / 请使用单一扩展名的普通文件名'
    name = _text(value, 120)
    safe = unicodedata.normalize('NFKC', name)
    require(name == value and safe.count('.') == name.count('.') == 1 and
            not re.search(r'[<>:"/\\|?*]', safe), message)
    stem, ext = safe.rsplit('.', 1)
    require(stem and stem == stem.strip() and not re.fullmatch(
        r'CON|NUL|PRN|AUX|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9]', stem, re.I)
        and ext.lower() in MIME and name.rsplit('.', 1)[1] == ext, message)
    return ext.lower()


def _input(p):
    ext = _filename(p.get('filename'))
    require(p.get('mime', '') in ('', MIME[ext]), INVALID)
    data = p.get('file')
    require(isinstance(data, str) and data, INVALID)
    require(len(data) <= ((MAX_BYTES + 2) // 3) * 4, LARGE, 413)
    try:
        raw = base64.b64decode(data, validate=True)
    except (ValueError, binascii.Error):
        raise Error(422, INVALID) from None
    require(len(raw) <= MAX_BYTES, LARGE, 413)
    require(raw and base64.b64encode(raw).decode('ascii') == data, INVALID)
    require(digest(raw) == p.get('sha256'), 'File SHA-256 mismatch / 文件 SHA-256 不符')
    _validate(raw, ext)
    return raw


def _metadata(p, contract):
    kind = p.get('kind')
    code = p.get('series')
    require(kind in ('contract', 'addendum', 'kyc') and isinstance(code, str) and
            re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,39}', code) and
            (kind != 'contract' or code.upper() == 'MAIN'),
            'Check document type and series ID / 请核对文件类型及档号')
    signed = _date(p.get('signed'))
    effective = _date(p.get('effective'))
    expires = p.get('expires', '')
    if expires != '':
        expires = _date(expires)
    require(signed <= effective and signed <= team.today() and (not expires or effective <= expires),
            'Check signing, effective and expiry dates / 请核对签署、生效及到期日期')
    parties = _text(p.get('parties'), 240)
    return kind, code.upper(), dict(contractStamp=contract['stamp'], filename=p.get('filename'),
                                    signed=signed, parties=parties, effective=effective, expires=expires)


# This immutable envelope (including the contract snapshot) also supplies DPAPI entropy.
_FILE_FIELDS = ('id', 'fund', 'interest', 'kind', 'series', 'version', 'previous',
                'maker', 'duty', 'created', 'sha256', 'metadata')
_REVIEW_FIELDS = ('document', 'reviewer', 'duty', 'decided', 'accepted', 'note')


def _binding(file):
    return _hash([file[k] for k in _FILE_FIELDS])


def _review_seal(seal, review):
    return _hash([seal] + [review[k] for k in _REVIEW_FIELDS])


def _original(file):
    require(digest(file['encrypted']) == file['cipherhash'], DAMAGED, 409)
    binding = _binding(file)
    require(_hash([binding, file['cipherhash']]) == file['seal'], DAMAGED, 409)
    raw = _unprotect(file['encrypted'], binding)
    meta = json.loads(file['metadata'])
    require(len(raw) == meta['size'] and digest(raw) == file['sha256'], DAMAGED, 409)
    _validate(raw, _filename(meta['filename']))
    return raw


def _record(file, contracts, who, ctx):
    contract = contracts.get(file['interest'])
    require(contract and file['seal'] == _hash([_binding(file), file['cipherhash']]), DAMAGED, 409)
    meta = json.loads(file['metadata'])
    require(contract['stamp'] == meta['contractStamp'], 'Contract changed / 关联合同已变更', 409)
    decision = file['accepted']
    status = 'pending' if decision is None else ('approved' if decision else 'returned')
    signature = file['seal']
    if decision is not None:
        review = dict(document=file['id'], reviewer=file['reviewer'], duty=file['reviewDuty'],
                      decided=file['decided'], accepted=decision, note=file['note'])
        signature = _review_seal(signature, review)
        require(signature == file['reviewSeal'] and review['reviewer'] != file['maker'], DAMAGED, 409)
    public = {k:file[k] for k in ('id','interest','kind','series','version','previous','created','sha256','decided')}
    public.update(status=status, effective=meta['effective'], expires=meta['expires'], signed=meta['signed'],
                  size=meta['size'], expired=bool(meta['expires'] and meta['expires'] < team.today()))
    if ctx['role'] == 'read':
        return public
    allowed = (ctx['role'] == 'review' and file['maker'] != who and
               (ctx['limit'] is None or contract['commit'] <= ctx['limit']))
    return dict(public, filename=meta['filename'], parties=meta['parties'], signature=signature,
                maker=file['maker'], makerName=file['makerName'], duty=file['duty'], reviewer=file['reviewer'],
                reviewerName=file['reviewerName'], reviewDuty=file['reviewDuty'], note=file['note'] or '',
                canDownload=allowed and status != 'returned', canReview=allowed and status == 'pending')


def _rows(db, f, contracts, who, ctx, chain=None):
    # No original bytes are fetched to build the directory.
    fields = ','.join('s.' + k for k in _FILE_FIELDS)
    sql = f"""select {fields},s.cipherhash,s.seal,m.name makerName,r.reviewer,u.name reviewerName,
           r.duty reviewDuty,r.decided,r.accepted,r.note,r.seal reviewSeal from signing_files s
           join users m on m.id=s.maker left join signing_reviews r on r.document=s.id
           left join users u on u.id=r.reviewer where s.fund=?"""
    if chain:
        sql += ' and s.interest=? and s.kind=? and s.series=?'
    rows, latest, approved = [], {}, set()
    for file in db.execute(sql + ' order by s.rowid desc', (f, *(chain or ()))):
        row = _record(file, contracts, who, ctx)
        key = row['interest'], row['kind'], row['series']
        child = latest.get(key)
        row['latest'] = child is None
        row['current'] = key not in approved and row['status'] == 'approved'
        if child:
            require(child['previous'] == row['id'] and child['version'] == row['version'] + 1
                    and row['status'] != 'pending', DAMAGED, 409)
        if row['current']:
            approved.add(key)
        rows.append(row)
        latest[key] = row
    require(all(r['version'] == 1 and r['previous'] is None for r in latest.values()), DAMAGED, 409)
    return rows


def _audit(db, who, ctx, file, action, signature):
    note = encode(dict(sha256=file['sha256'], signature=signature, duty=ctx['duty'], version=file['version']))
    before = one(db, 'select coalesce(max(seq),0) from audit')[0]
    audit(db, who, action, file['id'], file['fund'], note)
    # A trigger using RAISE(IGNORE) reports no error. Never release bytes without a new matching event.
    require(one(db, """select 1 from audit where seq>?
                and actor=? and action=? and ref=? and fund=? and note=?""",
                before, who, action, file['id'], file['fund'], note),
            'Could not record the audit event / 审计记录未保存，操作已取消', 409)


def _submit(db, f, contracts, who, ctx, p):
    interest = p.get('interest')
    contract = contracts.get(interest) if isinstance(interest, str) else None
    require(contract, 'Select an approved LP contract / 请选择本基金已核准的 LP 合同', 404)
    require(p.get('contractStamp') == contract['stamp'], 'Contract changed / 合同已变化，请刷新', 409)
    kind, series, meta = _metadata(p, contract)
    chain = interest, kind, series
    rows = _rows(db, f, contracts, who, ctx, chain)
    head = rows[0] if rows else None
    require(p.get('previous', '') == (head['id'] if head else ''), STALE, 409)
    require(not head or head['status'] != 'pending', 'Review pending / 请先完成上一版本的复核', 409)
    raw = _input(p)
    # A returned version may correct metadata using the same bytes in the same series only.
    matches = db.execute("""select s.interest,s.kind,s.series,r.accepted from signing_files s
             left join signing_reviews r on r.document=s.id where s.fund=? and s.sha256=?""", (f, p['sha256']))
    require(all(tuple(x)[:3] == chain and x['accepted'] == 0 for x in matches),
            'Duplicate original / 本基金已收录相同原件，请核对合同和版本', 409)
    meta['size'] = len(raw)
    file = dict(id=uid(), fund=f, interest=interest, kind=kind, series=series, version=len(rows)+1,
                previous=head['id'] if head else None, maker=who, duty=ctx['duty'], created=now(),
                sha256=p['sha256'], metadata=encode(meta))
    binding = _binding(file)
    encrypted = _protect(raw, binding)
    require(encrypted and encrypted != raw, PROTECTION, 503)
    file.update(encrypted=encrypted, cipherhash=digest(encrypted))
    file['seal'] = _hash([binding, file['cipherhash']])
    db.execute("""insert into signing_files(id,fund,interest,kind,series,version,previous,maker,duty,
               created,sha256,metadata,cipherhash,seal,encrypted) values(:id,:fund,:interest,:kind,:series,
               :version,:previous,:maker,:duty,:created,:sha256,:metadata,:cipherhash,:seal,:encrypted)""", file)
    stored = one(db, 'select * from signing_files where id=? and fund=?', file['id'], f)
    require(stored and stored['seal'] == file['seal'] and _original(stored) == raw, DAMAGED, 409)
    _audit(db, who, ctx, stored, '提交签约档案', stored['seal'])
    return _rows(db, f, contracts, who, ctx, chain)[0]


def _review_or_download(db, f, contracts, who, ctx, path, p):
    ident = p.get('id')
    require(isinstance(ident, str), INVALID)
    file = one(db, 'select * from signing_files where id=? and fund=?', ident, f)
    require(file, 'Document not found / 当前基金无此档案', 404)
    require(who != file['maker'], 'Independent reviewer required / 经办人不能复核或下载自己的原件', 403)
    contract = contracts.get(file['interest'])
    require(contract, 'Contract unavailable / 关联合同不可用', 409)
    team.permit(ctx, 'investor', contract['commit'])
    chain = file['interest'], file['kind'], file['series']
    rows = _rows(db, f, contracts, who, ctx, chain)
    row = next(r for r in rows if r['id'] == ident)
    require(p.get('signature') == row['signature'], STALE, 409)
    if path == 'signing_download':
        require(row['canDownload'], DENIED, 403)
        raw = _original(file)
        _audit(db, who, ctx, file, '下载签约原件', row['signature'])
        # Never put user-entered paths, names or control characters into response headers.
        return raw, f"LP-{ident}-v{file['version']}." + _filename(row['filename'])
    require(row['latest'] and row['status'] == 'pending', STALE, 409)
    require(type(p.get('accept')) is bool, 'Check the decision / 请核对复核决定')
    accept = p['accept']
    note = _text(p.get('note', ''), 500, optional=accept)
    _original(file)
    review = dict(document=ident, reviewer=who, duty=ctx['duty'], decided=now(), accepted=int(accept), note=note)
    review['seal'] = _review_seal(file['seal'], review)
    db.execute("""insert into signing_reviews(document,reviewer,duty,decided,accepted,note,seal)
               values(:document,:reviewer,:duty,:decided,:accepted,:note,:seal)""", review)
    decided = _rows(db, f, contracts, who, ctx, chain)[0]
    require(decided['signature'] == review['seal'], DAMAGED, 409)
    _audit(db, who, ctx, file, '核准签约归档' if accept else '退回签约档案', review['seal'])
    return decided


def handle(db, user, role, f, path, p):
    require(path in FIELDS, 'Unknown archive operation / 归档操作不存在', 404)
    require(isinstance(p, dict) and p.keys() <= CONTEXT | FIELDS[path], 'Check archive fields / 请核对归档字段')
    with _atomic(db):
        ctx = _context(db, user, role, f, path, p)
        contracts = _contracts(db, f)
        who = user['id']
        if path == 'signing_overview':
            keys = ('id', 'code', 'effective') if role == 'read' else ('id', 'code', 'name', 'effective', 'stamp')
            return dict(contracts=[{k:c[k] for k in keys} for c in contracts.values()],
                        rows=_rows(db, f, contracts, who, ctx), today=team.today(), maxBytes=MAX_BYTES)
        if path == 'signing_submit':
            return _submit(db, f, contracts, who, ctx, p)
        return _review_or_download(db, f, contracts, who, ctx, path, p)


# Parse in memory only. Never launch a viewer, execute fields, or extract to a directory.
_PDF_ACTIVE = re.compile(r'/(?:AA|OpenAction|JS|JavaScript|Launch|SubmitForm|ImportData|GoTo[ER]|'
                         r'EmbeddedFiles?|Filespec|FileAttachment|RichMedia|Movie|Sound|Rendition|'
                         r'XFA|URI|RichMediaExecute|3D|Collection|FDF)\b', re.I)


def _pdf(raw):
    import pymupdf
    require(re.match(rb'%PDF-(?:1\.[0-7]|2\.0)[\r\n]', raw) and
            re.search(rb'startxref\s+[0-9]{1,10}\s+%%EOF\s*\Z', raw[-1024:]), INVALID)
    with pymupdf.open(stream=raw, filetype='pdf') as doc:
        require(doc.is_pdf and not doc.is_repaired and not doc.needs_pass and not doc.is_encrypted
                and doc.xref_get_key(-1, 'Encrypt')[0] == 'null'
                and 0 < doc.page_count <= 500 and doc.xref_length() <= 50000, INVALID)
        total = 0
        # Inspect resolved dictionaries, including compressed objects and escaped PDF names.
        for i in range(1, doc.xref_length()):
            obj = doc.xref_object(i, compressed=True)
            total += len(obj)
            require(total <= MAX_EXPANDED, LARGE, 413)
            names = re.sub(r'#([0-9a-fA-F]{2})', lambda m: chr(int(m[1],16)), obj)
            require(not _PDF_ACTIVE.search(names), INVALID)
        require(all(doc.page_xref(i) > 0 for i in range(doc.page_count)) and not doc.is_repaired, INVALID)


def _pixels(w, h):
    require(0 < w <= 16000 and 0 < h <= 16000 and w*h <= MAX_PIXELS, LARGE, 413)
    return w*h


def _png(raw):
    require(raw.startswith(b'\x89PNG\r\n\x1a\n'), INVALID)
    offset = 8
    chunks = 0
    palette = started = ended = False
    payload = bytearray()
    while offset + 12 <= len(raw):
        n, tag = struct.unpack_from('>I4s', raw, offset)
        end = offset + n + 12
        require(end <= len(raw) and chunks < 4096 and
                zlib.crc32(raw[offset+4:end-4]) == struct.unpack_from('>I', raw, end-4)[0], INVALID)
        data = raw[offset+8:end-4]
        if not chunks:
            require(tag == b'IHDR' and n == 13, INVALID)
            w,h,bits,mode,compression,filtering,interlace = struct.unpack('>IIBBBBB', data)
            count = _pixels(w,h)
            channels = {0:1, 2:3, 3:1, 4:2, 6:4}
            require(mode in channels and not (compression or filtering or interlace) and
                    bits in ({0:(1,2,4,8,16),3:(1,2,4,8)}.get(mode,(8,16))), INVALID)
            stride = 1 + (w * channels[mode] * bits + 7)//8
            require(stride*h <= 100_000_000, LARGE, 413)
        elif tag == b'PLTE':
            require(not started and not palette and mode not in (0, 4)
                    and 0 < n <= 768 and n % 3 == 0 and (mode != 3 or n//3 <= 2**bits), INVALID)
            palette = True
        elif tag == b'IDAT':
            require(not ended and (mode != 3 or palette), INVALID)
            started = True
            payload.extend(data)
        elif tag == b'IEND':
            require(not n and end == len(raw) and payload, INVALID)
            inflater = zlib.decompressobj()
            decoded = inflater.decompress(payload, stride*h + 1)
            require(inflater.eof and not inflater.unused_data and len(decoded) == stride*h and
                    all(i <= 4 for i in decoded[::stride]), INVALID)
            return count
        else:
            # Static images only. No secondary compressed text, animation or arbitrary private chunks.
            ended = started
            require(tag in (b'tRNS', b'bKGD', b'gAMA', b'cHRM', b'pHYs', b'sRGB',
                            b'sBIT', b'tIME', b'eXIf', b'tEXt') and n <= 262144, INVALID)
        chunks += 1
        offset = end
    raise Error(422, INVALID)


_JPEG_MARKER = re.compile(rb'\xff[^\x00\xd0-\xd7\xff]')


def _jpeg(raw):
    import pymupdf
    require(raw.startswith(b'\xff\xd8\xff') and raw.endswith(b'\xff\xd9'), INVALID)
    offset, count, scans = 2, 0, 0
    while offset < len(raw):
        require(raw[offset] == 255, INVALID)
        while offset < len(raw) and raw[offset] == 255:
            offset += 1
        require(offset < len(raw), INVALID)
        marker = raw[offset]
        offset += 1
        if marker == 0xd9:
            require(count and scans and offset == len(raw), INVALID)
            pix = pymupdf.Pixmap(raw)
            require(pix.width*pix.height == count, INVALID)
            return count
        require(marker in (0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd, 0xfe) or
                0xe0 <= marker <= 0xef, INVALID)
        n = struct.unpack_from('>H', raw, offset)[0]
        require(n >= 2 and offset+n <= len(raw), INVALID)
        if marker in (0xc0, 0xc1, 0xc2):
            require(not count and n >= 11 and raw[offset+2] == 8, INVALID)
            h,w = struct.unpack_from('>HH', raw, offset+3)
            count = _pixels(w,h)
        offset += n
        if marker == 0xda:
            require(count and scans < 128, INVALID)
            scans += 1
            stop = _JPEG_MARKER.search(raw, offset)
            require(stop and stop.start() > offset, INVALID)
            offset = stop.start()
    raise Error(422, INVALID)


def _image(raw, ext):
    return _png(raw) if ext == 'png' else _jpeg(raw)


_PACKAGE = 'http://schemas.openxmlformats.org/package/2006/'
_OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
_WORD = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_MAIN_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
_BLOCKED = re.compile(r'vba|macro|activex|oleobject|attachedtemplate|afchunk|externalLink|'
                      r'customui|(?:java|vb)script|(?:^|[/.])script(?:[./]|$)|embeddedpackage|ms-office\.active', re.I)


def _zip_members(raw):
    # Check the directory bounds before zipfile creates any member objects.
    require(raw.startswith(b'PK\x03\x04') and raw[-22:-18] == b'PK\x05\x06', INVALID)
    disk, start, local, count, size, offset, comment = struct.unpack_from('<4H2IH', raw, len(raw)-18)
    require(not (disk or start or comment) and 3 <= local == count <= 512 and
            offset + size == len(raw)-22 and size <= 512*1024, INVALID)
    total = end = 0
    seen = set()
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        require(len(z.infolist()) == count and z.start_dir == offset, INVALID)
        for info in sorted(z.infolist(), key=lambda x:x.header_offset):
            path = info.filename
            key = unicodedata.normalize('NFKC', path).casefold()
            require(path == info.orig_filename and 0 < len(path) <= 200 and key not in seen and
                    not _BLOCKED.search(key) and not re.search(r'[\\:%?#\x00-\x1f]', key) and
                    all(p not in ('','.','..') for p in key.rstrip('/').split('/')) and
                    info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) and
                    not (info.flag_bits & ~0x806) and (info.external_attr >> 28) != 10 and
                    info.header_offset == end, INVALID)
            seen.add(key)
            total += info.file_size
            require(total <= MAX_EXPANDED and info.file_size <= 16_000_000 and
                    info.file_size <= max(1, info.compress_size)*200, LARGE, 413)
            # Bound real expansion as well as declared sizes, and reject hidden trailing data.
            flags, method = struct.unpack_from('<HH', raw, end+6)
            name_len, extra_len = struct.unpack_from('<HH', raw, end+26)
            require(flags == info.flag_bits and method == info.compress_type and
                    struct.unpack_from('<III', raw, end+14) == (info.CRC, info.compress_size, info.file_size), INVALID)
            begin = end + 30 + name_len + extra_len
            end = begin + info.compress_size
            require(end <= offset, INVALID)
            with z.open(info):
                pass  # Also compare the central directory against the local filename.
            part = raw[begin:end]
            if method == zipfile.ZIP_DEFLATED:
                obj = zlib.decompressobj(-15)
                part = obj.decompress(part, info.file_size+1)
                require(obj.eof and not obj.unused_data, INVALID)
            require(len(part) == info.file_size and zlib.crc32(part) == info.CRC, INVALID)
            if info.is_dir():
                require(not part, INVALID)
            else:
                yield path, part
    require(end == offset, INVALID)


def _xml(part):
    from lxml import etree
    parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True, huge_tree=False,
                             remove_comments=True, collect_ids=False)
    root = etree.fromstring(part, parser)
    require(not root.getroottree().docinfo.doctype and not root.getroottree().xpath('//processing-instruction()'),
            INVALID)
    for el in root.iter():
        name = etree.QName(el).localname.lower()
        require(name not in ('object','oleobject','control','altchunk','subdoc','attachedtemplate',
                             'includetext','include','script','databinding','delinstrtext','fldsimple') and
                not _BLOCKED.search(name), INVALID)
        if name == 'instrtext':
            require(re.fullmatch(r'\s*(?:PAGE|NUMPAGES)\s*', el.text or '', re.I), INVALID)
    return root


def _relationships(path, root):
    namespace = '{' + _PACKAGE + 'relationships}'
    require(root.tag == namespace+'Relationships' and
            (path == '_rels/.rels' or '/_rels/' in path), INVALID)
    base = posixpath.dirname(posixpath.dirname(path))
    ids, targets, main = set(), set(), []
    for rel in root:
        target = rel.get('Target','')
        kind = rel.get('Type','')
        ident = rel.get('Id','')
        require(rel.tag == namespace+'Relationship' and ident and ident not in ids and kind and
                rel.get('TargetMode','Internal') == 'Internal' and not _BLOCKED.search(kind) and
                not kind.lower().endswith(('/package','/hyperlink','/template')) and target and
                not re.search(r'[:\\%?#\x00-\x1f]', target) and not target.startswith('//'), INVALID)
        ids.add(ident)
        loc = posixpath.normpath(posixpath.join(base, target)).lstrip('/')
        require(not loc.startswith('../') and loc != '..', INVALID)
        targets.add(loc)
        if kind == _OFFICE+'officeDocument':
            main.append(loc)
    require(main == (['word/document.xml'] if path == '_rels/.rels' else []), INVALID)
    return targets


def _content_types(root):
    ns = '{' + _PACKAGE + 'content-types}'
    require(root.tag == ns+'Types', INVALID)
    types = {}
    for el in root:
        name = el.get('PartName') if el.tag == ns+'Override' else el.get('Extension')
        value = el.get('ContentType', '')
        require(el.tag in (ns+'Override', ns+'Default') and name and name.lower() not in types and
                not _BLOCKED.search(value) and (value.endswith('+xml') or value in
                ('application/xml','image/png','image/jpeg')), INVALID)
        types[name.lower()] = value
    require(types.get('/word/document.xml') == _MAIN_TYPE, INVALID)
    return types


def _docx(raw):
    names, targets, types = set(), set(), {}
    pixels = 0
    for path, part in _zip_members(raw):
        names.add(path)
        ext = path.rsplit('.',1)[-1].lower()
        if ext in ('png','jpg','jpeg'):
            pixels += _image(part, ext)
            require(pixels <= 60_000_000, LARGE, 413)
            continue
        require(ext in ('xml','rels'), INVALID)
        root = _xml(part)
        if path == '[Content_Types].xml':
            types = _content_types(root)
        elif path == 'word/document.xml':
            require(root.tag == _WORD+'document' and root.find(_WORD+'body') is not None, INVALID)
        elif ext == 'rels':
            targets.update(_relationships(path, root))
    require({'[Content_Types].xml','_rels/.rels','word/document.xml'} <= names and targets <= names, INVALID)
    for path in names - {'[Content_Types].xml'}:
        ext = path.rsplit('.',1)[-1].lower()
        kind = types.get('/'+path.lower(), types.get(ext))
        require(kind and (kind == MIME[ext] if ext in MIME else kind.endswith('xml')), INVALID)


def _validate(raw, ext):
    try:
        if ext == 'pdf':
            _pdf(raw)
        elif ext == 'docx':
            _docx(raw)
        else:
            _image(raw, ext)
    except Error:
        raise
    except ImportError:
        raise Error(503, 'Document parser unavailable / 文件检查组件不可用') from None
    except Exception:
        # Native parsers and XML/ZIP readers have distinct exceptions, sometimes containing document text.
        raise Error(422, INVALID) from None
