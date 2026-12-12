"""FundHarbor JE 0092 working papers. No conversion or posting to the CNY ledger."""
import re
from datetime import date
from io import BytesIO
from itertools import chain

from core import Error, audit, digest, one, require

MAX_CENTS = 2**53 - 1
FIELDS = ('opening', 'debit', 'credit', 'closing')


def _text(value):
    return '' if value is None else str(value).strip()


def _day(value):
    try:
        if isinstance(value, str) and date.fromisoformat(value).isoformat() == value:
            return value
    except ValueError:
        pass
    raise Error(422, 'Invalid calendar date / 日期须为有效的 YYYY-MM-DD')


def _int(value, unsigned=False):
    require(type(value) is int and (0 if unsigned else -MAX_CENTS) <= value <= MAX_CENTS,
            'Invalid or unsafe integer cents / 分值无效或超出安全整数范围')
    return value


def _sum(values):
    n = 0
    for value in values:
        if value is None:
            return None
        n = _int(n + value)
    return n


def _code(row):
    value = row.get('code')
    require(type(value) in (int, str) and _text(value), 'Missing account code / 科目代码无效')
    return _text(value)


def _source(*parts):
    return ' · '.join(dict.fromkeys(_text(x) for x in parts if _text(x)))


def _location(ref, line=None):
    return _source(ref.get('original_file') or ref.get('file_name') or ref.get('Original_File') or ref.get('source_file'),
                   ref.get('original_sheet') or ref.get('sheet_name') or ref.get('source_sheet')
                   or ref.get('Original_Section') or ref.get('Original_Worksheet') or ref.get('sheet'),
                   line or ref.get('original_row') or ref.get('source_row') or ref.get('row')
                   or ref.get('Original_Locator') or ref.get('Original_Row'),
                   ref.get('original_sha256') or ref.get('Original_SHA256') or ref.get('source_id') or ref.get('sha256'))


def _basis(data, bid, meta, start, end):
    """Choose the latest eligible TB before start. Never roll through a later cutoff."""
    records = [m['value'] for m in meta if m.get('key') == 'historical_opening_tb']
    require(len(records) <= 1, 'Ambiguous opening TB / 同一主体有多份全科目期初', 409)
    stored = records[0] if records else {}
    seal = (data.get('_book_locks') or {}).get(bid, {})
    if not seal:
        seal = (data.get('_book_locks') or {}).get(str(bid), {})
    choices = []
    if stored.get('status') == 'verified' and stored.get('rows'):
        base, rows = _day(stored.get('date')), stored['rows']
        ref = stored.get('reference_date') or ''
        if base < start:
            choices.append((base, 'verified', rows, stored))
            # JEReports.storedTBOpening uses a matched independent final only.
            if (stored.get('archive_mode') == 'source_final' and ref and base < _day(ref) < start
                    and (stored.get('archive_period') or {}).get('end') == ref
                    and all(type(r.get('reference')) is int and abs(r['reference']) <= MAX_CENTS
                            for r in rows)):
                choices.append((ref, 'source_final', rows, stored))
    if seal.get('tb_ending') and _day(seal.get('cutoff')) < start:
        choices.append((seal['cutoff'], 'previous_seal', seal['tb_ending'], seal))
    if not choices:
        return dict(kind='unavailable', date=None, reference_date=None, source=''), {}
    dt, kind, rows, origin = max(reversed(choices), key=lambda c: c[0])
    matched = kind == 'verified' and end == stored.get('reference_date')
    source = (_source('R'+str(seal.get('revision', '')), (seal.get('tb_evidence') or {}).get('sha256'))
              if kind == 'previous_seal' else _location(origin))
    basis = dict(date=dt, kind=kind, reference_date=end if matched else None, source=source)
    fallback = (kind == 'verified' and stored.get('archive_mode') == 'source_final'
                and stored.get('reference_date') and stored['reference_date'] < start)
    chart = {}
    for a in rows:
        code = _code(a)
        require(code not in chart, 'Duplicate opening code / 期初科目重复', 409)
        cents = _int(a.get('reference' if kind == 'source_final' else 'cents'))
        ref = a.get('reference') if matched else None
        if ref is not None:
            _int(ref)
        chart[code] = dict(base=cents, reference=ref, name=_text(a.get('name')),
                           incomplete_final=bool(fallback and (type(a.get('reference')) is not int
                                                 or abs(a['reference']) > MAX_CENTS)),
                           source=_source(a.get('source') if kind != 'source_final' else dt,
                                          _location(a), source))
    return basis, chart


def _natural(value):
    return [int(s) if s.isdecimal() else s for s in re.split(r'([0-9]+)', value)]


def _journal(stores, book, meta, begin, end):
    """Like desk.js journalReport, compare IDs within each source, never by display number."""
    bid = book['id']
    flows = {_text(f['id']): f for f in stores.get('flows', []) if f.get('book_id') == bid}
    events = {_text(m['value'].get('key')): m['value'] for m in meta if m.get('key') == 'inv.event'}
    seen = {}
    cash = (('cash', v, v) for v in stores.get('vouchers', []) if v.get('book_id') == bid)
    inv = (('investment', m, m['value']) for m in meta if m.get('key') == 'inv.journal')
    for family, raw, v in chain(cash, inv):
        dt = _day(v.get('date'))
        if dt > end or (begin and dt <= begin):
            continue
        ident = _text(v.get('key') if family == 'investment' else v.get('id'))
        require(ident, 'Missing JE record ID / 缺少凭证稳定编号')
        require(not v.get('entity') or v['entity'] == book['name'],
                'Inconsistent JE entity / 凭证主体与账套不一致', 409)
        record = family + ':' + ident
        require(isinstance(v.get('lines'), list) and v['lines'], 'Empty JE voucher / 凭证缺少分录')
        if record in seen:
            prior = seen[record][0]
            require((dt, v['lines']) == (prior['date'], prior['lines']),
                    'Conflicting JE record / 同一记录有不同日期或分录', 409)
            continue
        if family == 'investment':
            event = events.get(ident, {})
            number = 'INV-' + dt.replace('-', '') + ('-'+str(raw['id']).zfill(5) if raw.get('id') is not None else '')
        else:
            number, event = _text(v.get('no')) or ident, {}
        refs = v.get('source_refs') or [flows.get(str(key), {}) for key in v.get('source_ids') or []]
        # JEFinalArchive packs one normalized reference per historical line, in line order.
        scoped = bool(v.get('historical_import') and v.get('source_refs') and len(refs) == len(v['lines']))
        line_refs = refs if scoped else []
        locators = [_location(v), _location(raw), _location(event), _location(event.get('raw') or {})]
        for ref in chain([] if scoped else refs, event.get('source_refs') or []):
            if ref.get('book_id', bid) == bid:
                locators.extend(_location(x) for x in ref.get('source_refs') or [ref]
                                if x.get('book_id', bid) == bid)
        seen[record] = (v, number, _source(*locators), event.get('kind'), line_refs)
    for record in sorted(seen, key=lambda k: (seen[k][0]['date'], _natural(k), k)):
        v, number, source, kind, line_refs = seen[record]
        historical = v.get('historical_import')
        mode = 'historical' if historical else 'manual' if v.get('entry_mode') == 'manual' else 'automatic'
        historical = historical if isinstance(historical, dict) else {}
        normal_rows = historical.get('source_rows') or []
        base = dict(voucher=number, date=v['date'], recordId=record, family=record.split(':')[0],
                    mode=mode, reason=_text(v.get('manual_reason')))
        lines = []
        for index, line in enumerate(v['lines'], 1):
            side, code = line.get('dr_cr'), _code(line)
            require(side in ('D', 'C'), 'Invalid JE side / 凭证方向无效')
            usd = _int(line.get('usd_cents'), True)
            flags = []
            currency = _text(line.get('currency')).upper()
            if not re.fullmatch('[A-Z]{3}', currency):
                flags.append('missing_currency')
                currency = ''
            amount = line.get('amount_cents')
            if line.get('historical_native_missing') or line.get('historical_report_only') or amount is None:
                flags.append('missing_native')
                amount = None
            else:
                _int(amount, True)
            if line.get('historical_report_only'):
                flags.append('report_only')
            if line.get('historical_native_negative'):
                flags.append('split_native')
            if (line.get('residual') or line.get('adjustment') or v.get('adjustment')
                    or kind == 'MARK' or v.get('kind') == 'MARK'
                    or (v.get('custody_monthly') or {}).get('supplement')
                    or _text(v.get('description')).startswith('Balance adjustment / ')
                    or (amount == 0 and usd > 0) or (amount and not usd)):
                flags.append('adjustment')
            loc = _location(historical, line.get('historical_source_row')) if historical else ''
            normalized = ''
            if line_refs:
                ref = line_refs[index-1]
                if ref.get('book_id', bid) == bid:
                    normalized = _location(ref)
            elif len(normal_rows) == len(v['lines']):
                normalized = _source(historical.get('file_name'), historical.get('sheet_name'),
                                     normal_rows[index-1], historical.get('source_id'))
            flow = flows.get(_text(line.get('source_flow_id')), {})
            lines.append(dict(**base, line=index, code=code, name=_text(line.get('account')),
                              side=side, currency=currency, amount_cents=amount, usd_cents=usd,
                              debit=usd if side == 'D' else 0, credit=usd if side == 'C' else 0,
                              memo=_text(line.get('desc') or v.get('description') or v.get('summary')),
                              project=_text(line.get('project')), flags=flags,
                              value_date=_text(line.get('historical_value_date')),
                              original_number=_text(line.get('historical_original_number') or v.get('no')),
                              source=_source(loc, normalized, _location(line), _location(flow), source)))
        yield lines


def _checks(lines):
    """USD controls the TB. Native currencies are compared only when comparable."""
    net = _sum(x['debit'] - x['credit'] for x in lines)
    if net:
        yield 'unbalanced_usd', net
    if lines[0]['mode'] == 'historical' or any(x['amount_cents'] is None or not x['currency'] for x in lines):
        return
    groups = {}
    for x in lines:
        k = x['currency']
        groups[k] = _int(groups.get(k, 0) + x['amount_cents'] * (1 if x['side'] == 'D' else -1))
    if not any(x['usd_cents'] for x in lines):
        if any(groups.values()) or any(x['currency'] == 'USD' or not x['amount_cents'] for x in lines):
            yield 'unbalanced_native', None
    elif len(groups) == 1 and (delta := next(iter(groups.values()))):
        yield 'unbalanced_native', delta


def _native_step(groups, line):
    code, ccy = line['code'], line['currency']
    row = groups.setdefault((code, ccy), dict(code=code, name=line['name'], currency=ccy,
                            opening=None, debit=0, credit=0, net=0, closing=None, missing=0, flags=[]))
    side = 'debit' if line['side'] == 'D' else 'credit'
    value = line['amount_cents'] if ccy else None
    if value is None:
        row['missing'] += 1
    row[side] = _sum([row[side], value])
    row['net'] = _sum([row['debit'], -row['credit']]) if row['credit'] is not None else None
    line['native_running'] = row['net']
    row['flags'] = sorted(set(row['flags'] + line['flags']))


def trial(data, book_id, start, end):
    """Return a new JE fullTrialBalance-compatible USD TB plus its roll-forward journal.

    An unavailable TB produces activity only. A new code in a verified full TB has
    the engine's implicit zero opening, always flagged separately from an observed zero.
    """
    require(_day(start) <= _day(end), 'Reversed date range / 起日不能晚于止日')
    stores = data['stores']
    require(type(book_id) in (str, int) and _text(book_id), 'Choose an entity / 请选择主体')
    books = [b for b in stores.get('books', []) if str(b['id']) == str(book_id)]
    require(len(books) == 1, 'Unknown or ambiguous entity / 找不到唯一主体', 404)
    book, bid = books[0], books[0]['id']
    meta = [m for m in stores.get('meta', []) if m.get('book_id') == bid]
    names = {_code(a): _text(a.get('name')) for a in stores.get('coa', []) if a.get('book_id') == bid}
    basis, anchors = _basis(data, bid, meta, start, end)
    known = basis['date'] is not None
    issues, rows, carry, entries = [], {}, [], []

    def account(code, name=''):
        if code in rows:
            return rows[code]
        a = anchors.get(code, {})
        flags = []
        if known and not a:
            flags.append('outside_opening')
        if code not in names:
            flags.append('missing_chart')
        if a.get('incomplete_final'):
            flags.append('incomplete_final')
        if basis['reference_date'] and a.get('reference') is None:
            flags.append('missing_reference')
        for kind in flags:
            issues.append(dict(kind=kind, code=code))
        base = a.get('base', 0 if known else None)
        rows[code] = dict(code=code, name=a.get('name') or names.get(code) or name,
                          source=a.get('source', ''), base=base, priorDebit=0, priorCredit=0,
                          opening=base, debit=0, credit=0, closing=base,
                          reference=a.get('reference'), difference=None, flags=flags)
        return rows[code]

    for code in anchors:
        account(code)
    if not known:
        issues.append(dict(kind='missing_opening'))
    elif delta := _sum(x['base'] for x in rows.values()):
        issues.append(dict(kind='unbalanced_opening', difference=delta))
    wanted = set(names) | {_text(a.get('cash_code')) for a in stores.get('bank_accounts', [])
                           if a.get('book_id') == bid and a.get('cash_code')}
    native, prior_native = {}, {}
    for lines in _journal(stores, book, meta, basis['date'], end):
        first = lines[0]
        prior = first['date'] < start
        for kind, diff in _checks(lines):
            issues.append(dict(kind=kind, recordId=first['recordId'], date=first['date'],
                               voucher=first['voucher'], difference=diff))
            for line in lines:
                line['flags'].append(kind)
        for line in lines:
            code = line['code']
            row = account(code, line['name'])
            line['name'] = line['name'] or row['name']
            for flag in line['flags']:
                if flag not in row['flags']:
                    row['flags'].append(flag)
            for side, field in (('debit', 'priorDebit'), ('credit', 'priorCredit')):
                key = field if prior else side
                row[key] = _int(row[key] + line[side])
            if prior:
                row['opening'] = _sum([row['base'], row['priorDebit'], -row['priorCredit']])
            row['closing'] = _sum([row['opening'], row['debit'], -row['credit']])
            line['balance'] = row['closing']
            _native_step(prior_native if prior else native, line)
            (carry if prior else entries).append(line)

    if known:
        for code in sorted(wanted - rows.keys()):
            issues.append(dict(kind='outside_opening', code=code))
    for row in rows.values():
        if row['reference'] is not None:
            row['difference'] = _int(row['closing'] - row['reference'])
            if row['difference']:
                row['flags'].append('reference_difference')
                issues.append(dict(kind='reference_difference', code=row['code'], difference=row['difference']))
    ordered = [rows[k] for k in sorted(rows)]
    totals = {k: _sum(x[k] for x in ordered) if known or k in ('debit', 'credit') else None for k in FIELDS}
    invalid = any(x['kind'] in ('unbalanced_opening', 'unbalanced_usd') for x in issues)
    balanced = False if invalid else (totals['opening'] == totals['closing'] == 0 and
                                      totals['debit'] == totals['credit']) if known else None
    return dict(book_id=bid, entity=book['name'], basis=basis, start=start, end=end,
                revision=data.get('_rev'), currency='USD', ledger='JE0092', rows=ordered,
                entries=entries, carry=carry, native=[native[k] for k in sorted(native)],
                issues=issues, totals=totals, balanced=balanced)


def _authorize(db, user, role, f, path, p):
    import team
    require(path in ('native_trial', 'native_excel'), 'Unknown JE report / 未知账簿查询', 404)
    grant = one(db, '''select g.role from grants g join users u on u.id=g.user
                       where g.user=? and g.fund=? and u.active=1 and not u.admin''', user['id'], f)
    require(grant and role in ('prepare', 'review', 'read') and p.get('fund', f) == f,
            'No accounting access / 无本基金账务权限', 403)
    ctx = team.actor(db, f, grant['role'], user, path, p)
    require(ctx['role'] == role, 'Role mismatch / 当前岗位不符', 403)
    team.permit(ctx, 'ledger')
    require(path != 'native_excel' or role != 'read', 'Read only / 只读不可导出', 403)


def handle(db, user, role, f, path, p):
    import je_workspace
    _authorize(db, user, role, f, path, p)
    data, control = je_workspace.load(db, f)
    revision = data['_rev']
    if path == 'native_trial' and p.get('catalog') is True:
        return dict(revision=revision, books=[dict(id=b['id'], name=b['name'])
                                             for b in data['stores']['books']], canExport=role != 'read')
    if path == 'native_excel' or 'revision' in p:
        require(type(p.get('revision')) is int and p['revision'] == revision,
                'JE revision changed, refresh the report / JE 版本已变化，请重新查询', 409)
    data = dict(data, _book_locks=control.get('book_locks', {}))
    result = trial(data, p.get('book_id', p.get('book')), p.get('start'), p.get('end'))
    result.update(canExport=role != 'read', fund=f)
    if role == 'read':
        result['basis'].pop('source', None)
        for row in result['rows']:
            row.pop('source', None)
        for line in chain(result['carry'], result['entries'], result['issues']):
            for field in ('source', 'memo', 'project', 'reason', 'original_number'):
                line.pop(field, None)
            if 'recordId' in line:
                scoped = (str(f), str(result['book_id']), line['recordId'])
                line['recordId'] = digest(je_workspace.canonical(scoped))[:20]
    if path == 'native_trial':
        return result
    result['checksum'] = one(db, 'select checksum from je_versions where fund=? and revision=?',
                             f, revision)['checksum']
    blob = _excel(result)
    stem = 'JE-0092-USD-R%d-%s-%s' % (revision, result['start'], result['end'])
    audit(db, user['id'], 'JE 多币种账簿导出', stem + ' · ' + str(result['book_id']), f, digest(blob))
    return blob, stem+'.xlsx'



_LABELS = {
    'verified': '已核期初', 'source_final': '定稿期末承接', 'previous_seal': '封存期末承接',
    'unavailable': '缺期初，仅列发生', 'outside_opening': '期初表未列科目',
    'missing_chart': '缺参考科目', 'missing_reference': '缺同期参考',
    'incomplete_final': '定稿参考不完整，按已核期初滚动',
    'reference_difference': '参考差异', 'missing_currency': '缺币种',
    'missing_native': '缺原币', 'report_only': '仅报告币', 'split_native': '原币拆分',
    'adjustment': '调整', 'unbalanced_opening': '期初不平', 'unbalanced_usd': '凭证 USD 不平',
    'unbalanced_native': '凭证原币不平', 'missing_opening': '缺期初',
}


def _flags(x):
    return ' · '.join(_LABELS[k] for k in x['flags'])


def _with_caches(workbook, caches):
    """openpyxl leaves formula values empty. Fill only generated numeric formula cells."""
    from zipfile import ZipFile, ZIP_DEFLATED
    raw, out = BytesIO(), BytesIO()
    workbook.save(raw)
    formula = re.compile(rb'(<c r="([A-Z]+[0-9]+)"[^>]*><f>[^<]*</f><v>)(</v>)')
    with ZipFile(raw) as src, ZipFile(out, 'w', ZIP_DEFLATED, compresslevel=3) as dst:
        for name in src.namelist():
            body = src.read(name)
            if name in caches:
                expected = caches[name]

                def fill(match):
                    value = expected.pop(match[2], None)
                    return match[1] + (value or b'') + match[3]

                body = formula.sub(fill, body)
                require(not expected, 'Cannot cache report formulas / 工作簿公式缓存不完整', 500)
            dst.writestr(name, body)
    return out.getvalue()


def _excel(report):
    """Formulas use generated row/column IDs. All imported text stays literal."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.workbook.properties import CalcProperties
    from decimal import Decimal
    from typing import NamedTuple

    class Formula(NamedTuple):
        expression: str
        cents: int | None
        scale: int = 100

    wb = Workbook()
    wb.calculation = CalcProperties(calcMode='auto', fullCalcOnLoad=True, forceFullCalc=True)
    caches, indices = {}, {}
    money = '#,##0.00;[Red](#,##0.00);0.00'
    head_fill = PatternFill('solid', fgColor='25483F')
    head_font = Font(name='Microsoft YaHei', size=10, bold=True, color='FFFFFF')
    body_font = Font(name='Microsoft YaHei', size=10, color='213A33')
    input_font = Font(name='Microsoft YaHei', size=10, color='145D98')
    fill_alt = PatternFill('solid', fgColor='F1F6F4')
    center = Alignment(vertical='center')

    def sheet(title, headers, widths, freeze='C2'):
        ws = wb.active if not caches else wb.create_sheet()
        ws.title, ws.freeze_panes = title, freeze
        ws.sheet_view.showGridLines = False
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.sheet_properties.tabColor = '336959'
        ws.page_setup.orientation = 'landscape'
        ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
        ws.print_title_rows = '1:1'
        caches['xl/worksheets/sheet%d.xml' % len(wb.worksheets)] = {}
        indices[ws] = 1
        ws.append(headers)
        ws.row_dimensions[1].height = 28
        for c, width in zip(ws[1], widths):
            ws.column_dimensions[c.column_letter].width = width
            c.font, c.fill, c.alignment = head_font, head_fill, center
        return ws

    def guard(n):
        require(abs(n) < 10**15, 'Excel precision exceeded / 金额超出 Excel 可精确重算范围')

    def append(ws, cells):
        indices[ws] += 1
        row = indices[ws]
        require(row <= 1048576, 'Too many Excel rows / 超出 Excel 单表行数上限')
        saved = caches['xl/worksheets/sheet%d.xml' % (wb.index(ws)+1)]
        for col, value in enumerate(cells, 1):
            if value is None:
                continue
            c = ws.cell(row, col)
            if isinstance(value, Formula):
                c.value = '=' + value.expression
                if value.cents is not None:
                    guard(value.cents)
                    saved[c.coordinate.encode()] = str(Decimal(value.cents)/value.scale).encode()
                if value.scale == 100:
                    c.number_format = money
            elif isinstance(value, str):
                text = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]', '\ufffd', value)
                require(len(text) <= 32767, 'Excel text too long / 来源文本超出 Excel 单元格上限')
                c.value = text
                c.data_type = 's'
            else:
                guard(value)
                c.value = value
            c.font = input_font if type(value) is int else body_font
            if row % 2 == 0:
                c.fill = fill_alt

    rows, prior, entries, native = (report[k] for k in ('rows', 'carry', 'entries', 'native'))
    basis, totals = report['basis'], report['totals']
    codes = {x['code']:i for i,x in enumerate(rows, 2)}
    groups = {(x['code'], x['currency']):i for i,x in enumerate(native, 2)}
    tb = sheet('全科目 TB', ['科目', '名称', '期初 USD', '借 USD', '贷 USD', '期末 USD', '同期参考 USD',
                          '差异 USD', '标记', '科目序', '期前借 USD', '期前贷 USD', '期初来源'],
               [18, 29, 19, 19, 19, 19, 19, 18, 38, 10, 20, 20, 55])
    base = sheet('期初依据', ['科目', '名称', '基准 USD 分', '同期参考 USD 分', '基准日', '依据', '溯源'],
                 [18, 29, 22, 22, 16, 28, 75])
    for x in rows:
        append(base, [x['code'], x['name'], x['base'], x['reference'], basis['date'],
                      '原版新增科目默认零' if 'outside_opening' in x['flags'] else _LABELS[basis['kind']],
                      x['source']])
    headers = ['凭证日期', '凭证号', '科目', '名称', '方向', '币种', 'USD 分', '原币分', '借 USD', '贷 USD',
               'USD 余额', '原币累计净发生', '原币借', '原币贷', '科目序', '原币序', '标记', '记录标识',
               '分录行', '来源类别', '制证方式', '原凭证号', '价值日', '摘要', '项目', '调整依据', '来源定位',
               '缺原币借', '缺原币贷']
    widths = [16, 24, 17, 26, 9, 10, 19, 19, 18, 18, 20, 22, 18, 18, 10, 10, 32, 30,
              10, 14, 14, 22, 16, 40, 22, 38, 75, 13, 13]

    for title, lines in [('期前明细', prior), ('序时账', entries)]:
        ws = sheet(title, headers, widths, 'D2')
        last, last_ccy = {}, {}
        for i, x in enumerate(lines, 2):
            code, ccy, value = x['code'], x['currency'], x['amount_cents']
            a, key = codes[code], (code, ccy)
            seed = f"'期初依据'!C{a}" if title == '期前明细' else f"'全科目 TB'!C{a}"
            prev = last.get(code, seed)
            opening = prev if prev == seed and title == '期前明细' else f'ROUND({prev}*100,0)'
            prev_native = last_ccy.get(key)
            usd = lambda d, n: Formula(f'IF(E{i}="{d}",G{i}/100,0)', x[n])
            native_side = lambda d: Formula(f'IF(E{i}<>"{d}",0,IF(OR(F{i}="",NOT(ISNUMBER(H{i}))),"",H{i}/100))',
                                             (value if ccy else None) if x['side'] == d else 0)
            missing = lambda d: Formula(f'IF(AND(E{i}="{d}",OR(F{i}="",NOT(ISNUMBER(H{i})))),1,0)',
                                        int(x['side'] == d and (not ccy or value is None)), 1)
            condition = f'ISNUMBER({prev_native}),' if prev_native else ''
            roll = (f'ROUND({prev_native}*100,0)+' if prev_native else '') + f'IF(E{i}="D",H{i},-H{i})'
            append(ws, [x['date'], x['voucher'], code, x['name'], x['side'], ccy, x['usd_cents'], value,
                        usd('D', 'debit'), usd('C', 'credit'),
                        Formula(f'IF(ISNUMBER({prev}),({opening}+IF(E{i}="D",G{i},-G{i}))/100,"")', x['balance']),
                        Formula(f'IF(AND({condition}ISNUMBER(M{i}),ISNUMBER(N{i})),({roll})/100,"")',
                                x['native_running']),
                        native_side('D'), native_side('C'), a, groups.get(key) if title == '序时账' else None,
                        _flags(x), x['recordId'], x['line'], x['family'], x['mode'], x['original_number'],
                        x['value_date'], x['memo'], x['project'], x['reason'], x['source'], missing('D'), missing('C')])
            last[code], last_ccy[key] = 'K'+str(i), 'L'+str(i)

    def sumif(title, key, identity, col, count, side=None):
        stop = max(count + 1, 2)
        def span(letter):
            return "'%s'!$%s$2:$%s$%d" % (title, letter, letter, stop)
        if side:
            return f'SUMIFS({span(col)},{span(key)},{identity},{span("E")},"{side}")'
        return f"SUMIF({span(key)},{identity},{span(col)})"

    for i, x in enumerate(rows, 2):
        opening, ref = f"'期初依据'!C{i}", f"'期初依据'!D{i}"

        def activity(side, field, earlier=False):
            title, count = ('期前明细', len(prior)) if earlier else ('序时账', len(entries))
            f = sumif(title, 'O', 'J'+str(i), 'G', count, side)
            return Formula(f+'/100', x[field])

        append(tb, [x['code'], x['name'],
                    Formula(f'IF(ISNUMBER({opening}),({opening}+ROUND(K{i}*100,0)-ROUND(L{i}*100,0))/100,"")', x['opening']),
                    activity('D', 'debit'), activity('C', 'credit'),
                    Formula(f'IF(ISNUMBER(C{i}),(ROUND(C{i}*100,0)+ROUND(D{i}*100,0)-ROUND(E{i}*100,0))/100,"")', x['closing']),
                    Formula(f'IF(ISNUMBER({ref}),{ref}/100,"")', x['reference']),
                    Formula(f'IF(AND(ISNUMBER(F{i}),ISNUMBER(G{i})),(ROUND(F{i}*100,0)-ROUND(G{i}*100,0))/100,"")', x['difference']),
                    _flags(x), i, activity('D', 'priorDebit', True), activity('C', 'priorCredit', True), x['source']])
    if rows:
        end = len(rows)+1
        append(tb, ['合计', None, *[Formula(f'IF(COUNT({c}2:{c}{end})={len(rows)},ROUND(SUM({c}2:{c}{end}),2),"")',
                                       totals[k]) for c, k in zip('CDEF', FIELDS)]])

    cc = sheet('原币发生', ['科目', '名称', '币种', '借原币', '贷原币', '净发生', '缺失行', '原币序', '标记'],
               [18, 28, 12, 20, 20, 20, 12, 10, 38])
    for i, x in enumerate(native, 2):
        def subtotal(col, side=None):
            return sumif('序时账', 'P', 'H'+str(i), col, len(entries), side)
        append(cc, [x['code'], x['name'], x['currency'],
                    Formula(f'IF({subtotal("AB")}>0,"",{subtotal("H","D")}/100)', x['debit']),
                    Formula(f'IF({subtotal("AC")}>0,"",{subtotal("H","C")}/100)', x['credit']),
                    Formula(f'IF(COUNT(D{i}:E{i})=2,(ROUND(D{i}*100,0)-ROUND(E{i}*100,0))/100,"")', x['net']),
                    Formula(subtotal('AB')+'+'+subtotal('AC'), x['missing'], 1), i, _flags(x)])
    info = sheet('核对说明', ['JE 0092 · USD', '基金与来源', '补充说明'], [30, 80, 52], 'B2')
    status = {True:'借贷平衡', False:'借贷不平，检查异常列表', None:'缺有效期初，无法核验余额'}
    for item in [
        ('范围', 'JE 原版工作底稿，独立于 FundHarbor 人民币已过账总账', '按凭证日期，余额借正贷负'),
        ('基金 ID', report['fund']), ('核算主体', report['entity'], str(report['book_id'])),
        ('起止日（含）', report['start'], report['end']), ('基准', _LABELS[basis['kind']], basis['date']),
        ('原版版本', 'R'+str(report['revision']), 'SHA-256 见下行'), ('版本校验值', report['checksum']),
        ('USD 检查', status[report['balanced']], '下列异常与标记为导出时记录'),
        ('期初', '基准 USD 分 ÷ 100 + 期前借 − 期前贷。期前明细只滚入期初。'),
        ('重算', '蓝色为数值输入。按固定科目序、原币序汇总。请在副本改动原始金额分值复算。'),
        ('原币', '按科目和币种分别累计各页净发生。缺原币或币种的相关合计留空。'),
        ('单位', '标明“分”的列为整数分，其余金额为货币单位。原币净发生不含期初。'),
        ('同期参考', '仅在止日与独立参考日一致时比较。未列入已核期初的新增科目按原版从零起算。')]:
        append(info, item)
    for issue in report['issues']:
        append(info, [_LABELS[issue['kind']], _source(issue.get('code'), issue.get('recordId'), issue.get('voucher')),
                      None if issue.get('difference') is None else str(issue['difference'])+' 分'])
    for ws in wb:
        if ws != info:
            ws.auto_filter.ref = f'A1:{get_column_letter(ws.max_column)}{max(1,ws.max_row-int(ws==tb and bool(rows)))}'
    return _with_caches(wb, caches)
