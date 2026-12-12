"""J08 · 仅合成、回环 HTTP、内置 0092。执行方法和红例见 JE-AUDIT08.md。"""
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'je-audit08'
sys.path.insert(0, str(ROOT / 'tests'))
import test_je_workflow07 as shared
from openpyxl import Workbook, load_workbook
import je_guard

TZ = timezone(timedelta(hours=8))
DEC, JAN = '2026-12', '2027-01'
DAY, END, NEXT = '2026-12-21', '2026-12-31', '2027-01-04'
NAMES = {'a': 'QA-08-A', 'b': 'QA-08-B'}
CHART = {'1101': '银行存款', '6101': '利息收入', '5101': '银行手续费', '3250': '期初权益',
         '1211000': '证券投资成本', '5100055': '交易费用', '6100001': '投资收益', '6100003': '汇兑损益'}
PROGRAM = ['app/' + n for n in ('je_workspace.py', 'je_link.py', 'ledger.py', 'team.py',
           'flow.py', 'business.py', 'accounts.py', 'operations.py', 'carry.py', 'financials.py',
           'server.py', 'schema.sql', 'engines/je0092.py', 'engines/je_guard.py', 'engines/je92/engine.js',
           'engines/je92/desk.js', 'engines/je92/xlsx.js', 'engines/je92/version.js')]
PROGRAM += ['tests/' + n for n in ('test_http.py', 'test_je_workflow07.py', 'test_je_audit08.py', 'je_audit08.cjs')]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fingerprints():
    return {n: sha((ROOT / n).read_bytes()) for n in PROGRAM}


def save(name, data):
    with (RUN / name).open('x', encoding='utf-8') as out:
        json.dump(data, out, indent=2, ensure_ascii=False, allow_nan=False)


def setUpModule():
    global RUN, prior_tmp, initial
    if Path.cwd().resolve() != ROOT or not (QA.resolve().is_relative_to(ROOT)):
        raise RuntimeError('须在独立 fundharbor 根目录使用本地 .qa')
    QA.mkdir(parents=True, exist_ok=True)
    RUN = Path(tempfile.mkdtemp(dir=QA, prefix=datetime.now(TZ).strftime('%Y%m%d-%H%M%S-')))
    prior_tmp, tempfile.tempdir = tempfile.tempdir, str(RUN)
    initial = fingerprints()
    save('input.json', dict(start=datetime.now(TZ).isoformat(), files=initial, python=sys.version,
                            replay=sha(je_guard.replay_program().encode()), scope='合成数据 / 回环 HTTP / 内置 0092'))
    print('J08', RUN.relative_to(ROOT), flush=True)


def tearDownModule():
    tempfile.tempdir = prior_tmp
    after = fingerprints()
    outcomes = {p.stem: json.loads(p.read_text(encoding='utf8'))['status'] for p in sorted(RUN.glob('test_*.json'))}
    counts = {s: list(outcomes.values()).count(s) for s in ('PASS','FAIL','ERROR')}
    save('result.json', dict(end=datetime.now(TZ).isoformat(), counts=counts, outcomes=outcomes,
                             changed={n: after[n] for n in initial if after[n] != initial[n]}))


def sheet_values(raw):
    wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    try:
        return {s.title: list(s.values) for s in wb}
    finally:
        wb.close()


def cents(value):
    return int((Decimal(str(value)) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def source(stores, name, sheet, rows):
    wb = Workbook()
    wb.active.title = sheet
    for row in rows:
        wb.active.append(row)
    data = io.BytesIO()
    wb.save(data)
    wb.close()
    blob = data.getvalue()
    digest = sha(blob)
    stores['sources'].append(dict(id=digest, sha256=digest, name=name, size=len(blob),
                                  content_b64=base64.b64encode(blob).decode('ascii')))
    return digest


def manual(n=101, day=DAY, book='a', lines=None):
    return dict(shared.voucher(n, day, lines), book_id=book, entity=NAMES[book],
                description=f'合成分录 {book}{n}', manual_reason=f'J08-仅复核依据-{book}-{n}')


def tb(view):
    return {x['name']: [x[k] for k in ('opening', 'debit', 'credit', 'closing')] for x in view['accounts']}


class Evidence(unittest.TestCase):
    def setUp(self):
        self.notes = []
        self.addCleanup(self.persist)

    def persist(self):
        result = self._outcome.result
        def mine(t):
            return t is self or getattr(t, 'test_case', None) is self
        status = ('ERROR' if any(mine(t) for t, _ in result.errors) else
                  'FAIL' if any(mine(t) for t, _ in result.failures) else 'PASS')
        save(self._testMethodName + '.json', dict(status=status, steps=self.notes))

    def check(self, label, expected, actual):
        self.notes.append(dict(step=label, expected=expected, actual=actual, passed=expected == actual))
        self.assertEqual(expected, actual, label)

    def keep(self, name, raw):
        with (RUN / name).open('xb') as stream:
            stream.write(raw)
        self.notes.append(dict(file=name, bytes=len(raw), sha256=sha(raw)))


class Desk08(Evidence):
    @classmethod
    def setUpClass(cls):
        raw = subprocess.run([str(ROOT / 'runtime/je-node.exe'), str(ROOT / 'tests/je_audit08.cjs')],
                             cwd=ROOT, check=True, capture_output=True, timeout=45,
                             env=dict(os.environ, TEMP=str(RUN), TMP=str(RUN)))
        cls.figures = json.loads(raw.stdout)
        cls.workbook = base64.b64decode(cls.figures.pop('workbook'), validate=True)
        save('desk.json', cls.figures)

    def test_01_cost_half_cent(self):
        cost = int((Decimal(10245) * 7 / 10).quantize(1, rounding=ROUND_HALF_UP))
        self.check('卖出成本、12 月余仓、收益、次年清仓成本（美分）',
                   [cost, 10245 - cost, 8400 - cost, 10245 - cost], self.figures['wac'])

    def test_02_fx_cost_and_fv(self):
        self.check('港币成本、美元成本、净收付、交易损益、汇兑、佣金、数量',
                   [[0, 0, -10100, 0, 0, 100, 10], [54600, 7000, 7950, 1225, -175, 100, 3],
                    [23400, 3000, 2970, 75, -75, 30, 0]], self.figures['fx'])
        self.check('跨年清仓数量、成本、累计费、毛利、净收付', [0, 0, 21, 2055, 2034], self.figures['liquidation'])
        self.check('超卖阻断后续、余仓不变、错币拦截', [['ready', 'review', 'review'], 10245, 10, True, 'review'],
                   self.figures['holds'])
        self.check('期初估值、部分售出、期末转回并重估',
                   [[2000, 0, -800], 3000, 1200, [-2000, 2000, 1200, -1200]], self.figures['fv'])

    def test_03_previous_cost_dependency(self):
        self.check('上月买入已存，本月卖出可生成', ['SELL08'], self.figures['withPrior']['ready'])
        before = self.figures['noPrior']
        self.notes.append(before)
        self.check('上月买入凭证缺失，卖出不应无提示列入可生成', True, bool(before['issues'] or not before['ready']))

    def test_04_full_trial_balance(self):
        x = self.figures
        self.check('十二月期初、借、贷、期末、独立期末对照（美分）',
                   {'1101':[12523,910,0,13433,13433], '3250':[-12523,0,0,-12523,-12523],
                    '6101':[0,0,910,-910,-910]}, x['december'])
        self.check('已核定稿期末转次年期初', {'1101':[13433,0,0,13433,None], '3250':[-12523,0,0,-12523,None],
                   '6101':[-910,0,0,-910,None]}, x['january'])
        self.check('禁止跨空档月直接引用定稿', None, x['skippedPeriod'])
        self.notes.append(dict(rejections=x['reject']))
        self.check('期初不平、重复、分录不平、两种日期不符', [True]*5,
                   [s in msg for s,msg in zip(('不平','重复','不平','截止日','对照'), x['reject'])])
        self.keep('tb-0092.xlsx', self.workbook)
        sheets = sheet_values(self.workbook)
        self.check('独立期末参考相差一分，逐科目列示差异', {'1101':-1, '3250':0, '6101':1},
                   {r[0]:cents(r[7]) for r in sheets['全科目 TB'][2:5]})
        self.check('只含 A 当期两行', 3, len(sheets['JE 明细']))


class HTTP08(Evidence):
    # 只借用团队与临时服务，显式指定本仓库，未继承旧用例。
    setup_org = shared.TestJEWorkflow07.setup_org
    team = shared.TestJEWorkflow07.team
    stop = staticmethod(shared.TestJEWorkflow07.stop)
    start = shared.TestJEWorkflow07.start

    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory(dir=RUN, prefix='synthetic-')
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.root = self.work / 'data'
        self.start(ROOT)
        self.team()
        self.actors = {self.prep:'经办', self.rev:'复核', self.admin:'管理员'}

    def who(self, name, role):
        actor = self.make(name, role)
        self.actors[actor] = name
        return actor

    def probe(self, path, actor=None, fund=None, **params):
        actor = actor or self.prep
        fund = fund or self.f
        event = dict(actor=self.actors[actor], path=path, fund='A' if fund == self.f else 'B')
        if path == 'je_workspace':
            event['action'] = params['action']
        try:
            body = actor.post(path, fund=fund, **params)
            status = 200
        except AssertionError as exc:
            # 仅记录测试客户端已经收到的业务拒绝，传输或夹具错误仍向上抛出。
            detail = exc.args[0]
            if not isinstance(detail, tuple) or len(detail) != 4 or detail[0] != path:
                raise
            _, _, status, message = detail
            event['message'] = message
            body = None
        event['http'] = status
        if isinstance(body, dict):
            event.update({k:body[k] for k in ('revision','_rev','seq','postedCount','debit','credit') if k in body})
        self.notes.append(event)
        return status, body

    def api(self, path, actor=None, expected=200, **params):
        status, result = self.probe(path, actor, **params)
        self.notes[-1]['expected'] = expected
        self.assertEqual(expected, status, self.notes[-1])
        return result

    def read(self, **params):
        return self.api('je_workspace', action='read', **params)

    def write(self, snap, purpose='', **params):
        return self.api('je_workspace', action='write', candidate=shared.candidate(snap), operation=purpose, **params)

    def try_write(self, snap, purpose='', **params):
        return self.probe('je_workspace', action='write', candidate=shared.candidate(snap), operation=purpose, **params)[0]

    def books(self, names='a', **options):
        data = self.read()
        self.assertEqual(data['_rev'], 0)
        s = data['stores']
        for bid in names:
            s['books'].append(dict(id=bid, name=NAMES[bid], created_at='2026-11-01T00:00:00Z', **options))
            for code, name in CHART.items():
                s['coa'].append(dict(id=len(s['coa'])+1, book_id=bid, code=code, entity=NAMES[bid], name=name))
        self.write(data)
        return self.read()

    def add(self, *vouchers):
        data = self.read()
        for v in vouchers:
            data['stores']['vouchers'].append(v)
            self.write(data, 'manual_voucher')
            data = self.read()
        return data

    def request(self, book='a', rate='7.125', mapping=None, keys=None):
        view = self.api('je_overview')
        vs = [v for v in view['vouchers'] if v['book'] == book and v['status'] == 'available'
              and (keys is None or v['key'] in keys)]
        self.assertTrue(vs)
        return dict(revision=view['revision'], keys=[v['key'] for v in vs],
                    rates=[dict(day=d, rate=rate, source='J08-汇率依据-'+d) for d in sorted({v['day'] for v in vs})],
                    mapping=CHART.copy() if mapping is None else mapping)

    def submit(self, q):
        trial = self.api('je_preview', **q)
        return self.api('je_submit', signature=trial['signature'], **q)['items']

    def post(self, items):
        approved = self.api('je_review', self.rev, records=shared.records(items), accept=True)['items']
        self.api('je_post', self.rev, records=shared.records(approved))

    def ledger(self, month=DEC, **params):
        return self.api('ledger', self.rev, month=month, **params)

    def close(self, month=DEC):
        view = self.ledger(month, precheck=True)
        self.check('锁期前未结事项', [], view['blocked'])
        self.notes.append(dict(precheckWarnings=view['warnings'], accepted=bool(view['warnings'])))
        self.api('close', self.rev, month=month, signature=view['signature'],
                 precheck=view['precheck'], acceptWarnings=bool(view['warnings']))
        return view

    def export(self, name, month=DEC):
        raw = self.api('je_book', self.rev, month=month)
        self.keep(name + '.xlsx', raw)
        return sheet_values(raw)

    def desk(self, data, mode):
        raw = subprocess.run([str(ROOT / 'runtime/je-node.exe'), str(ROOT / 'tests/je_audit08.cjs'), mode],
                             input=json.dumps(data).encode(), cwd=ROOT, capture_output=True, timeout=30,
                             env=dict(os.environ, TEMP=str(self.work), TMP=str(self.work)))
        self.assertEqual(0, raw.returncode, raw.stderr[:400])
        return json.loads(raw.stdout)

    def with_quality(self):
        data = self.books(period_kind='month')
        self.write(self.desk(data, '--quality'))
        return self.read()

    def investment(self, previous=False, liquidated=False):
        data = self.with_quality()
        s = data['stores']
        s['bank_accounts'].append(dict(id=21, book_id='a', entity=NAMES['a'], bank='QA08 Bank',
                                       currency='USD', cash_code='1101', cash_name=CHART['1101']))
        asset = dict(key='USD|A08', ccy='USD', name='合成上市持仓', ticker='A08', market='US', category='secondary')
        s['meta'].append(dict(id=30, book_id='a', key='inv.asset', value=asset))
        rows = [('BUY08', 'BUY', '2026-11-30' if previous else DAY,
                 '2026-12-01' if previous else '2026-12-22', 10, 10.245, 102.45, 0.11, 102.56),
                ('SELL08', 'SELL', END, NEXT, 7, 12, 84, 0.07, 83.93)]
        if liquidated:
            rows = [(key,kind,date,settle,10,10,100,0,100) for key,kind,date,settle,*_ in rows]
        header = ['Exec_ID','Movement_Type','Movement_Date','Settlement_Date','Quantity',
                  'Traded_Price','Gross_CCY','Fee_CCY','Net_CCY','Broker_Account','Ticker','Market','CCY','Bank']
        trades = [dict(zip(header, [*r,'008','A08','US','USD','QA08 Bank'])) for r in rows]
        digest = source(s, 'Trades08.xlsx', 'Trades', [header]+[list(t.values()) for t in trades])
        for i, (k, kind, dt, settle, qty, price, gross, fee, net) in enumerate(rows):
            event = dict(key=k, kind=kind, asset=asset['key'], ccy='USD', date=dt, settleDate=settle, qty=qty,
                         price=price, gross=gross, fee=fee, sourceLocal=net, bank='QA08 Bank', brokerAccount='008',
                         raw=trades[i], tradeId=k, order=i+1, source_row=2+i, sheet_name='Trades', source_id=digest)
            s['meta'].append(dict(id=31+i, book_id='a', key='inv.event', source_id=digest, value=event))
        if previous:
            next_trade = s['meta'].pop()
            self.write(data, scope=dict(book_id='a', kind='month', mode='append', start='2026-11-01',
                                        end='2026-11-30', categories=['investment','settings']))
            data = self.read()
            data['stores']['meta'].append(next_trade)
        self.write(data, scope=dict(book_id='a', kind='month', mode='append', start=DEC+'-01',
                                    end=END, categories=['investment','settings']))
        return self.read()

    def generate(self, data, month=DEC):
        scope = dict(book_id='a', kind='month', mode='generate', start=month+'-01',
                     end=END if month == DEC else '2026-11-30', categories=['investment'])
        calc = je_guard.replay_accounting(data, {}, dict(type='posting', scope=scope, books=['a']))
        posted = calc['invest']
        self.notes.append(dict(period=month, generated=[x['value']['key'] for x in posted],
                               reason=calc.get('reason'), wac=[x['value'].get('wac') for x in posted]))
        candidate = deepcopy(data)
        candidate['stores']['meta'].extend(posted)
        return candidate, scope, posted

    def test_05_investment_to_ledger(self):
        data = self.investment()
        candidate, scope, posted = self.generate(data)
        self.check('同月两笔可生成', ['BUY08','SELL08'], [r['value']['key'] for r in posted])
        digest = posted[0]['value']['source_id']
        self.keep('wac-trades.xlsx',base64.b64decode(self.api('je_workspace',self.rev,
                  action='source',id=digest)['content_b64']))
        self.write(candidate, scope=scope)
        items = self.submit(self.request(rate='7'))
        self.post(items)
        view = self.ledger()
        self.check('两笔原始行', [2,3], [e['je']['sourceRows'][0]['source_row'] for e in view['entries']])
        exported = self.export('posted-wac')
        costs = [r for r in exported['原币与本位币'][1:] if r[6]=='证券投资成本']
        self.check('按成交日入账，交收跨年', [DAY, END], [r[3] for r in costs])
        self.notes.append(dict(tb=tb(view), ledgerCost=costs))
        self.check('两次过账后期末成本、毛利、交易费（人民币分）及导出卖出成本（美分）',
                   [21511, -8596, 126, 7172],
                   [*[tb(view)[name][3] for name in ('证券投资成本','投资收益','交易费用')], cents(costs[1][10])])

    def test_06_prior_purchase_not_generated(self):
        data = self.investment(previous=True)
        candidate, scope, posted = self.generate(data)
        if not posted:
            self.assertRegex(str(self.notes[-1].get('reason')), '前序|买入|成本|缺失凭证|未制证')
            self.check('未生成卖出，无过账', 0, self.ledger()['postedCount'])
            return
        self.check('只选到本月卖出', ['SELL08'], [r['value']['key'] for r in posted])
        status = self.try_write(candidate, scope=scope)
        if status in (409,422):
            self.check('复算拒绝后无变化', True, self.read()==data)
            return
        self.assertEqual(status, 200)
        self.post(self.submit(self.request(rate='7')))
        self.export('sale-without-prior')
        view = self.ledger(precheck=True)
        self.notes.append(dict(tb=tb(view), blockers=view['blocked']))
        self.api('close', self.rev, 409, month=DEC, signature=view['signature'], precheck=view.get('precheck'))
        late, prior, docs = self.generate(self.read(), '2026-11')
        if docs:
            self.notes.append(dict(backfillHTTP=self.try_write(late, scope=prior)))
        self.check('无期初且只有一笔未制证买入时，不应过账负成本', True,
                   tb(view).get('证券投资成本',[0]*4)[3]>=0)

    def test_07_replay_with_and_without_period(self):
        data = self.investment()
        candidate, scope, docs = self.generate(data)
        self.check('正常权威复算两张', 2, len(docs))
        changed = deepcopy(candidate)
        purchase = next(x['value'] for x in changed['stores']['meta']
                        if x['key']=='inv.journal' and x['value']['kind']=='BUY')
        # 同一张买入的成本和现金同时增加 10 美元，原件、原行和佣金均不变。
        for leg in purchase['lines']:
            if leg['role'] in ('cash','cost'):
                leg['amount_cents'] += 1000
                leg['usd_cents'] += 1000
        self.write(changed, scope=scope, expected=422)
        self.check('有期间时整批未保存', True, self.read()==data)
        status = self.try_write(changed)
        if status == 200:
            self.post(self.submit(self.request(rate='7')))
            view = self.ledger()
            self.notes.append(dict(sourceBuyUSD=10245, postedBuyUSD=next(l['usd_cents'] for l in
                view['entries'][0]['lines'] if l['account']=='证券投资成本'), tb=tb(view)))
            self.export('unscoped-investment')
        self.check('无期间同样须拒绝与成交本金不符的投资凭证', True, status in (409,422))
        self.check('拒绝后原工作底稿不变', True, data==self.read())

    def test_08_mapping_collision_reversal(self):
        self.books()
        self.add(manual())
        q = self.request(mapping={'1101':'银行存款','6101':'银行存款'})
        status, preview = self.probe('je_preview', **q)
        if status in (409,422):
            self.check('映射冲突未产生过账', 0, self.ledger()['postedCount'])
            return
        self.assertEqual(200,status)
        items = self.api('je_submit', signature=preview['signature'], **q)['items']
        self.post(items)
        view = self.ledger()
        self.notes.append(dict(mapped=tb(view), balance=self.api('ops', asof=END)['navBridge']['bookNet']))
        reverse, _ = self.probe('reverse', original=items[0]['id'], number='REV08', day=END, memo='合成冲销')
        self.check('相同目标科目不应形成不可冲销的已过账分录', 200, reverse)

    def test_09_stale_and_two_books(self):
        self.books('ab')
        start = self.add(manual(), manual(102, book='b'))
        q1 = self.request()
        q2 = self.request('b', mapping={'1101':'现金','6101':'投资收益'})
        self.api('je_preview', expected=422, **dict(q1,keys=q1['keys']+q2['keys']))
        self.api('je_preview', expected=409, **dict(q1,mapping={'1101':'银行存款','6101':'应付投资人分配'}))
        self.api('je_preview', expected=422, **dict(q2,mapping={'1101':'现金'}))
        sig = self.api('je_preview', **q1)['signature']
        self.api('je_submit', expected=409, signature=sig, **dict(q1, mapping=q2['mapping']))
        self.add(manual(103, END, book='b'))
        self.write(start, expected=409)
        self.api('je_submit', expected=409, signature=sig, **q1)
        self.check('过版及错科目申请无在途单', [], self.api('state')['items'])
        first = self.submit(self.request())
        self.api('je_preview', expected=409, **self.request('b', rate='7.2'))
        second = self.submit(self.request('b', mapping=q2['mapping']))
        self.post(first)
        self.post(second)
        view = self.api('je_overview')
        self.check('两账套历史映射', {'a':{'1101':'银行存款','6101':'利息收入'},'b':q2['mapping']}, view['mappings'])
        self.check('总账按映射归集', {'银行存款':7125,'利息收入':-7125,'现金':14250,'投资收益':-14250},
                   {k:v[3] for k,v in tb(self.ledger()).items()})
        self.api('je_workspace', fund=self.other, expected=403, action='read')
        self.api('je_preview', fund=self.other, expected=403, **q1)

    def test_10_unbalanced_currency_and_batch(self):
        initial = self.books()
        line = shared.line
        for lines in ([line('D','1101',800,102),line('C','6101',800,101)],
                      [line('D','1101',800,102),line('C','6101',799,102)],
                      [line('D','1101',1,0),line('C','6101',1,0,'EUR')],
                      [line('D','1101',800,102),line('C','6101',100,102,'USD')]):
            attempt=deepcopy(initial)
            attempt['stores']['vouchers'].append(manual(lines=lines))
            self.write(attempt,'manual_voucher',expected=422)
        self.check('四次不平和错币拒绝后无版本变化', True, self.read()==initial)
        self.add(manual(lines=[line('D','1101',4,1),line('D','1101',4,1),
                               line('C','6101',2,2,'USD')]), manual(102,END))
        q=self.request(rate='7.25')
        self.api('je_preview', expected=422, **dict(q,rates=q['rates'][:1]))
        self.api('je_preview', expected=422, **dict(q,rates=q['rates']+q['rates'][:1]))
        items=self.submit(q)
        tie=next(x['payload'] for x in items if x['payload']['day']==DAY)
        self.check('同余按行序分配，折算单边 14.5 分', [8,7,15], [l['amount_cents'] for l in tie['lines']])
        bad=shared.records(items)
        bad[-1]['version']+=1
        self.api('je_review',self.rev,409,records=bad,accept=True)
        self.check('批量末项过期，前项回滚', ['pending']*2,[v['status'] for v in self.api('je_overview')['vouchers']])
        self.post(items)
        posted = self.ledger()
        self.check('两张按凭证取整', [7265,7265], [posted[k] for k in ('debit','credit')])

    def test_11_cross_year_locked_reversal(self):
        self.books()
        self.add(manual())
        items=self.submit(self.request())
        self.post(items)
        old=self.close()
        rev=dict(original=items[0]['id'],number='REV-0104',day=NEXT,memo='合成跨年全额冲销')
        self.api('reverse', expected=409, **dict(rev,day=END))
        changed=self.read()
        changed['stores']['vouchers'].append(manual(102, END))
        self.write(changed, 'manual_voucher', expected=409)
        item=self.api('reverse', **rev)
        self.api('reverse', expected=409, **dict(rev,number='REV-DUP'))
        self.api('decision', self.rev, **shared.records([item])[0], accept=True)
        self.check('仅批准冲销时余额不变', [7125,0,0,7125], tb(self.ledger(JAN))['银行存款'])
        self.api('post', self.rev, **shared.records([item],1)[0])
        self.api('reverse', expected=409, **dict(rev,number='REV-AGAIN'))
        self.api('reverse', expected=409, **dict(rev,original=item['id'],number='REV-REV'))
        self.check('跨年反向过账', {'银行存款':[7125,0,7125,0],'利息收入':[-7125,7125,0,0]},tb(self.ledger(JAN)))
        self.check('历史摘要未漂移',old['signature'],self.ledger()['signature'])
        out=self.export('reversal-jan',JAN)
        self.check('冲销保留原币、美元、汇率和人民币',
                   [['C','HKD',78,10,7.125,71.25],['D','HKD',78,10,7.125,71.25]],
                   [list(r[7:13]) for r in out['原币与本位币'][1:]])
        self.check('冲销来源', [items[0]['payload']['je']['evidence']]*2,
                   [r[15] for r in out['原币与本位币'][1:]])
        self.check('无发生月承接冲销后余额', {'银行存款':[0]*4,'利息收入':[0]*4},tb(self.ledger('2027-02')))


    def bank(self, rows=1):
        data = self.books()
        s = data['stores']
        header = ['Date','Amount','Currency','Bank','Account','Transaction Type','Description']
        raw = [[DAY,10,'USD','QA08 Bank','018','Bank Interest Income','J08原文-利息'] for _ in range(rows)]
        digest = source(s, 'Interest08.xlsx', 'Cash report', [header]+raw)
        fields = dict(amount_expr='ROUND(ABS(amount_usd),2)', amount_orig_expr='ROUND(ABS(amount_rounded),2)',
                      currency_expr='currency', desc_expr='description', project_expr='project')
        s['rules'].append(dict(id=44,book_id='a',code='BANK_INTEREST',name='合成利息',enabled=True,priority=1,
             direction='sign_flip',match_expr='account_name="Bank Interest Income"',tiny_policy='skip',
             action='voucher',pairing=dict(mode='none'),lines=[dict(fields,side='debit',account_expr='"1101"'),
             dict(fields,side='credit',account_expr='"6101"')]))
        bank = dict(book_id='a',entity=NAMES['a'],bank='QA08 Bank',acct='018',currency='USD')
        s['bank_accounts'].append(dict(bank,id=45,cash_code='1101',cash_name='银行存款'))
        for idx,row in enumerate(raw,2):
            s['flows'].append(dict(bank,id=50+idx,date=DAY,row=idx,source_row=idx,source_sheet='Cash report',
                source_id=digest,file_name='Interest08.xlsx',amount=10,amount_rounded=10,amount_usd=10,
                description=row[-1],account_name=row[-2],project=''))
        s['checkpoints']=[dict(bank,id=61,date=DEC+'-01',checkpoint_type='opening',balance=90),
                          dict(bank,id=62,date=END,checkpoint_type='ending',balance=90+10*rows)]
        self.write(data)
        return self.read(),digest

    def bank_post(self, data):
        generated=je_guard.replay_accounting(data,{},dict(type='posting',scope=None,books=['a']))
        self.notes.append(dict(replayed=[x['source_ids'] for x in generated['bank']]))
        result=deepcopy(data)
        result['stores'].update(vouchers=generated['bank'], flows=generated['flows'])
        self.write(result)
        items=self.submit(self.request(rate='7'))
        self.post(items)
        return items

    def bank_checks(self, data):
        checks={name:dict(status='na',count=0) for name in shared.CHECKS}
        for name in ('bank_flows','bank_balances','bank_vouchers','bank_reports','quality'):
            checks[name]=dict(status='pass', count=2 if name=='bank_balances' else 1)
        return dict(book_id='a', cutoff=END, expected_rev=data['_rev'], checks=checks)

    def test_12_source_seal_and_reversal(self):
        data,digest=self.bank()
        bad=deepcopy(data)
        bad['stores']['flows'].append(dict(data['stores']['flows'][0],id=59,source_row='002'))
        self.write(bad,expected=409)
        self.check('原件行补零仍然防重', True, self.read()==data)
        items=self.bank_post(data)
        posted=self.read()
        changed=deepcopy(posted)
        changed['stores']['flows'][0]['amount']=11
        self.write(changed, expected=409)
        self.check('过账后底稿原值不变',True,self.read()==posted)
        self.check('重读原件字节指纹',digest,sha(base64.b64decode(self.api('je_workspace',self.rev,
                   action='source',id=digest)['content_b64'])))
        value=self.bank_checks(posted)
        self.api('je_workspace',expected=403,action='lock',value=value)
        self.api('je_workspace',self.rev,409,action='lock',value=dict(value,expected_rev=posted['_rev']-1))
        self.api('je_workspace',self.rev,action='lock',value=value)
        locked=self.read()
        changed=deepcopy(locked)
        changed['stores']['checkpoints'][1]['balance']=100.01
        self.write(changed,expected=423)
        self.close()
        self.api('je_workspace',self.rev,409,action='unlock',value=dict(book_id='a',expected_rev=locked['_rev'],
                                                                      reason='合成已锁总账'))
        item=self.api('reverse',original=items[0]['id'],number='BANK-REV',day=NEXT,memo='合成原件冲销')
        self.api('decision',self.rev,accept=True,**shared.records([item])[0])
        self.api('post',self.rev,**shared.records([item],1)[0])
        self.check('原币来源冲销后净额', [7000,0,7000,0],tb(self.ledger(JAN))['银行存款'])
        rows=self.export('source-reversal',JAN)['原币与本位币']
        self.check('原件与行号随跨年冲销带入', [['2','52','Cash report',digest]]*2,
                   [[r[16],*r[20:23]] for r in rows[1:]])
        self.api('je_preview',expected=409,revision=locked['_rev'],keys=[items[0]['payload']['je']['key']],
                 rates=[shared.rate(DAY,'7')],mapping=CHART)

    def duplicate_case(self, amended, original, digest, expected_rows):
        status=self.try_write(amended)
        if status in (409,422):
            self.check('拒绝重叠行后不增版', True, original==self.read())
            return
        self.assertEqual(200,status)
        saved=self.read()
        self.bank_post(saved)
        view=self.ledger()
        name=self._testMethodName.split('_')[1]
        out=self.export('source-'+name)
        refs=[(a['source_sheet'],a['source_row']) for v in view['entries'] for a in v['je']['sourceRows']]
        self.notes.append(dict(refs=refs, postedDebit=view['debit'], postedCredit=view['credit'],
                               exported=[list(r[20:23]) for r in out['原币与本位币'][1:]]))
        raw=base64.b64decode(self.api('je_workspace',self.rev,action='source',id=digest)['content_b64'])
        self.keep('bank-'+name+'.xlsx',raw)
        self.check('单工作表原件实际行数',expected_rows,len(sheet_values(raw)['Cash report'])-1)
        seal=self.bank_checks(self.read())
        for key in ('bank_flows','bank_vouchers','quality'):
            seal['checks'][key]['count']=len(refs)
        code,_=self.probe('je_workspace',self.rev,action='lock',value=seal)
        self.notes.append(dict(sourceSeal=code))
        if code == 200:
            self.close()
            self.notes.append(dict(closedThrough=self.ledger()['cutoff']))
        self.check('已过账原件行不能重复或缺失', [('Cash report',n) for n in range(2,2+expected_rows)],refs)

    def test_13_missing_sheet_duplicated(self):
        data,digest=self.bank()
        attempt=deepcopy(data)
        copy=dict(attempt['stores']['flows'][0],id=59)
        copy.pop('source_sheet')
        attempt['stores']['flows'].append(copy)
        self.duplicate_case(attempt,data,digest,1)

    def test_14_existing_row_relocated(self):
        data,digest=self.bank(rows=2)
        attempt=deepcopy(data)
        attempt['stores']['flows'][1].update(source_row=2,row=2)
        self.duplicate_case(attempt,data,digest,2)

    def test_15_role_matrix(self):
        viewer,ir=self.who('只读','read'),self.who('IR','ir')
        data,digest=self.bank()
        items=self.bank_post(data)
        saved=self.read()
        ledger=self.ledger()
        q=dict(revision=saved['_rev'],keys=[items[0]['payload']['je']['key']],mapping=CHART,rates=[shared.rate(DAY)])
        for actor in (self.admin,ir,viewer):
            for action in ('read','versions','audit','source','lock','unlock','write'):
                self.api('je_workspace',actor,403,action=action,id=digest,value=self.bank_checks(saved),
                         candidate=shared.candidate(saved))
            self.api('je_book',actor,403,month=DEC)
            self.api('je_preview',actor,403,**q)
            self.api('je_submit',actor,403,signature='expired',**q)
            self.api('je_review',actor,403,records=shared.records(items),accept=True)
            self.api('je_post',actor,403,records=shared.records(items,1))
            self.api('reverse',actor,403,original=items[0]['id'],day=END,number='REV-ROLE',memo='权限测试')
            self.api('close',actor,403,month=DEC,signature=ledger['signature'])
        for actor in (self.admin,ir):
            self.api('je_overview',actor,403)
            self.api('ledger',actor,403,month=DEC)
        self.api('je_preview',self.rev,403,**q)
        self.write(saved,actor=self.rev,expected=403)
        self.api('je_workspace',self.rev,403,fund=self.other,action='source',id=digest)
        self.check('管理账户授权页不含原件',False,digest in str(self.api('team_admin',self.admin)))
        self.check('IR 业务清单无 JE',[],self.api('state',ir)['items'])
        for path,params in [('je_overview',{}),('state',{}),('ledger',dict(month=DEC))]:
            summary=self.api(path,viewer,**params)
            self.check(path+' 原件指纹与汇率依据不可读', [False]*3,
                       [value in str(summary) for value in (digest,items[0]['payload']['je']['evidence'],'J08-汇率依据')])
        self.check('拒绝后底稿、过账摘要均未变化', [True,True], [self.read()==saved,self.ledger()==ledger])

    def test_16_ir_audit_comment(self):
        ir=self.who('IR','ir')
        self.books()
        self.add(manual())
        items=self.submit(self.request())
        mark='J08-复核退回-原件定位-合成银行018第2行'
        self.api('je_review',self.rev,records=shared.records(items),accept=False,note=mark)
        self.check('经办可见退回原因',mark,self.api('state')['items'][0]['note'])
        state=self.api('state',ir)
        self.check('IR 无 JE 项目',[],state['items'])
        hits=[{k:e[k] for k in ('action','note')} for e in state['history'] if mark in e['note']]
        self.check('IR 不应从历史流取得 JE 复核内容',[],hits)

    def duty(self, actor, limit='', scope='ledger'):
        today=datetime.now(TZ).date().isoformat()
        value=self.api('duty_grant', self.admin, uid=actor.uid, role='review', scope=scope, limit=limit,
                       start=today, end=today, reason='J08 合成临时岗')
        self.api('switch_duty', actor, id=value['id'])
        return value['id']

    def test_17_temporary_review_and_revocation(self):
        self.books()
        self.add(manual(), manual(102))
        items=self.submit(self.request())
        both=shared.records(items)
        delegate=self.who('只读代岗','read')
        job=self.duty(delegate,'100')
        self.api('je_review',delegate,409,records=both[:1],accept=True,asDuty='')
        self.api('je_review',delegate,403,records=both,accept=True,asDuty=job)
        self.check('两笔合计 142.50 超过限额 100，未部分通过', ['pending']*2,
                   [x['status'] for x in self.api('je_overview')['vouchers']])
        own=self.duty(self.prep)
        self.api('je_review',self.prep,403,records=both,accept=True,asDuty=own)
        self.api('je_review',delegate,records=both[:1],accept=True,asDuty=job)
        self.api('je_review',self.rev,records=both[1:],accept=True)
        approved=shared.records(items,1)
        self.api('je_post',self.prep,403,records=approved,asDuty=own)
        self.api('je_post',delegate,403,records=approved,asDuty=job)
        self.check('超额过账原子拒绝', 0,self.ledger()['postedCount'])
        self.api('je_post',delegate,records=approved[:1],asDuty=job)
        self.api('duty_revoke',self.admin,id=job,reason='J08 收回临时岗')
        self.api('je_post',delegate,403,records=approved[1:],asDuty=job)
        self.check('撤权后恢复只读', 'read',self.api('state',delegate)['role'])
        self.api('je_post',delegate,403,records=approved[1:])
        self.api('je_post',self.rev,records=approved[1:])
        self.check('独立复核后过账合计',14250,self.ledger()['debit'])

    def test_18_dual_review_policy(self):
        self.books()
        self.add(manual())
        item=self.submit(self.request())
        record=shared.records(item)[0]
        second=self.who('第二复核','review')
        self.api('team_limit',self.admin,threshold='71.25',reason='等于门槛需双人')
        self.api('je_review',self.rev,409,records=[record],accept=True)
        self.api('decision',self.rev,409,accept=True,**record)
        def first_pass():
            q=self.api('team_queue',self.rev)['rows'][0]
            self.check('等额命中门槛', [True,7125],[q['required'],q['amount']])
            self.api('team_endorse',self.rev,key=q['key'],stamp=q['stamp'])
        first_pass()
        self.api('je_review',self.rev,403,records=[record],accept=True)
        returned=self.api('je_review',second,records=[record],accept=False,note='合成重提')['items']
        resubmitted=self.api('resubmit',**shared.records(returned)[0])
        again=shared.records([resubmitted])
        self.api('je_review',second,409,records=again,accept=True)
        first_pass()
        approved=self.api('je_review',second,records=again,accept=True)['items']
        self.api('je_post',self.rev,records=shared.records(approved))
        self.check('重提重新双签后只过账一次', 1,self.ledger()['postedCount'])

    def test_19_legacy_investment_amount(self):
        data=self.investment()
        candidate,scope,docs=self.generate(data)
        self.check('原有投资凭证数',2,len(docs))
        # 历史结构没有版本化摘要。分别提交带期间和不带期间的同一组已平衡错误金额。
        for doc in docs:
            j=doc['value']
            for field in ('summary','summary_version','summary_basis_hash'):
                j.pop(field,None)
            for leg in j['lines']:
                leg.pop('desc',None)
                if j['kind']=='BUY' and leg['role'] in ('cash','cost'):
                    leg['usd_cents']+=1000
                    leg['amount_cents']+=1000
        self.write(candidate,scope=scope,expected=422)
        status=self.try_write(candidate)
        if status==200:
            self.post(self.submit(self.request(rate='7')))
            view=self.ledger()
            trace=view['entries'][0]
            raw=base64.b64decode(self.api('je_workspace',self.rev,action='source',
                                         id=trace['je']['sourceRows'][0]['source_id'])['content_b64'])
            self.keep('legacy-trades.xlsx',raw)
            self.export('legacy-posted')
            self.notes.append(dict(sourceBuyUSD=cents(sheet_values(raw)['Trades'][1][6]),
               postedBuyUSD=next(l['usd_cents'] for l in trace['lines'] if l['account']=='证券投资成本'), tb=tb(view)))
        self.check('旧结构仍须按成交原值复算',True,status in (409,422))
        self.check('旧结构拒绝后无写入', True,self.read()==data)

    def archive(self):
        data=self.with_quality()
        plan=self.desk(data,'--archive')
        self.notes.append(dict(archivePlan=plan['result']))
        self.assertTrue(plan['result']['ok'],plan['result']['issues'])
        return data,plan['candidate'],plan['scope']

    @staticmethod
    def basis(data):
        return next(m['value'] for m in data['stores']['meta'] if m['key']=='historical_opening_tb')

    def test_20_final_history_validation(self):
        initial,valid,scope=self.archive()
        for changes in ({'1101':1},{'1101':1,'6101':-1}):
            bad=deepcopy(valid)
            for row in self.basis(bad)['rows']:
                row['reference']+=changes.get(row['code'],0)
            self.write(bad,scope=scope,expected=422)
        self.check('不平或净额平而科目不平，整批拒绝',True,initial==self.read())
        self.write(valid,scope=scope)
        saved=self.read()
        self.check('期初加本期借贷等于定稿期末（美分）',{'1101':[9000,10000],'6101':[0,-1000],'3250':[-9000,-9000]},
                   {r['code']:[r['cents'],r['reference']] for r in self.basis(saved)['rows'] if r['reference']})
        rows=self.api('je_overview')['vouchers']
        self.check('历史凭证仅供对照',[True],[r['historical'] for r in rows])
        self.api('je_preview', expected=409, revision=saved['_rev'], keys=[rows[0]['key']], rates=[shared.rate('2026-11-30')],
                 mapping=CHART)
        self.write(saved,scope=scope,expected=409)
        self.check('定稿不自动转成基金人民币凭证',0,self.ledger()['postedCount'])

    def test_21_archive_original_binding(self):
        initial,candidate,scope=self.archive()
        basis=self.basis(candidate)
        original=next(x for x in candidate['stores']['sources'] if x['id']==basis['archive_je_source_id'])
        raw=base64.b64decode(original['content_b64'])
        self.keep('archive-source-je.xlsx',raw)
        report=next(x for x in candidate['stores']['sources'] if x['id']==basis['source_id'])
        self.keep('archive-source-tb.xlsx',base64.b64decode(report['content_b64']))
        self.check('定稿两行原始金额（美分）',[1000,1000],[cents(r[9]) for r in sheet_values(raw)['JE'][1:]])
        # 原件字节固定；候选 JE 和 TB 同步加 5 美元，双方及各科目勾稽均保持相等。
        for leg in candidate['stores']['vouchers'][0]['lines']:
            leg.update(usd_cents=1500,amount_cents=1500)
        for row in basis['rows']:
            row['reference']+={'1101':500,'6101':-500}.get(row['code'],0)
        status=self.try_write(candidate,scope=scope)
        if status==200:
            saved=self.read()
            self.notes.append(dict(savedAmounts=[r['usd_cents'] for r in saved['stores']['vouchers'][0]['lines']],
                                   savedEnding={r['code']:r['reference'] for r in self.basis(saved)['rows']},
                                   basisStatus=self.basis(saved)['status']))
            self.check('源文件未变',sha(raw),sha(base64.b64decode(self.api('je_workspace',self.rev,
                       action='source',id=original['id'])['content_b64'])))
            self.seal_month(saved,DEC+'-01',END,401,observe=True)
        self.check('原件金额不符的定稿不得保存为已核实',True,status in (409,422))
        self.check('冲突后整批未写入',True,initial==self.read())

    def seal_month(self, data, start, end, i, observe=False, balance=100):
        bank=dict(book_id='a',entity=NAMES['a'],bank='QA08 Bank',acct='018',currency='USD')
        if not data['stores']['bank_accounts']:
            data['stores']['bank_accounts'].append(dict(bank,id=201,cash_code='1101',cash_name=CHART['1101']))
        self.notes.append(dict(checkpoints=[balance,balance],currency='USD',cashCode='1101'))
        data['stores']['checkpoints'].extend([dict(bank,id=i,date=start,checkpoint_type='opening',balance=balance),
            dict(bank,id=i+1,date=end,checkpoint_type='ending',balance=balance)])
        self.write(data)
        data=self.read()
        locks=data['_book_locks']
        result=je_guard.replay_accounting(data,dict(book_locks=locks),
               dict(type='close',book='a',cutoff=end,priorSeal=locks.get('a')))
        self.notes.append(dict(month=end,checks=result['checks'],blockers=result['blockers']))
        if observe and not result['ok']:
            return
        self.assertTrue(result['ok'],result['blockers'])
        req=dict(book_id='a',expected_rev=data['_rev'],cutoff=end,checks=result['checks'])
        status,body=self.probe('je_workspace',self.rev,action='lock',value=req)
        if observe and status in (409,422,423):
            return
        self.assertEqual(200,status)
        seal=body['seal']
        self.notes.append(dict(proof=seal['tb_evidence'],ending=seal['tb_ending']))
        if observe:
            return seal
        self.check('封存的期末全科目余额 '+end,{'1101':10000,'6101':-1000,'3250':-9000},
                   {r['code']:r['cents'] for r in seal['tb_ending'] if r['cents']})
        return seal

    def test_22_two_source_seals(self):
        _,valid,scope=self.archive()
        self.write(valid,scope=scope)
        first=self.seal_month(self.read(),DEC+'-01',END,301)
        self.check('12 月期初来自 11 月定稿', 'source_final',first['tb_evidence']['proof']['kind'])
        second=self.seal_month(self.read(),JAN+'-01',JAN+'-31',303)
        link=second['tb_evidence']['proof']
        self.check('1 月追溯 12 月锁定指纹及版号',['previous_seal',first['tb_evidence']['sha256'],first['revision']],
                   [link['kind'],link['sha256'],link['revision']])

    def test_23_read_summary_historical_fields(self):
        _,valid,scope=self.archive()
        self.write(valid,scope=scope)
        viewer=self.who('只读','read')
        digest=self.basis(valid)['archive_je_source_id']
        self.api('je_workspace',viewer,403,action='source',id=digest)
        self.api('je_book',viewer,403,month='2026-11')
        summary=self.api('je_overview',viewer)
        self.check('只读摘要不含原件指纹',False,digest in str(summary))
        original=summary['vouchers'][0]['lines']
        shown=[{k:v for k,v in row.items() if k in ('historical_source_row','historical_original_number')}
               for row in original]
        self.notes.append(dict(readDetail=shown))
        self.check('只读摘要不应带出原件行及原始凭证号',[],[part for part in shown if part])

    def test_24_pending_bank_usd_changed(self):
        data,_=self.bank()
        generated=je_guard.replay_accounting(data,{},dict(type='posting',scope=None,books=['a']))
        data['stores'].update(vouchers=generated['bank'],flows=generated['flows'])
        self.write(data)
        items=self.submit(self.request(rate='7'))
        snap=self.read()
        attempted=deepcopy(snap)
        f=attempted['stores']['flows'][0]
        self.check('正常美元银行流水', [10,10],[f['amount'],f['amount_usd']])
        f['amount_usd']=20
        status=self.try_write(attempted)
        if status in (409,422,423):
            self.check('在途依据禁改',True,self.read()==snap)
            return
        self.assertEqual(200,status)
        current=self.read()['stores']['flows'][0]
        self.notes.append(dict(raw=current['amount'],editedUSD=current['amount_usd']))
        if current['amount_usd']==10:
            return
        review,body=self.probe('je_review',self.rev,records=shared.records(items),accept=True)
        if review==200:
            status,_=self.probe('je_post',self.rev,records=shared.records(body['items']))
            self.notes.append(dict(postAfterEdit=status))
        ledger=self.ledger()
        self.notes.append(dict(postedUSD=[r['lines'][0]['usd_cents'] for r in ledger['entries']]))
        self.check('在途流水折算金额变化后不能继续按旧凭证过账',0,ledger['postedCount'])

    def test_25_sale_before_purchase_post(self):
        data=self.investment()
        candidate,scope,docs=self.generate(data)
        self.check('买卖均有已存底稿候选',2,len(docs))
        self.write(candidate,scope=scope)
        vs=self.api('je_overview')['vouchers']
        sale=next(v for v in vs if v['day']==END)
        purchase=next(v for v in vs if v['day']==DAY)
        q=self.request(rate='7',keys=[sale['key']])
        status,view=self.probe('je_preview',**q)
        if status in (409,422):
            self.check('单选卖出被拦截后可整组入账',2,len(self.submit(self.request(rate='7'))))
            return
        self.assertEqual(200,status)
        item=self.api('je_submit',signature=view['signature'],**q)['items']
        self.api('je_review',self.rev,records=shared.records(item),accept=True)
        status,_=self.probe('je_post',self.rev,records=shared.records(item,1))
        if status==409:
            self.check('未先过买入不得过卖出',0,self.ledger()['postedCount'])
            return
        self.assertEqual(200,status)
        prior=self.ledger()
        self.notes.append(dict(beforeBuy=tb(prior),blockers=prior['blocked']))
        # 与跨月缺凭证区分，已存买入可另批补过，记录补过后的余额。
        self.post(self.submit(self.request(rate='7',keys=[purchase['key']])))
        self.notes.append(dict(afterBuy=tb(self.ledger())))
        self.check('无期初且买入未过账，单选卖出不得产生负持仓成本',True,
                   tb(prior).get('证券投资成本',[0]*4)[3]>=0)


    def test_26_bank_and_tb_disagree(self):
        _,valid,scope=self.archive()
        self.write(valid,scope=scope)
        data=self.read()
        self.check('上月定稿银行 100 美元',10000,next(r['reference'] for r in self.basis(data)['rows'] if r['code']=='1101'))
        self.keep('bank-tb-original.xlsx',base64.b64decode(self.api('je_workspace',self.rev,action='source',
                  id=self.basis(data)['source_id'])['content_b64']))
        # 仅一户，唯一 USD 现金映射 1101，零流水。银行自身勾稽，但与上月全科目余额差 5 美元。
        seal=self.seal_month(data,DEC+'-01',END,501,observe=True,balance=105)
        if seal:
            self.notes.append(dict(tbCashUSD=next(r['cents'] for r in seal['tb_ending'] if r['code']=='1101'),
                                   bankCashUSD=10500))
        self.check('唯一现金科目不符，不应无差异封存',False,bool(seal))

    def test_27_liquidated_different_fx(self):
        data=self.investment(liquidated=True)
        candidate,scope,docs=self.generate(data)
        self.check('买入与清仓均有来源',2,len(docs))
        self.keep('liquidated-trades.xlsx',base64.b64decode(self.api('je_workspace',self.rev,action='source',
                  id=docs[0]['value']['source_id'])['content_b64']))
        self.write(candidate,scope=scope)
        q=self.request(rate='7')
        next(r for r in q['rates'] if r['day']==END)['rate']='7.2'
        items=self.submit(q)
        self.post(items)
        view=self.ledger()
        detail=self.export('liquidated-fx')['原币与本位币'][1:]
        costs=[r for r in detail if r[6]=='证券投资成本']
        self.check('两笔各 100 美元，清仓后美元成本归零',0,
                   sum(cents(r[10])*(1 if r[7]=='D' else -1) for r in costs))
        self.check('全数卖出', [10,10,10000],[docs[1]['value']['wac'][k] for k in ('before_qty','sold_qty','usd_cents')])
        bridge=self.api('ops',asof=END)['navBridge']
        self.notes.append(dict(tb=tb(view),costLegs=costs,nav={k:bridge[k] for k in ('cash','result','bookNet','complete')}))
        self.check('清仓后证券成本人民币余额应归零',0,tb(view)['证券投资成本'][3])

    def test_28_cross_fund_same_key(self):
        self.books()
        self.add(manual())
        q=self.request()
        sig=self.api('je_preview',**q)['signature']
        original=self.submit(q)
        prep_b=shared.TestJEWorkflow07.new_actor(self,'B经办','prepare',self.other)()
        rev_b=shared.TestJEWorkflow07.new_actor(self,'B复核','review',self.other)()
        self.actors.update({prep_b:'B经办',rev_b:'B复核'})
        self.api('je_workspace',prep_b,403,action='read')
        data=self.read(actor=prep_b,fund=self.other)
        a=self.read()
        for key in ('books','coa'):
            data['stores'][key]=a['stores'][key]
        self.write(data,actor=prep_b,fund=self.other)
        data=self.read(actor=prep_b,fund=self.other)
        data['stores']['vouchers'].append(manual())
        self.write(data,'manual_voucher',actor=prep_b,fund=self.other)
        b=self.api('je_overview',prep_b,fund=self.other)
        self.check('两个基金同主体同号同版',[q['keys'][0],q['revision']],[b['vouchers'][0]['key'],b['revision']])
        trial=self.api('je_preview',prep_b,fund=self.other,**q)
        self.check('签名含基金范围',False,sig==trial['signature'])
        self.api('je_submit',prep_b,409,fund=self.other,signature=sig,**q)
        self.api('je_review',rev_b,404,fund=self.other,records=shared.records(original),accept=True)
        self.check('B 基金未产生跨基金申请',[],self.api('state',prep_b,fund=self.other)['items'])
        self.post(original)
        self.check('A、B 过账隔离',[1,0],[self.ledger()['postedCount'],
                   self.api('ledger',rev_b,fund=self.other,month=DEC)['postedCount']])


if __name__ == '__main__':
    unittest.main()
