"""Read-only checks after 0092 save_managed / closure_write, before persistence."""
import base64
import binascii
import csv
import io
import re
from collections import defaultdict
from datetime import date, datetime
from zipfile import ZipFile

import je_guard
from core import Error, digest, encode, require


def _text(v):
    return '' if v is None else str(v).strip()


def _ordinal(v):
    return re.sub(r'^0+(?=[0-9]+$)', '', _text(v))


def _locations(r):
    """Index transport rows and original evidence in the same file/row space."""
    book = r['book_id']
    sheet = _text(r.get('sheet_name')).casefold()
    alias = _text(r.get('source_sheet')).casefold()
    require(not (sheet and alias and sheet != alias), '银行原件的工作表定位冲突')
    row = _ordinal(r.get('source_row')) or _ordinal(r.get('row'))
    if r.get('source_id') and _text(r.get('row')):
        require(row == _ordinal(r['row']), '流水行号与来源行号不一致')
    for field in ('source_id', 'sheet_content_sha256'):
        sha = _text(r.get(field)).lower()
        if sha:
            require(row and row.isascii() and row.isdigit() and row != '0', '银行来源缺少有效原表行号')
            # The sheet fingerprint already includes its name in 0092.
            scope = (sheet or alias, '', '', '') if field == 'source_id' else ('', '', '', '')
            yield (book, field, sha, row), scope
    o = r.get('origin_evidence')
    if o is not None:
        require(isinstance(o, dict) and _text(o.get('sha256')) and _text(o.get('row')), '银行原件定位不完整')
        # 0092 uses page to distinguish document rows only without a sheet/section.
        (_, sha, original_row), (sheet, section, page), leg = je_guard.cash_row_locator(r)
        yield (book, 'source_id', sha, original_row), (sheet.casefold(), section.casefold(), page, leg)


def _overlaps(a, b):
    # A missing qualifier cannot establish that two rows are different.
    return all(not x or not y or x == y for x, y in zip(a, b))


def _cash_rows(stores, book=None):
    for table in ('flows', 'checkpoints'):
        for r in stores.get(table, ()):
            if book is None or r['book_id'] == book:
                yield (table, str(r['id'])), r


def _check_rows(stores, previous=None, book=None, cutoff=None):
    old, prior, seen = {}, defaultdict(list), defaultdict(list)
    named, unnamed = set(), set()
    if previous:
        for ident, r in _cash_rows(previous):
            positions = tuple(_locations(r))
            old[ident] = r, positions
            for key, scope in positions:
                prior[key].append((scope, ident))
            if r.get('source_id') and (_text(r.get('sheet_name')) or _text(r.get('source_sheet'))):
                named.add((r['book_id'], _text(r['source_id']).lower()))

    for ident, r in _cash_rows(stores, book):
        positions = tuple(_locations(r))
        active = cutoff is None or je_guard.period_locked(r.get('date'), cutoff)
        if active and r.get('source_id'):
            sheets = named if _text(r.get('sheet_name')) or _text(r.get('source_sheet')) else unnamed
            sheets.add((r['book_id'], _text(r['source_id']).lower()))
        if ident in old:
            before, original = old[ident]
            if positions or original:
                require(positions == original and r.get('source_cells') == before.get('source_cells')
                        and r.get('file_name') == before.get('file_name')
                        and _ordinal(r.get('source_row')) == _ordinal(before.get('source_row'))
                        and _ordinal(r.get('row')) == _ordinal(before.get('row')),
                        '已保存的银行流水或余额不能改写来源位置')
        for key, scope in positions:
            for other, in_period in seen[key]:
                if (active or in_period) and _overlaps(scope, other):
                    raise Error(409, '银行原件行重复，流水和余额不得共用同一来源位置')
            if ident not in old:
                for other, other_id in prior.get(key, ()):
                    if _overlaps(scope, other):
                        # 0092 already requires a scoped replace for an exact reimport.
                        before, original = old[other_id]
                        require(other_id[0] == ident[0] and (key, scope) in original and
                                all(before.get(k) == r.get(k) for k in je_guard.ORIGIN_CONTENT),
                                '已使用的银行原件行不能省略定位或改作其他流水', 409)
        # A direct import can name the same row as both transport and original.
        for key, scope in positions:
            seen[key].append((scope, active))
    require(named.isdisjoint(unnamed), '已使用的同一银行原件不能省略工作表名')


_OPEN = ('Entity Opening_Date Account_Code Account_Name Opening_USD Opening_Source Reference_Date '
         'Reference_USD Original_File Original_Sheet Original_Row Original_SHA256').split()
_JE = ('Entity Voucher_No Voucher_Date Value_Date Account_Code Account_Name Direction Currency '
       'Original_Amount USD_Amount Description Project Original_File Original_Sheet Original_Row '
       'Original_SHA256 Original_Voucher_No Source_Currency Native_Status').split()


def _source(sources, sha, name):
    src = sources.get(sha)
    require(src and src.get('content_b64'), '定稿原件缺失，请重新加载原件', 409)
    try:
        raw = base64.b64decode(src['content_b64'], validate=True)
    except (ValueError, TypeError, binascii.Error):
        raise Error(409, '定稿原件编码错误') from None
    require(src.get('sha256') == sha == digest(raw) and src.get('size') == len(raw),
            '定稿原件大小或 SHA-256 不符', 409)
    require(0 < len(raw) <= 32*1024*1024 and name in [src['name'], *src.get('names', [])],
            '定稿原件文件名或大小不符')
    return raw


def _cell(v):
    if isinstance(v, datetime):
        return v.date().isoformat()
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return _text(v)


def _template(raw, sheet, fields):
    """0092 JEFinalArchive: unique header, physical row numbers, CSV or XLSX."""
    def read(rows):
        indexed = ((n, [_cell(v) for v in values]) for n, values in enumerate(rows, 1))
        lines = ((n, values) for n, values in indexed if any(values))
        _, headers = next(lines, (0, []))
        headers = [h.lstrip('\ufeff') for h in headers]
        if not set(fields).issubset(headers):
            return None
        names = [h for h in headers if h]
        require(len(names) == len(set(names)), '定稿表头重复')
        cols = [(k, headers.index(k)) for k in fields]
        return [(n, {k: values[i] if i < len(values) else '' for k, i in cols}) for n, values in lines]

    try:
        if raw.startswith(b'PK'):
            from openpyxl import load_workbook
            with ZipFile(io.BytesIO(raw)) as z:
                require(sum(i.file_size for i in z.infolist()) <= je_guard.MAX_BODY, '定稿工作簿解压后过大')
            wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True, keep_links=False)
            try:
                found = {}
                for ws in wb.worksheets:
                    ws.reset_dimensions()
                    rows = read(ws.iter_rows(values_only=True))
                    if rows is not None:
                        found[ws.title] = rows
            finally:
                wb.close()
        else:
            found = {'Sheet1': read(csv.reader(io.StringIO(raw.decode('utf-8-sig'), newline=''), strict=True))}
    except Error:
        raise
    except Exception as exc:
        raise Error(422, '无法读取定稿 CSV 或 XLSX 原件') from exc
    require(len(found) == 1 and found.get(sheet), '定稿工作表、表头或数据行不符')
    return found[sheet]


def _cents(value):
    match = re.fullmatch(r'(-?)([0-9]+)(?:\.([0-9]{1,2}))?', value)
    require(match, '定稿金额须精确到分')
    sign, units, fraction = match.groups()
    n = int(units)*100 + int((fraction or '').ljust(2, '0'))
    require(n <= 9007199254740991, '定稿金额超出安全范围')
    return -n if sign else n


def _origin(r):
    row = r['Original_Row']
    require(r['Original_File'] and r['Original_Sheet'] and re.fullmatch(r'[0-9]+(?:\.0+)?', row)
            and re.fullmatch('[0-9a-fA-F]{64}', r['Original_SHA256']), '定稿原始文件、表名、行号或摘要无效')
    n = int(row.split('.')[0])
    require(0 < n <= 9007199254740991, '定稿原行无效')
    return dict(original_file=r['Original_File'], original_sheet=r['Original_Sheet'],
                original_row=n, original_sha256=r['Original_SHA256'].lower())


def _read_tb(book, m, sources):
    entity = _text(book['name'])
    p = m['archive_period']
    start, end = p['start'], p['end']
    opening = date.fromordinal(date.fromisoformat(start).toordinal()-1).isoformat()
    require(m['status'] == 'verified' and m['date'] == opening and m['reference_date'] == end
            and je_guard.period_bounds(p['kind'], start) == (start, end), '定稿期间不符')
    raw = _source(sources, m['source_id'], m['file_name'])
    tb = {}
    for n, r in _template(raw, m['sheet_name'], _OPEN):
        code, name = r['Account_Code'], r['Account_Name']
        require(r['Entity'] == entity and r['Opening_Date'] == opening and r['Reference_Date'] == end
                and code and name and code not in tb, '定稿 TB 主体、日期或科目不符')
        o = _origin(r)
        source = r['Opening_Source'] or f"{r['Original_File']} / {r['Original_Sheet']}!E{o['original_row']}"
        tb[code] = dict(code=code, name=name, cents=_cents(r['Opening_USD']), reference=_cents(r['Reference_USD']),
                        source=source, normalized_row=n, **o)
    # Compare JSON types too. In Python True == 1, including inside dicts.
    require(encode(m['rows']) == encode(list(tb.values())), '定稿 TB 与原件的科目、余额或来源行不符')
    return tb


def _read_journal(book, period, source, raw, tb):
    bid, entity = book['id'], _text(book['name'])
    start, end = period['start'], period['end']
    entries = _template(raw, source['sheet_name'], _JE)
    groups, activity, used = {}, defaultdict(int), set()
    for n, r in entries:
        no, day, value_day = r['Voucher_No'], r['Voucher_Date'], r['Value_Date']
        require(no and r['Entity'] == entity and all(je_guard.investment_date(d) and start <= d <= end
                for d in (day, value_day)), '定稿 JE 主体、凭证号或日期不符')
        code, side, ccy = r['Account_Code'], r['Direction'].upper(), r['Currency'].upper()
        original_no, status = r['Original_Voucher_No'], r['Native_Status'].lower()
        o = _origin(r)
        row = o.pop('original_row')
        key = (o['original_sha256'], o['original_sheet'], row, side, status)
        require(key not in used and original_no and code and side in ('D', 'C') and re.fullmatch('[A-Z]{3}', ccy),
                '定稿 JE 存在重复原行或无效分录')
        used.add(key)
        usd, native = _cents(r['USD_Amount']), _cents(r['Original_Amount'] or '0')
        require(usd >= 0 and native >= 0 and (r['Original_Amount'] or 'missing' in status or 'report_only' in status),
                '定稿 JE 金额或原币缺失标识无效')
        line = dict(dr_cr=side, code=code, account=r['Account_Name'] or tb.get(code, {}).get('name', ''),
                    currency=ccy, amount_cents=native, usd_cents=usd, desc=r['Description'], project=r['Project'],
                    historical_source_row=row, historical_value_date=value_day, historical_original_number=original_no,
                    historical_source_currency=r['Source_Currency'])
        if not r['Original_Amount']:
            line['historical_native_missing'] = True
        if 'report_only' in status:
            line['historical_report_only'] = True
        if 'negative' in status or status == 'split_native':
            line['historical_native_negative'] = True
        group = groups.setdefault(no, dict(date=day, original=o, lines=[], refs=[], balance=0))
        require(group['date'] == day and group['original'] == o, '同号定稿 JE 日期或原件不一致')
        group['lines'].append(line)
        group['refs'].append(dict(source, book_id=bid, source_row=n))
        change = usd if side == 'D' else -usd
        group['balance'] += change
        activity[code] += change

    return groups, activity, len(entries)


def _verify_archive(book, m, vouchers, sources):
    tb = _read_tb(book, m, sources)
    require(vouchers, '定稿 JE 缺失')
    proof = vouchers[0]['historical_import']
    source = dict(source_id=m['archive_je_source_id'], file_name=proof['file_name'], sheet_name=proof['sheet_name'])
    raw = _source(sources, source['source_id'], source['file_name'])
    groups, activity, count = _read_journal(book, m['archive_period'], source, raw, tb)
    require(len(vouchers) == len(groups) and {v['no'] for v in vouchers} == set(groups),
            '定稿 JE 凭证号或张数不符')
    for v in vouchers:
        g = groups[v['no']]
        lines = g['lines']
        expected = dict(kind='final-je', **source, **g['original'],
                        source_rows=[a['source_row'] for a in g['refs']],
                        original_rows=list(dict.fromkeys(l['historical_source_row'] for l in lines)),
                        original_numbers=list(dict.fromkeys(l['historical_original_number'] for l in lines)))
        require(not g['balance'] and v['entity'] == book['name'] and v['date'] == g['date']
                and v['period'] == g['date'][:7].replace('-', '') and v['status'] == 'posted'
                and v['rule_code'] == 'HISTORICAL_FINAL' and not v.get('source_ids') and not v.get('source_rows')
                and encode(v['historical_import']) == encode(expected)
                and encode(v['source_refs']) == encode(g['refs']) and encode(v['lines']) == encode(lines),
                '定稿 JE 与原件的凭证、分录或来源行不符')
    counts = dict(vouchers=len(groups), lines=count, accounts=len(tb), mismatches=0)
    require(encode(m.get('archive_counts', counts)) == encode(counts) and sum(x['cents'] for x in tb.values()) == 0 and
            all(tb.get(k, {}).get('cents', 0) + activity[k] == tb.get(k, {}).get('reference', 0)
                for k in tb.keys() | activity.keys()), '定稿 TB 与 JE 逐科目勾稽不符')


def _archives(stores, book=None):
    finals, vouchers = {}, defaultdict(list)
    for r in stores.get('meta', ()):
        if r.get('key') != 'historical_opening_tb' or book is not None and r['book_id'] != book:
            continue
        m = r['value']
        if m.get('archive_mode') == 'source_final' or m.get('archive_je_source_id'):
            require(m.get('archive_mode') == 'source_final' and r['book_id'] not in finals, '定稿记录重复或状态错误')
            finals[r['book_id']] = m
    for v in stores.get('vouchers', ()):
        if book is not None and v['book_id'] != book:
            continue
        proof = v.get('historical_import')
        if v.get('rule_code') == 'HISTORICAL_FINAL' or isinstance(proof, dict) and proof.get('kind') == 'final-je':
            require(v['book_id'] in finals, '历史定稿凭证缺少 TB 原件依据')
            vouchers[v['book_id']].append(v)
    if finals:
        books = {b['id']: b for b in stores['books']}
        sources = {s['id']: s for s in stores['sources']}
        for bid, m in finals.items():
            _verify_archive(books[bid], m, vouchers[bid], sources)
    return finals


def _balances(stores, bid, cutoff, seal):
    require(seal.get('book_id', bid) == bid and seal.get('cutoff', cutoff) == cutoff,
            '封存主体或截止日不符')
    book = next((b for b in stores.get('books', ()) if b['id'] == bid), {})
    if 'tb_ending' not in seal:
        # Legacy 0092 non-period closures only reconcile native bank intervals.
        require('period_kind' not in book and not book.get('operating_start') and not seal.get('tb_evidence'),
                '期间封存缺少 TB 终值')
        return
    require(isinstance(seal['tb_ending'], list) and seal['tb_ending'], '封存 TB 为空')
    targets, currencies = defaultdict(set), defaultdict(set)
    for r in stores.get('bank_accounts', ()):
        if r.get('book_id') != bid or _text(r.get('nature')).lower() not in ('', 'cash'):
            continue
        key = je_guard.cash_map_key(r)
        code = _text(r.get('cash_code') if r.get('cash_code') is not None else r.get('code'))
        targets[key].add(code)
        currencies[key[0], code].add(key[2])

    ending = {}
    for row in seal['tb_ending']:
        code = _text(row['code'])
        require(code and code not in ending and type(row['cents']) is int, '封存 TB 科目重复或金额无效')
        ending[code] = row['cents']
    totals, accounts = defaultdict(int), set()
    for cp in stores.get('checkpoints', ()):
        if cp.get('book_id') != bid or cp.get('date') != cutoff or cp.get('historical_cash'):
            continue
        kind = _text(cp.get('checkpoint_type') or cp.get('kind') or cp.get('type')).lower()
        if kind == 'opening' or kind != 'ending' and re.search('opening|期初', _text(cp.get('description')), re.I):
            continue
        # Native checkpoints only: never add HKD, etc. to a USD closing TB.
        if _text(cp.get('currency')).upper() != 'USD':
            continue
        key = je_guard.cash_map_key(cp)
        require(not book or key[0] == _text(book['name']), '银行期末余额主体与封存账套不符')
        codes = targets.get(key)
        require(codes and len(codes) == 1 and '' not in codes, '美元银行期末余额缺少唯一现金科目映射')
        code = next(iter(codes))
        if currencies[key[0], code] != {'USD'}:
            continue
        account = (key, _text(cp.get('acct')))
        require(account not in accounts, '同一银行账号存在重复美元期末余额')
        accounts.add(account)
        cents = je_guard.cash_cents(cp.get('balance'))
        require(cents is not None and code in ending, '现金科目 ' + code + ' 缺少美元期末余额或 TB 终值')
        totals[code] += cents
    for code, bank in totals.items():
        diff = bank - ending[code]
        require(diff == 0, f'现金科目 {code} 银行 {bank} 美分，TB {ending[code]} 美分，差额 {diff:+d} 美分')


def check_save(current, candidate):
    """Validate the complete, rehydrated 0092 candidate before saving."""
    try:
        previous, stores = current['stores'], candidate['stores']
        _check_rows(stores, previous)
        finals = _archives(stores)
        for m in previous.get('meta', ()):
            if m.get('key') == 'historical_opening_tb' and m['value'].get('archive_mode') == 'source_final':
                require(finals.get(m['book_id']) == m['value'], '已核实的历史定稿不可移除或改写', 409)
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError) as exc:
        raise Error(422, '银行来源或定稿数据格式无效') from exc


def check_lock(data, book_id, cutoff, seal):
    """Check the server-generated seal, without mutating the snapshot or control."""
    try:
        stores = data['stores']
        _check_rows(stores, book=book_id, cutoff=cutoff)
        finals = _archives(stores, book_id)
        evidence = seal.get('tb_evidence') or {}
        require(evidence.get('end', cutoff) == cutoff, '封存 TB 截止日不符')
        proof = evidence.get('proof') or {}
        if proof.get('kind') == 'source_final':
            archive = finals.get(book_id)
            require(archive and all(proof.get(k) == archive[k] for k in ('source_id', 'archive_je_source_id')),
                    '封存 TB 与历史定稿原件依据不符')
        _balances(stores, book_id, cutoff, seal)
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError) as exc:
        raise Error(422, '银行来源、定稿或封存数据格式无效') from exc
