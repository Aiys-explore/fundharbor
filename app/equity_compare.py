"""Read-only month-end comparison against an independently filled FundHarbor XLSX."""
import base64
import binascii
import re
import zipfile
from collections import Counter, defaultdict
from decimal import Decimal
from io import BytesIO

from lxml import etree
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

import financials
import team
from core import Error, audit, digest, encode, one, require
from ledger import append

VERSION = 'FH-Equity-08.1'
MAX_FILE = 10_000_000
MAX_ROWS = 15000
MAX_FEN = 999_999_999_999_999  # 15 significant digits in Excel
MONEY = '#,##0.00;[Red](#,##0.00);0.00'
BAD_BOOK = 'Use the original two-sheet XLSX template / 请使用原始的双页 XLSX 模板'
STALE = 'Fund, period or figures changed. Download a new template / 基金、月份或取数已变，请重新下载模板'
DUPLICATE = 'Duplicate or invalid partner identity / 合伙人身份重复或无效'
HEAD = ('类别 Role', '编号 Code', '名称 Name', '指标 Metric', '核对口径 Basis',
        '运行数 FH · CNY', '外部核准数 Approved · CNY', '外部出处 External reference',
        '合同键 Key', '基金 ID Fund', '月份 Month', '月末 As of', '取数来源 FH source',
        '报表签名 Report SHA-256', '基金名称 Fund name', '适用性 Applicability')
# A GP's own investment and the Carry attributable to that GP are different balances.
PARTNER = {
    'paid': ('累计实缴', 'Paid in'),
    'distributed': ('累计已宣告净分配（实付＋未付）', 'Net declared (paid + unpaid)'),
    'paidOut': ('累计实付分配（不含 GP Carry）', 'Distributions paid ex GP Carry'),
    'unpaid': ('已宣告分配未付', 'Distributions payable'),
    'declaredCarry': ('LP 累计已分配 Carry', 'LP declared Carry'),
    'carryAccrued': ('LP 账面计提余额', 'LP accrued Carry'),
    'carry': ('LP 模拟清算扣除', 'LP estimated Carry charge'),
    'gpAccrued': ('GP 账面计提归属', 'GP booked allocation'),
    'carryIn': ('GP 模拟清算所得', 'GP estimated Carry allocation'),
    'carryPaid': ('GP 累计实收 Carry（扣回拨）', 'GP Carry received net of clawback'),
    'gross': ('分户计提前权益', 'Gross capital'),
    'net': ('期末净权益（不含 GP 模拟所得）', 'Closing equity ex GP Carry'),
    'nav': ('业绩净值（含未付分配）', 'Performance NAV incl. unpaid'),
}
FUND = {
    'gross': ('计提前净值', 'Gross NAV'),
    'carryBalance': ('账面 Carry 计提余额', 'Booked Carry balance'),
    'estimatedCarry': ('模拟清算 Carry', 'Estimated Carry'),
    'adjustment': ('待调整 Carry', 'Unbooked Carry adjustment'),
    'bookNet': ('估值调整后账面净值', 'Adjusted book NAV'),
    'net': ('分户净权益合计净值', 'Net NAV after estimated Carry'),
    'nav': PARTNER['nav'],
}
BY_ROLE = dict(declaredCarry='LP', carryAccrued='LP', carry='LP',
               gpAccrued='GP', carryIn='GP', carryPaid='GP')
STATUS = dict(match='相符 / Match', difference='差异 / Difference', missing='缺失 / Missing',
              no_basis='无依据 / No basis', not_applicable='不适用 / N/A')


def _authorize(db, user, role, f, path, p):
    who = user['id']
    grant = one(db, """select g.role from grants g join users u on u.id=g.user
        where g.user=? and g.fund=? and u.active=1 and u.admin=0""", who, f)
    require(grant and not dict(user).get('admin') and role in ('prepare', 'review'),
            'Reporting preparer or reviewer required / 仅限获财报授权的经办和复核', 403)
    require(p.get('fund', f) == f and p.get('asUser', who) == who,
            'Identity changed / 身份或基金已变化', 409)
    ctx = team.actor(db, f, grant['role'], user, path, p)
    require(ctx['role'] == role, 'Role changed / 工作角色已变化', 403)
    team.permit(ctx, 'reporting')


def _sum(values):
    values = list(values)
    return sum(values) if values and all(type(n) is int for n in values) else None


def _booked_gp(s, people):
    """Use only actual bookedGP links. Never proxy with the hypothetical GP or LP terms."""
    positions = (s.get('carryDetail') or {}).get('positions', s.get('wholeAttribution'))
    if not positions:
        return {}
    gps = {a['code']: a['id'] for a in people if a['kind'] == 'GP'}
    lps = {a['id']: a.get('carryAccrued') for a in people if a['kind'] == 'LP'}
    allocated = dict.fromkeys(gps.values(), 0)
    charged = defaultdict(int)
    seen = set()
    for entry in positions:
        identity = (entry.get('project'), entry.get('interest'))
        require(identity not in seen, DUPLICATE, 409)
        seen.add(identity)
        amount = entry.get('booked')
        if type(amount) is not int:
            return {}
        if amount:
            key = gps.get(entry.get('bookedGP'))
            if key is None or entry.get('interest') not in lps:
                return {}
            allocated[key] += amount
            charged[entry['interest']] += amount
    if any(charged[k] != v for k, v in lps.items()) or sum(allocated.values()) != s['balance'].get('carryBalance'):
        return {}
    return allocated


def _lines(s):
    people = s.get('capital') or []
    seen, codes = set(), set()
    for a in people:
        key, code = a.get('id'), a.get('code')
        require(isinstance(key, str) and key.strip() and not key.startswith('@') and key not in seen
                and isinstance(code, str) and code.strip() and code.strip().casefold() not in codes
                and a.get('kind') in ('LP', 'GP'), DUPLICATE, 409)
        seen.add(key)
        codes.add(code.strip().casefold())
    perf = {}
    for x in s.get('performance') or []:
        if x.get('scope') in ('LP', 'GP', 'fund'):
            ref = (x['scope'], x.get('id'))
            require(ref not in perf, DUPLICATE, 409)
            perf[ref] = x.get('nav')
    gp = _booked_gp(s, people)
    rows = []
    origins = dict(distributed='capital.paidOut + capital.unpaid', nav='performance.nav',
                   gpAccrued=('wholeAttribution' if 'wholeAttribution' in s else 'carryDetail.positions')+'.booked by bookedGP')

    def add(key, kind, code, name, metric, value, origin, applicable=True):
        require(value is None or type(value) is int and abs(value) <= MAX_FEN,
                'Amount outside exact XLSX range / 取数超出 Excel 精确金额范围', 409)
        title = (FUND if key == '@fund' else PARTNER)[metric]
        rows.append(dict(key=key, kind=kind, code=code, name=name, metric=metric, zh=title[0], en=title[1],
                         running=value if applicable else None, origin=origin, applicable=applicable))

    for a in people:
        key, kind = a['id'], a['kind']
        derived = dict(distributed=_sum((a.get('paidOut'), a.get('unpaid'))),
                       nav=perf.get((kind, key)), gpAccrued=gp.get(key))
        for metric in PARTNER:
            add(key, kind, a['code'], a.get('name') or '—', metric, derived.get(metric, a.get(metric)),
                origins.get(metric, 'capital.'+metric), BY_ROLE.get(metric, kind) == kind)
    detail = list(rows)
    for key, role in (('@LP', 'LP'), ('@GP', 'GP'), ('@total', 'ALL')):
        group = [r for r in detail if r['applicable'] and (role == 'ALL' or r['kind'] == role)]
        if not group and role != 'ALL':
            continue
        for metric in PARTNER:
            subset = [r for r in group if r['metric'] == metric]
            if subset or not detail:
                add(key, 'TOTAL', role, '合计 / Total', metric, _sum(r['running'] for r in subset),
                    'SUM '+role+' · '+origins.get(metric, 'capital.'+metric))
    for metric in FUND:
        value = perf.get(('fund', 'fund')) if metric == 'nav' else s['balance'].get(metric)
        add('@fund', 'FUND', 'NAV', s['fundName'], metric, value,
            'performance.nav [fund]' if metric == 'nav' else 'balance.'+metric)
    require(len(rows) < MAX_ROWS, 'Too many equity rows / 权益行数超出模板上限')
    return rows


def _guide(s):
    return [('FundHarbor · '+VERSION, '历史权益与净值平行核对 / Historical equity and NAV comparison'),
            ('基金 / Fund', s['fund']), ('名称 / Name', s['fundName']),
            ('月份 / Month', s['month']), ('月末 / As of', s['end']), ('报告签名 / Report SHA-256', s['signature']),
            ('1 · 填写 / Input', '只填 Equity 的 G、H 列，含各级合计。F 为运行数。 / Fill G and H, including totals. F is the system figure.'),
            ('2 · 金额 / Amount', '人民币元，最多两位小数，粘贴值。零填 0，缺失留空。 / CNY, two decimals, values only. Enter 0 for zero, leave missing blank.'),
            ('3 · 出处 / Source', '逐行填外部核准底稿编号和位置。 / Supply independent evidence per row, e.g. WP-02!D12.'),
            ('4 · 差额 / Delta', '运行数减外部数。不适用行留空。 / FH less approved. Leave N/A rows blank.'),
            ('5 · 分户 / Capital', '净权益不含 GP 模拟所得。业绩净值含未付分配。 / Net equity excludes GP allocation. Performance NAV includes unpaid distributions.'),
            ('6 · 范围 / Scope', '只核对，不入账、不核准。单位净值未提供。 / Comparison only. No posting or approval. No per-unit NAV supplied.')]


def _template_values(s, r):
    basis = ('不适用 / N/A' if not r['applicable'] else
             '无依据 / No basis' if r['running'] is None else '可比 / Available')
    label = r['zh']+' / '+r['en']
    if r['running'] is None:
        label = basis+' · '+label
    return (r['kind'], r['code'], r['name'], r['metric'], label,
            _yuan(r['running']), None, None, r['key'], s['fund'], s['month'], s['end'],
            r['origin'], s['signature'], s['fundName'], basis)


def _yuan(n):
    if n is None:
        return None
    value = Decimal(n).scaleb(-2)
    # Two individually representable balances may have a 16-digit difference.
    return value if abs(n) <= MAX_FEN else format(value, 'f')


def _sheet(wb, title, records, widths, money=(), *, inputs=False, table=True):
    sheet = wb.create_sheet(title)
    sheet.sheet_view.showGridLines = False
    sheet.freeze_panes = 'C2' if table else 'A2'
    for i, w in enumerate(widths, 1):
        sheet.column_dimensions[get_column_letter(i)].width = w
    styles = {}
    for i, values in enumerate(records, 1):
        append(sheet, values)  # ledger.append forces literal strings, including formula-like names.
        sheet.row_dimensions[i].height = 32 if i == 1 else (44 if not table else 38)
        for j in range(1, len(values)+1):
            cell = sheet.cell(i, j)
            editable = inputs and j in (7, 8)
            if i == 1:
                color = 'A84220' if editable else '26332F'
            elif editable and values[-1] != '不适用 / N/A':
                color = 'FFF0DE'
            else:
                color = 'F1F4F1' if i % 2 == 0 else 'FFFFFF'
            fmt = MONEY if i > 1 and j in money else '@' if inputs and i > 1 and j == 8 else 'General'
            key = (color, fmt)
            if key not in styles:
                styles[key] = (PatternFill('solid', fgColor=color),
                               Font(name='Calibri', size=11, bold=i == 1, color='FFFFFF' if i == 1 else '21332F'),
                               Alignment(vertical='center', wrap_text=fmt != MONEY))
            cell.fill, cell.font, cell.alignment = styles[key]
            cell.number_format = fmt
    if table:
        sheet.auto_filter.ref = sheet.dimensions
    return sheet


def _save(wb):
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _template(s, rows):
    wb = Workbook()
    wb.remove(wb.active)
    data = [HEAD] + [_template_values(s, r) for r in rows]
    _sheet(wb, 'Equity', data, [12, 14, 23, 19, 40, 22, 24, 30, 29, 29, 15, 16, 38, 73, 30, 22],
           (6, 7), inputs=True)
    _sheet(wb, 'Guide', _guide(s), [28, 100], table=False)
    return _save(wb)


def handle(db, user, role, f, path, p):
    require(path in ('equity_template', 'equity_preview', 'equity_book'),
            'Unknown comparison / 未知的权益核对操作', 404)
    _authorize(db, user, role, f, path, p)
    month = p.get('month')
    _, end = financials.boundaries(month, 'month')
    s = financials.financials(db, f, dict(month=month, span='month'))
    require((s['fund'], s['month'], s['end']) == (f, month, end)
            and re.fullmatch('[0-9a-f]{64}', s['signature']), STALE, 409)
    rows = _lines(s)
    if path == 'equity_template':
        data = _template(s, rows)
        require(len(data) <= MAX_FILE, 'Template too large / 模板过大')
        audit(db, user['id'], '导出权益核对模板', month, f, digest(data))
        return data, 'FundHarbor-Equity-Template-'+month+'.xlsx'
    result = _compare(s, rows, p)
    if path == 'equity_preview':
        return result
    require(p.get('signature') == result['signature'],
            'Preview changed. Compare again / 预览、文件或取数已变，请重新核对', 409)
    data = _report(s, result)
    audit(db, user['id'], '导出权益核对清单', month, f, digest(data))
    return data, 'FundHarbor-Equity-Comparison-'+month+'.xlsx'


# Only the two plain sheets generated here and ordinary Excel save metadata are supported.
_PARTS = {
    '[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml',
    'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/sharedStrings.xml',
    'xl/theme/theme1.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml',
}
_REQUIRED = _PARTS - {'xl/sharedStrings.xml', 'docProps/app.xml', 'docProps/core.xml', 'xl/theme/theme1.xml'}
_FORBIDDEN = {'f', 'formula', 'formula1', 'formula2', 'externalReference', 'hyperlink', 'oleObject',
              'mergeCell', 'drawing', 'legacyDrawing', 'dataValidation', 'control', 'AlternateContent'}
FORMULA = 'Values only. Remove formulas, links and merged cells / 仅限数值和文本，请移除公式、链接及合并单元格'


def _unpack(p):
    name, encoded = p.get('filename'), p.get('file')
    require(type(name) is str and re.fullmatch(r'[^\\/:*?"<>|\x00-\x1f]{1,250}\.xlsx', name, re.I),
            'Choose a local XLSX file / 请选择本地 XLSX 文件')
    require(type(encoded) is str and 0 < len(encoded) <= 4*((MAX_FILE+2)//3),
            'Empty file or over 10 MB / 文件为空或超过 10 MB')
    try:
        blob = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise Error(422, BAD_BOOK) from None
    require(blob.startswith(b'PK\x03\x04') and len(blob) <= MAX_FILE, BAD_BOOK)
    return blob


def _inspect(blob, *, sheets=2, money_cols='FG', filter_pattern=r"'?Equity'?!\$A\$1:\$P\$[0-9]+", error=BAD_BOOK):
    extra = {f'xl/worksheets/sheet{i}.xml' for i in range(3,sheets+1)}
    allowed = _PARTS | extra
    required = _REQUIRED | extra
    related = {s[3:] for s in allowed if s.startswith('xl/worksheets/')} | {'styles.xml','sharedStrings.xml','theme/theme1.xml'}
    # Read bounded XML before openpyxl. In particular check for formulas even with cached
    # values, duplicate physical cells, out-of-range coordinates and misleading dimensions.
    numeric = {}
    with zipfile.ZipFile(BytesIO(blob)) as archive:
        entries = archive.infolist()
        names = set(archive.namelist())
        require(len(names) == len(entries) and required <= names <= allowed
                and sum(e.file_size for e in entries) <= 32_000_000, error)
        for entry in entries:
            require(not (entry.flag_bits & 1) and entry.orig_filename == entry.filename and
                    entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), error)
            xml = archive.read(entry)
            parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False,
                                     remove_comments=True, remove_pis=True)
            root = etree.fromstring(xml, parser)
            require(not root.getroottree().docinfo.doctype, error)
            worksheet = entry.filename.startswith('xl/worksheets/')
            row = last_col = 0
            for node in root.iter():
                tag = etree.QName(node).localname
                # Excel can save a local folder hint. Ignore it entirely and never echo the path.
                if tag == 'AlternateContent' and entry.filename == 'xl/workbook.xml':
                    require([etree.QName(x).localname for x in node.iterdescendants()] ==
                            ['Choice', 'absPath'], error)
                    continue
                require(tag not in _FORBIDDEN, FORMULA)
                if tag == 'Relationship':
                    target = node.get('Target', '')
                    require(node.get('TargetMode', 'Internal') == 'Internal'
                            and target.lstrip('/') in allowed | related,
                            error)
                elif tag in ('Default', 'Override'):
                    content = node.get('ContentType', '').lower()
                    require(not any(word in content for word in ('macro', 'vba', 'activex', 'external')), error)
                elif tag == 'definedName':
                    require(node.get('name') == '_xlnm._FilterDatabase' and
                            re.fullmatch(filter_pattern, node.text or ''), FORMULA)
                if not worksheet:
                    continue
                if tag == 'row':
                    index = int(node.get('r'))
                    require(row < index <= MAX_ROWS and node.get('hidden', '0') in ('0', 'false'), error)
                    row, last_col = index, 0
                elif tag == 'c':
                    ref = node.get('r', '')
                    require(ref and 'A' <= ref[0] <= 'P' and ref[1:] == str(row)
                            and ord(ref[0]) > last_col and node.get('t', 'n') in ('s', 'n', 'inlineStr'), error)
                    last_col = ord(ref[0])
                    if ref[0] in money_cols and node.get('t', 'n') == 'n':
                        vals = node.findall('{*}v')
                        require(len(vals) <= 1, error)
                        if vals:
                            numeric[(entry.filename, ref)] = vals[0].text
                elif tag == 'col':
                    require(node.get('hidden', '0') in ('0', 'false'), error)
    return numeric


def _fen(value, ref, raw=None):
    if value is None and raw is None:
        return None
    error = f'Invalid CNY amount at {ref} / {ref} 请输入最多两位小数的人民币金额'
    require(type(value) in (int, float, str), error)
    text = raw if raw is not None else str(value).strip()
    if not text:
        return None
    if raw is not None and re.fullmatch(r'-?[0-9]{1,13}\.[0-9]{3,18}', text):
        # openpyxl writes numeric cells via %.16g (88.01 -> 88.01000000000001).
        # Accept only a reproducible serialization of an exact cent amount.
        exact = Decimal(text).quantize(Decimal('0.01'))
        require(Decimal(text) == exact or format(float(exact), '.16g') == text, error)
        text = str(exact)
    require(re.fullmatch(r'-?[0-9]{1,13}(?:\.[0-9]{1,2})?', text), error)
    n = int(Decimal(text)*100)
    require(abs(n) <= MAX_FEN, error)
    return n


def _read(blob, s, expected):
    try:
        numbers = _inspect(blob)
        wb = load_workbook(BytesIO(blob), read_only=True, data_only=False, keep_links=False)
        try:
            require(wb.sheetnames == ['Equity', 'Guide'] and
                    all(w.sheet_state == 'visible' for w in wb), BAD_BOOK)
            data, guide = wb['Equity'], wb['Guide']
            for ws in wb:
                ws.reset_dimensions()
            require(list(guide.values) == _guide(s), STALE, 409)
            rows = iter(data.rows)
            require(tuple(c.value for c in next(rows, ())) == HEAD, BAD_BOOK)
            found = {}
            for i, cells in enumerate(rows, 2):
                row = tuple(c.value for c in cells)
                if not any(v is not None for v in row):
                    continue
                require(len(row) == len(HEAD), BAD_BOOK)
                identity = (row[8], row[3])
                require(identity not in found, f'Duplicate key at row {i} / 第 {i} 行合同键与指标重复')
                require(identity in expected, f'Unknown key at row {i} / 第 {i} 行合同键或指标不存在')
                ref = _template_values(s, expected[identity])
                require(row[9:12] == ref[9:12] and row[13:15] == ref[13:15], STALE, 409)
                def amount(col):
                    address = col+str(i)
                    cell = cells[ord(col)-65]
                    require('%' not in (cell.number_format or ''),
                            f'Percentage at {address} / {address} 请使用人民币金额格式')
                    return _fen(cell.value, address, numbers.get((data._worksheet_path, address)))
                require(row[:5] == ref[:5] and row[8:] == ref[8:]
                        and amount('F') == expected[identity]['running'],
                        f'Fixed fields changed in row {i} / 第 {i} 行固定字段或运行金额已改动', 409)
                source = row[7] if row[7] is not None else ''
                require(isinstance(source, str) and len(source) <= 240 and not re.search(r'[\x00-\x1f\x7f]', source)
                        and not source.lstrip().startswith(('=', '+', '-', '@')),
                        f'Invalid reference at H{i} / H{i} 请填写纯文本的外部出处')
                found[identity] = (i, amount('G'), source.strip())
            require(found, BAD_BOOK)
            return found
        finally:
            wb.close()
    except Error:
        raise
    except Exception as exc:
        raise Error(422, BAD_BOOK) from exc


def _independent(source, origin):
    value = source.casefold().strip()
    if value in ('', '—', 'n/a', 'na', 'none', 'unknown', 'tbd', '无', '无依据', '待补', '不适用',
                 '缺失', '运行数', origin.casefold()):
        return False
    return not re.fullmatch(r"(?:'?equity'?!)?\$?f\$?[0-9]+", value)


def _checks(rows):
    # List only failed ties. Unavailable inputs are already separate exceptions in rows.
    by_key = {(r['key'], r['metric']): r for r in rows}
    detail = [r for r in rows if r['kind'] in ('LP', 'GP') and r['applicable']]
    failures = []
    for side in ('running', 'external'):
        def amount(key, metric):
            r = by_key.get((key, metric))
            if not r or side == 'external' and not _independent(r['source'], r['origin']):
                return None
            return r[side]

        def tie(key, metric, left, right, formula):
            if left is not None and right is not None and left != right:
                failures.append(dict(side=side, key=key, metric=metric, formula=formula,
                                     left=left, right=right, delta=left-right))

        for r in rows:
            key, k = r['key'], r['metric']
            if r['kind'] == 'TOTAL':
                values = [amount(x['key'], k) for x in detail if x['metric'] == k and
                          (r['code'] == 'ALL' or r['code'] == x['kind'])]
                tie(key, k, _sum(values), amount(key, k), 'SUM '+r['code']+' / '+key)
            if k == 'gpAccrued' and r['kind'] == 'GP':
                tie(key, k, amount(key, k), amount(key, 'carryIn'), 'gpAccrued / carryIn')
            if k == 'nav':
                owner = '@total' if key == '@fund' else key
                tie(key, k, _sum([amount(key, 'net'), amount(owner, 'unpaid')]),
                    amount(key, 'nav'), 'net + unpaid / nav')
            if k == 'distributed':
                tie(key, k, _sum([amount(key, 'paidOut'), amount(key, 'unpaid')]),
                    amount(key, k), 'paidOut + unpaid / distributed')
        for first, second, target in [('gross', 'estimatedCarry', 'net'), ('gross', 'carryBalance', 'bookNet'),
                                      ('estimatedCarry', 'carryBalance', 'adjustment')]:
            left, right = amount('@fund', first), amount('@fund', second)
            if left is not None and right is not None:
                tie('@fund', target, left-right, amount('@fund', target), first+' - '+second+' / '+target)
        for metric, fund_metric in [('net', 'net'), ('gross', 'gross'), ('nav', 'nav'),
                                    ('carryAccrued', 'carryBalance'), ('gpAccrued', 'carryBalance'),
                                    ('carry', 'estimatedCarry'), ('carryIn', 'estimatedCarry')]:
            tie('@fund', fund_metric, amount('@total', metric), amount('@fund', fund_metric),
                '@total.'+metric+' / @fund.'+fund_metric)
    return failures


def _compare(s, rows, p):
    blob = _unpack(p)
    found = _read(blob, s, {(r['key'], r['metric']): r for r in rows})
    counts = Counter(dict.fromkeys(STATUS, 0))
    for r in rows:
        index, value, source = found.get((r['key'], r['metric']), (None, None, ''))
        delta = None
        if not r['applicable']:
            status, reason = ('not_applicable', '') if value is None else ('difference', 'unexpected')
        elif r['running'] is None:
            status, reason = 'no_basis', 'no_running'
        elif index is None or value is None:
            status, reason = 'missing', 'no_row' if index is None else 'no_amount'
        elif not _independent(source, r['origin']):
            status, reason = 'no_basis', 'no_source'
        else:
            delta = r['running'] - value
            status, reason = ('difference' if delta else 'match'), ''
        counts[status] += 1
        r.update(row=index, external=value, source=source, delta=delta, status=status, reason=reason)
    checks = _checks(rows)
    blockers = list(s.get('blockers') or [])
    if not s.get('capital'):
        blockers.append('No partner records / 本期无合伙人明细')
    if (not any(r['kind'] == 'GP' for r in rows) and
            (s['balance'].get('estimatedCarry') or s['balance'].get('carryBalance') or
             any(r['metric'] == 'declaredCarry' and r['running'] for r in rows))):
        blockers.append('Missing GP beneficiary / 有 Carry 但缺受益 GP 明细')
    if not s.get('lock') and not any('Period open' in x for x in blockers):
        blockers.append('Period open / 该期间尚未锁账')
    matched = bool(counts['match'] and not blockers and not checks and
                   not (counts['missing'] or counts['difference'] or counts['no_basis']))
    result = dict(fund=s['fund'], fundName=s['fundName'], month=s['month'], end=s['end'],
                  filename=p['filename'], sha256=digest(blob), reportSignature=s['signature'],
                  counts=dict(counts), allMatch=matched, blockers=blockers, checks=checks, rows=rows)
    result['signature'] = digest(encode([VERSION, result]).encode())
    return result


REASON = {
    '': '', 'unexpected': '不适用却填有金额 / Unexpected amount',
    'no_running': '运行缺取数依据 / No FH basis',
    'no_amount': '未填外部金额 / No external value', 'no_row': '缺整行 / Missing row',
    'no_source': '缺外部出处 / Missing reference',
}


def _report(s, result):
    wb = Workbook()
    wb.remove(wb.active)
    summary = [('FundHarbor · '+VERSION, '权益核对清单 / Equity comparison · CNY'),
               ('核对结果 / Result', '数据相符 / Figures match' if result['allMatch'] else '待核查 / Check exceptions'),
               ('范围 / Scope', '仅作核对，未批准或入账 / Comparison only. No approval or posting.'),
               ('基金 / Fund', s['fundName']), ('基金 ID / Fund ID', s['fund']),
               ('月份 / Month', s['month']), ('月末 / As of', s['end']),
               ('锁账截至 / Locked to', (s.get('lock') or {}).get('cutoff', '—')),
               ('外部文件 / File', result['filename']), ('上传文件 SHA-256 / Input', result['sha256']),
               ('报表签名 / Report SHA-256', s['signature']), ('预览签名 / Preview SHA-256', result['signature']),
               ('差额 / Delta', '运行数减外部数。勾稽为左项减右项。 / FH less approved. Checks use left less right.'),
               ('取数 / Basis', '净权益不含 GP 模拟所得。业绩净值包含未付分配。 / Net equity excludes GP Carry. Performance NAV includes unpaid distributions.'),
               ('明细 / Detail', 'Differences · 差异及缺项 / Sources · 全部来源 / Checks · 勾稽差异'),
               ('依据 / Evidence', 'GP attribution · 计提归属与模拟受益人 / Evidence · 取数凭证索引')]
    summary.extend((STATUS[k], v) for k, v in result['counts'].items())
    summary.append(('勾稽差异 / Failed checks', len(result['checks'])))
    summary.extend(('财报阻断 / Blocker', x) for x in result['blockers'])
    _sheet(wb, 'Summary', summary, [36, 100], table=False)
    header = ('状态 Status', '编号 Code', '类别 Role', '名称 Name', '口径 Basis', '运行 FH', '核准 Approved',
              '差额 Delta', '原因 Reason', '外部出处 Reference', '位置 Source cell', '内部取数 FH source',
              '合同键 Key', '指标 Metric', '基金 ID Fund', '月末 As of')
    all_rows, exceptions = [header], [header]
    for r in result['rows']:
        line = (STATUS[r['status']], r['code'], r['kind'], r['name'], r['zh']+' / '+r['en'],
                _yuan(r['running']), _yuan(r['external']), _yuan(r['delta']), REASON[r['reason']], r['source'],
                'Equity!G'+str(r['row']) if r['row'] else '—', r['origin'], r['key'], r['metric'], s['fund'], s['end'])
        all_rows.append(line)
        if r['status'] not in ('match', 'not_applicable'):
            exceptions.append(line)
    for title, data in [('Differences', exceptions), ('Sources', all_rows)]:
        _sheet(wb, title, data, [23, 15, 11, 23, 41, 23, 23, 23, 29, 34, 21, 42, 29, 19, 29, 16], (6, 7, 8))
    checks = [('侧别 Side', '键 Key', '指标 Metric', '勾稽 Left / Right', '左项 Left', '右项 Right', '差额 Delta')]
    checks.extend(('运行 / FH' if c['side'] == 'running' else '外部 / External', c['key'], c['metric'], c['formula'],
                   _yuan(c['left']), _yuan(c['right']), _yuan(c['delta'])) for c in result['checks'])
    _sheet(wb, 'Checks', checks, [21, 29, 20, 49, 23, 23, 23], (5, 6, 7))
    links = [('LP 编号 Code', 'LP 合同键 Key', '项目 Project', '条款 Contract', '账面归属 Booked GP',
              '已计提 Booked', '模拟归属 Target GP', '模拟扣除 Charge', '月末 As of')]
    for pos in (s.get('carryDetail') or {}).get('positions', s.get('wholeAttribution', [])):
        if pos.get('kind') == 'LP':
            links.append((pos.get('code'), pos.get('interest'), pos.get('number') or pos.get('project'),
                          pos.get('contract'), pos.get('bookedGP'), _yuan(pos.get('booked')),
                          pos.get('gp'), _yuan(pos.get('carry')), s['end']))
    if len(links) == 1:
        links.append(('无依据 / No basis', 'carryDetail.positions'))
    _sheet(wb, 'GP attribution', links, [21, 31, 23, 26, 24, 23, 24, 23, 16], (6, 8))
    evidence = [('序号 Seq', '来源编号 Source', '事项键 ID', '版本 Version', '取数摘要 Payload SHA-256')]
    evidence.extend((x.get('seq'), x.get('number'), x.get('id'), x.get('version'), x.get('sha'))
                    for x in s.get('evidence') or [])
    _sheet(wb, 'Evidence', evidence, [15, 30, 31, 16, 74])
    return _save(wb)
