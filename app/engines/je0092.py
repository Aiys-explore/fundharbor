# Local snapshot SHA-256: 3c0d68a4b1759b6113c60ce822662f0d07eb8c34a9f519701ca8fcb1534cd183

import re,datetime
from calendar import monthrange

def investment_date(value):
    if not isinstance(value, str):
        return False
    try:
        return datetime.date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False

def period_locked(day, cutoff):
    return not investment_date(day) or day <= cutoff

def close_balanced(voucher):
    lines = voucher.get('lines')
    if not isinstance(lines, list) or not lines:
        return False
    drcr = {'D': [0, 0], 'C': [0, 0]}
    ccy = set()
    for line in lines:
        if (not isinstance(line, dict) or line.get('dr_cr') not in drcr or not isinstance(line.get('currency'), str) or
                not re.fullmatch(r'[A-Z]{3}', line['currency']) or
                any(type(line.get(k)) is not int or not 0 <= line[k] <= 9007199254740991 for k in ('amount_cents', 'usd_cents'))):
            return False
        ccy.add(line['currency'])
        amounts = drcr[line['dr_cr']]
        amounts[0] += line['usd_cents']
        amounts[1] += line['amount_cents']
    return drcr['D'][0] == drcr['C'][0] and (len(ccy) > 1 or drcr['D'][1] == drcr['C'][1])

PERIOD_LABELS = {'week': '周', 'month': '月', 'quarter': '季度', 'half_year': '半年度'}

def period_bounds(kind, day):
    if not investment_date(day) or kind not in PERIOD_LABELS:
        raise ValueError('会计周期或日期无效')
    d = datetime.date.fromisoformat(day)
    if kind == 'week':
        first = d - datetime.timedelta(days=d.weekday())
        last = first + datetime.timedelta(days=6)
    else:
        span = {'month': 1, 'quarter': 3, 'half_year': 6}[kind]
        month = (d.month - 1) // span * span + 1
        end_month = month + span - 1
        first = datetime.date(d.year, month, 1)
        last = datetime.date(d.year, end_month, monthrange(d.year, end_month)[1])
    return first.isoformat(), last.isoformat()
