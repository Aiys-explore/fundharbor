"""Independent bank reconciliation against immutable FundHarbor postings only."""
import base64
import calendar
import csv
import io
import json
import re
import unicodedata
import zipfile
from collections import defaultdict
from contextlib import contextmanager
from datetime import date, datetime
from decimal import Decimal

import accounts
import team
from core import Error, clean, digest, encode, many, now, one, require, uid


def install(db):
    """Do not use executescript here: the caller may own a transaction."""
    db.execute("""create table if not exists bank_batches(
        id text primary key not null, fund text not null references funds, month text not null,
        maker text not null references users, duty text not null, created text not null,
        signature text not null, snapshot text not null)""")
    db.execute('create index if not exists bank_period on bank_batches(fund,month)')
    db.execute("""create table if not exists bank_reviews(
        batch text primary key not null references bank_batches, reviewer text not null references users,
        duty text not null, decided text not null, accepted integer not null check(accepted in (0,1)),
        note text not null)""")
    db.execute("""create table if not exists bank_matches(
        fund text not null references funds, source text not null, entry text not null,
        batch text not null references bank_batches, primary key(fund,source), unique(fund,entry))""")
    # INSERT OR REPLACE can bypass DELETE triggers when recursive_triggers is off.
    conflicts = {'bank_batches': 'id=new.id', 'bank_reviews': 'batch=new.batch',
                 'bank_matches': 'fund=new.fund and (source=new.source or entry=new.entry)'}
    for name, conflict in conflicts.items():
        db.execute(f"""create trigger if not exists {name}_no_replace before insert on {name}
                     when exists(select 1 from {name} where rowid=new.rowid or ({conflict}))
                     begin select raise(abort,'immutable bank record'); end""")
        for action in ('update', 'delete'):
            db.execute(f"""create trigger if not exists {name}_no_{action} before {action} on {name}
                         begin select raise(abort,'immutable bank record'); end""")


def _hash(value):
    return digest(encode(value).encode())


def _period(month):
    require(isinstance(month, str) and re.fullmatch(r'20[0-9]{2}-(0[1-9]|1[012])', month),
            'Choose a month / 请选择月份')
    y, m = map(int, month.split('-'))
    return month + '-01', month + '-' + str(calendar.monthrange(y, m)[1])


def _context(db, user, role, f, path, p):
    who = user['id']
    grant = one(db, """select g.role from grants g join users u on u.id=g.user
        where g.user=? and g.fund=? and u.active=1 and u.admin=0""", who, f)
    require(grant and not dict(user).get('admin') and role in ('prepare', 'review', 'read'),
            'No bank access / 无银行对账权限', 403)
    require(p.get('fund', f) == f and p.get('asUser', who) == who,
            'Identity changed / 身份或基金已变化', 409)
    ctx = team.actor(db, f, grant['role'], user, path, p)
    require(ctx['role'] == role, 'Role changed / 工作角色已变化', 403)
    team.permit(ctx, 'ledger')
    return ctx


def _ledger(db, f, month):
    start, end = _period(month)
    rules = [dict(r, payload=json.loads(r['payload'])) for r in many(db, """
        select kind,status,payload from actions where fund=? and kind='op' and status='approved'
        and json_extract(payload,'$.type')='account_rule' order by rowid desc""", f)]
    chart = accounts.categories(rules, end)
    # A reversal can invalidate an old candidate even when dated after this month.
    blocked = {r[0]: 'reversing' for r in db.execute("""
        select json_extract(a.payload,'$.original') from actions a
        where a.fund=? and a.kind='manual' and a.status in ('pending','approved')
        and not exists(select 1 from postings where item=a.id)
        and json_extract(a.payload,'$.original') is not null""", (f,))}
    for r in db.execute("""select json_extract(snapshot,'$.original') from postings
                           where fund=? and json_extract(snapshot,'$.original') is not null""", (f,)):
        blocked[r[0]] = 'reversed'
    used = {row[0] for row in db.execute('select entry from bank_matches where fund=?', (f,))}
    groups, lines = {}, defaultdict(list)
    for post in db.execute("""select item,day,seq,snapshot from postings
                              where fund=? and day<=? order by day,seq""", (f, end)):
        s = json.loads(post['snapshot'])
        je = s.get('je') or s.get('basis') or {}
        book = str(je['book']) if je else ''
        for i, line in enumerate(s['lines'], 1):
            name = line['account']
            if not chart.get(name, {}).get('cash'):
                continue
            code = str(line['native_code']) if je else ''
            ccy = line['native_currency'] if je else line['currency']
            native = line['native_cents'] if je else line['amount_cents']
            sign = 1 if line['dr_cr'] == 'D' else -1
            key = _hash([f, book, name, code, ccy])
            acc = groups.setdefault(key, dict(id=key, book=book, entity=je.get('entity', ''),
                account=name, code=code, currency=ccy, opening=0, closing=0, count=0))
            acc['closing'] += sign * native
            if post['day'] < start or s.get('basis', {}).get('kind')=='opening':
                acc['opening'] += sign * native
                continue
            if line.get('reval'):continue
            entry = post['item'] + ':' + str(i)
            state = 'reversal' if s.get('original') else blocked.get(post['item'], '')
            if not state:
                state = 'cleared' if entry in used else ('open' if native else 'zero')
            acc['count'] += 1
            lines[key].append(dict(id=entry, accountId=key, day=post['day'], seq=post['seq'],
                line=i, source=s['source'], number=je.get('number', ''), amount=sign * native,
                cny=sign * line['amount_cents'], state=state))
    return groups, lines


def handle(db, user, role, f, path, p):
    if path in ('bank_submit', 'bank_review'):
        with _atomic(db):
            ctx = _context(db, user, role, f, path, p)
            if path == 'bank_submit':
                require(role == 'prepare', 'Preparer only / 仅经办岗可提交', 403)
                return _submit(db, f, user['id'], ctx['duty'], p)
            require(role == 'review', 'Reviewer only / 仅复核岗可核签或退回', 403)
            return _review(db, f, user['id'], ctx, p)
    ctx = _context(db, user, role, f, path, p)
    if path == 'bank_detail':
        return _detail(db, f, p.get('id'), role)
    if path == 'bank_overview':
        groups, _ = _ledger(db, f, p.get('month'))
        return dict(accounts=list(groups.values()), batches=many(db, _SUMMARY + """
            where b.fund=? and b.month=? order by b.rowid desc""", f, p['month']))
    if path == 'bank_excel':
        require(role != 'read', 'No export / 查询岗禁止导出', 403)
        batch = _detail(db, f, p.get('id'), role)
        require(batch['signature'] == p.get('signature'), 'Refresh this batch / 请刷新对账批次', 409)
        return _workbook(one(db, 'select name from funds where id=?', f)['name'], batch)
    if path == 'bank_template':
        require(role != 'read', 'No export / 查询岗禁止导出', 403)
        return _template(p.get('month'), p.get('lang') == 'en')
    if path in ('bank_columns', 'bank_preview'):
        require(role == 'prepare', 'Preparer only / 仅经办岗可导入', 403)
        if path == 'bank_columns':
            return dict(headers=_table(p)[0])
        return _preview(db, f, user['id'], ctx['duty'], p)
    raise Error(404, 'Unknown bank request / 未知银行对账操作')


MAX_BYTES = 10_000_000
MAX_ROWS, MAX_COLUMNS = 1000, 64
FIELDS = {'account', 'day', 'currency', 'reference', 'amount', 'balance', 'inflow', 'outflow'}
REQUIRED = {'account', 'day', 'currency', 'reference'}


def _norm(s):
    return unicodedata.normalize('NFKC', s).strip().casefold()


def _table(p):
    name, data = p.get('filename'), p.get('file')
    require(isinstance(name, str) and name.lower().endswith(('.csv', '.xlsx')) and
            len(name) <= 180 and not re.search(r'[/\\\x00-\x1f]', name),
            'Choose a CSV or XLSX file / 请选择 CSV 或 XLSX 文件')
    require(isinstance(data, str) and 0 < len(data) <= 4 * ((MAX_BYTES + 2) // 3),
            'File missing or over 10 MB / 文件为空或超过 10 MB')
    try:
        raw = base64.b64decode(data, validate=True)
        require(0 < len(raw) <= MAX_BYTES, 'File missing or over 10 MB / 文件为空或超过 10 MB')
        if name.lower().endswith('.csv'):
            try:
                text = raw.decode('utf-8-sig')
            except UnicodeDecodeError:
                text = raw.decode('gb18030')
            source = csv.reader(io.StringIO(text, newline=''), strict=True)
        else:
            source = _xlsx(raw)
        headers, rows = [], []
        for i, row in enumerate(source, 1):
            require(i <= MAX_ROWS + 1 and len(row) <= MAX_COLUMNS,
                    'Limit 1000 rows and 64 columns / 最多 1000 行数据、64 列')
            if i == 1:
                headers = [clean(v, 'Column / 列名', 100) for v in row]
                require(headers and len({_norm(v) for v in headers}) == len(headers),
                        'Duplicate or empty header / 列名重复或为空')
                continue
            if all(x is None or x == '' for x in row):
                continue
            require(len(row) == len(headers), f'Row {i} has wrong width / 第 {i} 行列数不一致')
            rows.append((i, dict(zip(headers, row))))
        require(headers and rows, 'No statement rows / 流水为空')
    except (ValueError, csv.Error, UnicodeError) as exc:
        raise Error(422, 'Cannot read statement / 文件编码或格式有误') from exc
    return headers, rows, digest(raw)


def _amount(value, i):
    text = str(value).strip()
    require(re.fullmatch(r'[+-]?(?:[0-9]{1,12}|[0-9]{1,3}(?:,[0-9]{3}){1,3})(?:\.[0-9]{1,2})?', text),
            f'Invalid amount at row {i} / 第 {i} 行金额无效，最多 12 位整数和 2 位小数')
    return int(Decimal(text.replace(',', '')) * 100)


def _read_rows(p, groups):
    headers, data, checksum = _table(p)
    columns = p.get('columns')
    require(type(columns) is dict and REQUIRED <= columns.keys() <= FIELDS and
            all(type(x) is str and x in headers for x in columns.values()) and
            len(set(columns.values())) == len(columns) and
            columns.keys() & {'amount', 'inflow', 'outflow'} in ({'amount'}, {'inflow', 'outflow'}),
            'Check column mapping / 请核对列名，金额和收支分列二选一')
    selected = p.get('accounts')
    require(type(selected) is list and 1 <= len(selected) <= 50,
            'Select 1–50 accounts / 请选择 1 至 50 个现金账户')
    scope, aliases = {}, {}
    for a in selected:
        require(type(a) is dict and set(a) == {'id', 'alias'} and isinstance(a['id'], str)
                and a['id'] in groups and a['id'] not in scope,
                'Invalid or duplicate account / 账户重复、失效或不属于本基金')
        acc = groups[a['id']]
        alias = clean(a['alias'], 'Account / 账户', 128)
        pair = (_norm(alias), acc['currency'])
        require(pair not in aliases, 'Ambiguous bank account / 同币种的流水账户名称须唯一')
        aliases[pair] = a['id']
        scope[a['id']] = dict(acc, alias=alias, bank=None)
    rows, keys = [], set()
    for i, values in data:
        row = {k: values[v] for k, v in columns.items()}
        ccy = str(row['currency']).strip().upper()
        key = aliases.get((_norm(str(row['account'])), ccy))
        require(key and row['account'] is not None,
                f'Unknown account or currency at row {i} / 第 {i} 行账户或币种与选择不符')
        day = row['day']
        if isinstance(day, datetime):
            day = day.date()
        day = str(day).strip().replace('/', '-')
        try:
            require(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', day) and
                    date.fromisoformat(day).isoformat()[:7] == p['month'],
                    f'Date outside period at row {i} / 第 {i} 行日期无效或不在本月')
        except ValueError as exc:
            raise Error(422, f'Invalid date at row {i} / 第 {i} 行日期无效') from exc
        if 'amount' in row:
            amount = _amount(row['amount'], i)
        else:
            incoming, outgoing = [_amount(row[k] if row[k] not in ('', None) else 0, i)
                                  for k in ('inflow', 'outflow')]
            require(min(incoming, outgoing) == 0 and max(incoming, outgoing) > 0,
                    f'Check debit and credit at row {i} / 第 {i} 行收支仅一侧可为正数')
            amount = incoming - outgoing
        require(amount, f'Zero amount at row {i} / 第 {i} 行金额为零')
        ref = row['reference']
        require(type(ref) in (str, int), f'Invalid reference at row {i} / 第 {i} 行引用无效')
        ref = clean(str(ref), f'Reference {i} / 第 {i} 行引用', 160)
        source = _hash([key, day, amount, _norm(ref)])
        require(source not in keys, f'Duplicate source at row {i} / 第 {i} 行流水来源重复', 409)
        keys.add(source)
        if row.get('balance') not in (None, ''):
            require(scope[key]['bank'] is None,
                    'One month-end balance per account / 每个账户只填一次期末余额')
            scope[key]['bank'] = _amount(row['balance'], i)
        rows.append(dict(key=source, row=i, accountId=key, day=day, amount=amount, reference=ref))
    require({r['accountId'] for r in rows} == scope.keys(),
            'Missing selected account / 文件中缺少所选账户的流水')
    for a in scope.values():
        a['difference'] = a['bank'] - a['closing'] if a['bank'] is not None else None
    return list(scope.values()), rows, checksum


def _preview(db, f, maker, duty, p):
    groups, ledger_lines = _ledger(db, f, p.get('month'))
    scope, rows, checksum = _read_rows(p, groups)
    entries = [line for a in scope for line in ledger_lines[a['id']]]
    candidates = defaultdict(list)
    for line in entries:
        if line['state'] == 'open':
            candidates[line['accountId'], line['day'], line['amount']].append(line['id'])
    used = {r[0] for r in db.execute('select source from bank_matches where fund=?', (f,))}
    for r in rows:
        require(r['key'] not in used, f"Already cleared at row {r['row']} / 第 {r['row']} 行来源已核销", 409)
        r['candidates'] = candidates[r['accountId'], r['day'], r['amount']]
    require(sum(len(r['candidates']) for r in rows) <= 50000,
            'Too many candidates. Split the file / 候选过多，请拆分文件')
    result = dict(month=p['month'], filename=p['filename'], sha256=checksum, columns=p['columns'],
                  accounts=scope, rows=rows, entries=entries,
                  unmatched=[r['key'] for r in rows if not r['candidates']],
                  outstanding=[e['id'] for e in entries if e['state'] == 'open'])
    return dict(result, signature=_hash([f, maker, duty, result]))


def _xlsx(raw):
    from openpyxl import load_workbook

    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            files = archive.infolist()
            require(len(files) <= 256 and sum(x.file_size for x in files) <= 24_000_000 and
                    len({x.filename for x in files}) == len(files),
                    'Oversized or ambiguous workbook / 工作簿解压后过大或存在同名成员')
            for member in files:
                name = member.filename.lower()
                require(not name.endswith('.bin') and 'externallinks/' not in name,
                        'Macros and links are unsupported / 请使用无宏、无外部链接的表格')
                if name.endswith(('.xml', '.rels')):
                    xml = archive.read(member)
                    require(b'\x00' not in xml and b'<!DOCTYPE' not in xml and b'<!ENTITY' not in xml,
                            'Unsupported XML in workbook / 工作簿 XML 格式不支持')
        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        try:
            require(len(wb.sheetnames) == len(wb.worksheets) == 1 and wb.active.sheet_state == 'visible',
                    'Use one visible worksheet / 请只保留一张可见工作表')
            sheet = wb.active
            sheet.reset_dimensions()  # Never silently trim data to a stale worksheet dimension.
            material = []
            for i, cells in enumerate(sheet.rows, 1):
                require(i <= MAX_ROWS + 1 and len(cells) <= MAX_COLUMNS,
                        'Limit 1000 rows and 64 columns / 最多 1000 行数据、64 列')
                require(not any(c.data_type in ('f', 'e') for c in cells),
                        f'Formula or error at row {i} / 第 {i} 行包含公式或错误，请用原值')
                values = [c.value for c in cells]
                if material:
                    values.extend([None] * (len(material[0]) - len(values)))
                material.append(values)
            return material
        finally:
            wb.close()
    except Error:
        raise
    except Exception as exc:
        raise Error(422, 'Cannot read XLSX / 无法读取 XLSX，请核对工作簿') from exc


def _template(month, en):
    import ledger
    from openpyxl import Workbook

    _period(month)
    wb = Workbook()
    ws = wb.active
    ws.title = 'Statement' if en else '银行流水'
    ledger.append(ws, ['Account', 'Date', 'Currency', 'Amount', 'Reference', 'Closing balance']
                  if en else ['账户', '日期', '币种', '金额', '引用', '期末余额'])
    ledger.append(ws, ['A', month + '-03', 'CNY', 10, 'DEMO-001', None])
    ledger.append(ws, ['A', month + '-04', 'CNY', -1.25, 'DEMO-002', 8.75])
    return ledger.excel(wb), 'Bank-template-' + month + '.xlsx'


@contextmanager
def _atomic(db):
    # The HTTP dispatcher already owns BEGIN IMMEDIATE. Direct clients need the same isolation.
    parent = db.in_transaction
    db.execute('savepoint bank_request' if parent else 'begin immediate')
    try:
        yield
        db.execute('release bank_request' if parent else 'commit')
    except BaseException:
        if parent:
            db.execute('rollback to bank_request')
            db.execute('release bank_request')
        else:
            db.rollback()
        raise


_SUMMARY = """select b.id,b.month,b.maker,m.name as makerName,b.created,
    d.reviewer,r.name as reviewerName,d.decided,
    case d.accepted when 1 then 'approved' when 0 then 'returned' else 'pending' end as status
    from bank_batches b join users m on b.maker=m.id
    left join bank_reviews d on d.batch=b.id left join users r on r.id=d.reviewer"""
_META = {'fund', 'asUser', 'asDuty', '_demo', '_session'}
_INPUT = {'month', 'filename', 'file', 'columns', 'accounts'}


def _detail(db, f, ident, role):
    require(type(ident) is str, 'Choose a batch / 请选择对账批次')
    summary = one(db, _SUMMARY + ' where b.fund=? and b.id=?', f, ident)
    require(summary, 'Unknown batch / 本基金没有此批次', 404)
    row = one(db, """select b.snapshot,b.signature,b.duty,d.note as reviewNote from bank_batches b
        left join bank_reviews d on d.batch=b.id where b.fund=? and b.id=?""", f, ident)
    snapshot = json.loads(row['snapshot'])
    require(row['signature'] == _hash([ident, f, summary['maker'], row['duty'], snapshot]),
            'Batch checksum mismatch / 批次校验失败', 409)
    value = dict(snapshot, **dict(summary), signature=row['signature'], reviewNote=row['reviewNote'])
    value.update(stale=False, reversals=[])
    if value['status'] != 'returned':
        groups, ledger_lines = _ledger(db, f, value['month'])
        current = [e for a in value['accounts'] for e in ledger_lines[a['id']]]
        selected = set(value['choices'].values())
        value['reversals'] = [e['id'] for e in current if e['id'] in selected and
                              e['state'] in ('reversing', 'reversed')]
        if value['status'] == 'pending':
            value['stale'] = current != value['entries'] or any(
                a['id'] not in groups or any(a[k] != v for k, v in groups[a['id']].items())
                for a in value['accounts'])
    if role == 'read':
        for field in ('filename', 'columns', 'sha256', 'note', 'reviewNote', 'signature', 'choices'):
            value.pop(field, None)
        for r in value['rows']:
            r.pop('reference')
        for a in value['accounts']:
            a.pop('alias')
    return value


def _submit(db, f, maker, duty, p):
    require(p.keys() <= _META | _INPUT | {'signature', 'choices', 'note'},
            'Submit original values only / 仅可提交原文件、映射和选择结果')
    trial = _preview(db, f, maker, duty, p)
    require(p.get('signature') == trial.pop('signature'), 'Trial changed / 原件或账务已变化，请重新试算', 409)
    choices = p.get('choices')
    require(type(choices) is dict and choices.keys() == {r['key'] for r in trial['rows']},
            'Decide each bank row / 请逐行选择分录或明确保留未匹配')
    picked, unmatched = set(), []
    for row in trial['rows']:
        selected = choices[row['key']]
        require(isinstance(selected, str) and (not selected or selected in row['candidates'] and selected not in picked),
                'Invalid or duplicate selection / 选择了无效或重复的分录')
        if selected:
            picked.add(selected)
        else:
            unmatched.append(row['key'])
        row['selected'] = selected
    outstanding = [e['id'] for e in trial['entries'] if e['state'] == 'open' and e['id'] not in picked]
    gaps = bool(outstanding or unmatched or any(a['difference'] != 0 for a in trial['accounts']))
    note = clean(p.get('note'), 'Explain differences / 请说明差异或未达原因', 500) if gaps or p.get('note') else ''
    exposure = sum(abs(e['cny']) for e in trial['entries'] if e['id'] in picked)
    require(exposure <= 9007199254740991, 'Split this batch / 金额合计超限，请拆分')
    # Pending statements reserve each source and selected entry. A return releases both.
    # Signing a difference-only batch records the exception without consuming a source.
    for row in db.execute("""select json_extract(b.snapshot,'$.choices') from bank_batches b
            left join bank_reviews d on d.batch=b.id where b.fund=? and b.month=? and d.batch is null""",
            (f, trial['month'])):
        require(not any(k in choices or v in picked for k, v in json.loads(row[0]).items()),
                'Pending review / 来源或分录已在待复核批次中', 409)
    batch = uid()
    trial.update(choices=choices, exposure=exposure, note=note, gaps=gaps, unmatched=unmatched, outstanding=outstanding)
    signature = _hash([batch, f, maker, duty, trial])
    db.execute("""insert into bank_batches(id,fund,month,maker,duty,created,signature,snapshot)
                  values(?,?,?,?,?,?,?,?)""", (batch, f, trial['month'], maker, duty, now(), signature, encode(trial)))
    return _detail(db, f, batch, 'prepare')


def _review(db, f, who, ctx, p):
    require(p.keys() <= _META | {'id', 'signature', 'accept', 'note', 'ack'} and
            type(p.get('accept')) is bool, 'Check review decision / 请核对复核操作及字段')
    batch = _detail(db, f, p.get('id'), 'review')
    require(who != batch['maker'], 'Independent review required / 经办人不能复核自己的对账', 403)
    team.permit(ctx, 'ledger', batch['exposure'])
    require(batch['status'] == 'pending' and p.get('signature') == batch['signature'],
            'Batch changed or decided / 批次已变化或已处理', 409)
    accept = p['accept']
    note = clean(p.get('note'), 'Return reason / 退回原因', 500) if not accept or p.get('note') else ''
    if accept:
        require(not batch['stale'], 'Ledger changed. Return for a new trial / 账务已变化，请退回重新试算', 409)
        require(not batch['gaps'] or p.get('ack') is True,
                'Acknowledge open items / 请确认保留未达、未匹配或余额差异')
        pairs = [(f, k, v, batch['id']) for k, v in batch['choices'].items() if v]
        db.executemany('insert into bank_matches(fund,source,entry,batch) values(?,?,?,?)', pairs)
    db.execute("""insert into bank_reviews(batch,reviewer,duty,decided,accepted,note)
                  values(?,?,?,?,?,?)""", (batch['id'], who, ctx['duty'], now(), accept, note))
    return _detail(db, f, batch['id'], 'review')


def _workbook(fund, batch):
    from ledger import append
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    def money(n):
        if n is None:
            return None
        # Excel numbers retain at most 15 significant digits.
        return n / 100 if abs(n) < 10**15 else format(Decimal(n) / 100, '.2f')

    def voucher(e):
        return f"JE-{e['seq']:06} / {e['line']}" if e else ''

    def scope(a):
        return [a['alias'], a['entity'] or 'FH 运营账', a['book'], a['account'], a['code'], a['currency']]

    status = {'approved': '已核签', 'returned': '已退回', 'pending': '待复核'}[batch['status']]
    wb = Workbook()
    meta = wb.active
    meta.title = '对账信息'
    for key, value in [('项目', '内容'), ('基金', fund), ('期间', batch['month']), ('批次', batch['id']),
            ('状态', status), ('经办', batch['makerName']), ('提交时间', batch['created']),
            ('经办说明', batch['note']), ('复核', batch['reviewerName']), ('复核时间', batch['decided']),
            ('复核说明', batch['reviewNote']), ('选定笔数', sum(bool(v) for v in batch['choices'].values())),
            ('选定分录人民币绝对额合计', money(batch['exposure'])),
            ('文件', batch['filename']), ('文件 SHA-256', batch['sha256']), ('批次 SHA-256', batch['signature']),
            ('导出时检查', '已过期，请退回重算' if batch['stale'] else '见冲销提示'),
            ('冲销或申请中', '、'.join(batch['reversals']) or '无'), ('导出时间', now()),
            ('口径', '仅含 FH 已过账记录，原币元，借正贷负。余额差为银行期末减账面期末，空白表示缺少银行余额。'),
            ('核销范围', '只有已核签的选定行生效。待复核、退回、未达及未匹配均未核销。'),
            ('金额精度', '超过 15 位有效数字的分值以文本保存。')]:
        append(meta, [key, value])
    for field, header in batch['columns'].items():
        append(meta, ['来源列 · ' + field, header])

    balances = wb.create_sheet('余额差异')
    bank = wb.create_sheet('银行流水')
    journal = wb.create_sheet('总账分录')
    header = ['流水账户', '核算主体', '主体 ID', '现金科目', '原科目编码', '原币']
    append(balances, header + ['账面期初', '账面期末', '银行期末', '余额差', '未达笔数', '未匹配笔数'])
    append(bank, header + ['文件行', '日期', '引用', '原币金额', '核对结果', '候选凭证及行号',
                           '选定凭证及行号', '人民币金额', '来源指纹'])
    append(journal, header + ['凭证及行号', '日期', '来源编号', '原凭证号', '原币金额', '人民币金额',
                              '核对结果', '文件行', '分录标识', '冲销提示'])
    groups = {a['id']: a for a in batch['accounts']}
    entries = {e['id']: e for e in batch['entries']}
    selected = {r['selected']: r['row'] for r in batch['rows'] if r['selected']}
    outstanding, unmatched = defaultdict(int), defaultdict(int)
    for r in batch['rows']:
        e = entries.get(r['selected'])
        if not e:
            unmatched[r['accountId']] += 1
        candidates = ', '.join(voucher(entries[k]) for k in r['candidates'])
        append(bank, scope(groups[r['accountId']]) + [r['row'], r['day'], r['reference'], money(r['amount']),
               '已选' if e else '未匹配', candidates, voucher(e), money(e['cny']) if e else None, r['key']])
    labels = dict(open='未达', reversed='已冲销', reversal='冲销分录', reversing='冲销申请中',
                  cleared='此前已核销', zero='原币零额')
    for e in entries.values():
        if e['id'] not in selected and e['state'] == 'open':
            outstanding[e['accountId']] += 1
        append(journal, scope(groups[e['accountId']]) + [voucher(e), e['day'], e['source'], e['number'],
               money(e['amount']), money(e['cny']), '已选' if e['id'] in selected else labels[e['state']],
               selected.get(e['id']), e['id'], '请核查冲销' if e['id'] in batch['reversals'] else ''])
    for k, a in groups.items():
        append(balances, scope(a) + [money(a[s]) for s in ('opening', 'closing', 'bank', 'difference')]
               + [outstanding[k], unmatched[k]])

    head = PatternFill('solid', fgColor='26332F')
    white = Font(name='Microsoft YaHei', color='FFFFFF', bold=True, size=10)
    for sheet, monetary in [(meta, ()), (balances, (7, 8, 9, 10)), (bank, (10, 14)), (journal, (11, 12))]:
        sheet.freeze_panes = 'B2' if sheet == meta else 'C2'
        sheet.row_dimensions[1].height = 24
        if sheet != meta:
            sheet.auto_filter.ref = sheet.dimensions
        for c in sheet[1]:
            c.fill, c.font = head, white
            sheet.column_dimensions[get_column_letter(c.column)].width = 22
        for row in sheet.iter_rows(min_row=2):
            for n in monetary:
                row[n - 1].number_format = '#,##0.00;[Red](#,##0.00);0.00'
    meta.column_dimensions['A'].width = 32
    meta.column_dimensions['B'].width = 104
    bank.column_dimensions['O'].width = 68
    bank.column_dimensions['L'].width = 44
    journal.column_dimensions['O'].width = 32
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue(), 'Bank-' + batch['month'] + '-' + batch['id'][:8] + '.xlsx'
