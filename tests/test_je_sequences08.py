r"""JE 0.8 · 合成持仓、多角色、过账与冲销。独立仓库根目录：
.\runtime\python.exe -B tests\test_je_sequences08.py -v
仅复用现有回环服务、团队和 0092 的初始化与制证入口。金额期望见 JE-RETEST08.md。
"""
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'je-retest08'
sys.path.insert(0, str(ROOT / 'tests'))
import test_je_workflow07 as harness
import je_guard
from openpyxl import Workbook, load_workbook

TZ = timezone(timedelta(hours=8))
DEC, JAN = '2026-12', '2027-01'
D1, D2, D3, END, NEXT = '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-31', '2027-01-04'
COST, CASH, FX, GAIN = '证券投资成本', '银行存款', '汇兑损益', '投资收益'
CHART = {'1101': CASH, '1211000': COST, '6100001': GAIN, '5100055': '交易费用',
         '6100003': FX, '6100004': FX, '3250': '期初权益', '6101': '利息收入'}
BANK, OWNER, PROJECT = 'Synthetic Securities', 'SEQ08', '项目-同一组合'
HEADER = ['Exec_ID', 'Movement_Type', 'Movement_Date', 'Settlement_Date', 'Quantity',
          'Traded_Price', 'Gross_CCY', 'Fee_CCY', 'Net_CCY', 'Broker_Account', 'Ticker',
          'Market', 'CCY', 'Bank', 'Project', 'FX']
# (成交号、方向、日期、股数、原币本金、证券)。每笔的原件行号和 order 从 2、1 开始。
PAIR = [('Z-BUY', 'BUY', D1, 10, 100, 'A'), ('A-SELL', 'SELL', END, 10, 100, 'A')]
SAME = [PAIR[0], ('A-SELL', 'SELL', D1, 10, 100, 'A')]
PARTS = [('Z-BUY', 'BUY', D1, 10, 100, 'A'), ('B-PART', 'SELL', D2, 4, 48, 'A'),
         ('A-EXIT', 'SELL', D3, 6, 66, 'A')]
RATES = {D1: '7', D2: '7.2', D3: '6.8', END: '7.2'}
FILES = ['app/'+n for n in ('je_inventory.py', 'je_workspace.py', 'je_link.py', 'ledger.py',
         'flow.py', 'business.py', 'team.py', 'accounts.py', 'je_verification.py',
         'engines/je_guard.py', 'engines/je92/desk.js', 'engines/je92/engine.js')]
FILES += ['tests/'+n for n in ('test_je_sequences08.py', 'test_http.py', 'test_je_workflow07.py', 'je_audit08.cjs')]


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def fingerprints():
    return {n: sha((ROOT / n).read_bytes()) for n in FILES}


def save(name, data):
    with (RUN / name).open('x', encoding='utf8') as f:
        json.dump(data, f, ensure_ascii=False, allow_nan=False, indent=2)


def setUpModule():
    global RUN, previous, initial
    if Path.cwd().resolve() != ROOT or QA.resolve() != QA or not QA.is_relative_to(ROOT / '.qa' / 'je-retest08'):
        raise RuntimeError('须从独立仓库运行，.qa 不可重定向')
    QA.mkdir(exist_ok=True, parents=True)
    RUN = Path(tempfile.mkdtemp(dir=QA, prefix=datetime.now(TZ).strftime('seq-%Y%m%d-%H%M%S-')))
    previous, tempfile.tempdir = tempfile.tempdir, str(RUN)
    initial = fingerprints()
    save('input.json', dict(time=datetime.now(TZ).isoformat(), files=initial))
    print(RUN.relative_to(ROOT), flush=True)


def tearDownModule():
    tempfile.tempdir = previous
    after = fingerprints()
    outcomes = {p.stem: json.loads(p.read_text('utf8'))['status'] for p in sorted(RUN.glob('test_*.json'))}
    save('result.json', dict(time=datetime.now(TZ).isoformat(), outcomes=outcomes,
         counts={k: list(outcomes.values()).count(k) for k in ('PASS', 'FAIL', 'ERROR')},
         changed={k: v for k, v in after.items() if v != initial[k]}))


def record(item):
    return dict(id=item['id'], version=item['version'])


def signed(lines, account, field='amount_cents'):
    return sum(l[field] * (1 if l['dr_cr'] == 'D' else -1) for l in lines if l['account'] == account)


def rows(view):
    return [e for e in view['entries'] if e.get('je')]


def balances(view):
    return {a['name']: a['closing'] for a in view['accounts']}


def xlsx(table):
    wb = Workbook()
    try:
        wb.active.title = 'Trades'
        for row in [HEADER, *table]:
            wb.active.append(row)
        out = io.BytesIO()
        wb.save(out)
        return out.getvalue()
    finally:
        wb.close()


def cents(n):
    x = Decimal(str(n)) * 100
    if x != x.to_integral_value():
        raise AssertionError(f'导出金额超出分位 {n}')
    return int(x)


class Sequences(unittest.TestCase):
    setup_org = harness.TestJEWorkflow07.setup_org
    team = harness.TestJEWorkflow07.team
    start = harness.TestJEWorkflow07.start
    stop = staticmethod(harness.TestJEWorkflow07.stop)

    def setUp(self):
        self.steps = []
        self.addCleanup(self.persist)
        tmp = tempfile.TemporaryDirectory(dir=RUN, prefix='synthetic-')
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.root = self.work / 'data'
        self.start(ROOT)
        self.team()
        self.actors = {self.prep:'经办', self.rev:'复核', self.admin:'管理员'}
        self.rates = RATES.copy()

    def persist(self):
        result = self._outcome.result
        def mine(cases):
            return any(t is self or getattr(t, 'test_case', None) is self for t, _ in cases)
        status = 'ERROR' if mine(result.errors) else 'FAIL' if mine(result.failures) else 'PASS'
        save(self._testMethodName + '.json', dict(status=status, steps=self.steps))

    def keep(self, kind, raw):
        name = self._testMethodName + '-' + kind + '.xlsx'
        with (RUN / name).open('xb') as f:
            f.write(raw)
        self.steps.append(dict(file=name, sha256=sha(raw)))

    def check(self, name, expected, actual):
        self.steps.append(dict(check=name, expected=expected, actual=actual, ok=expected == actual))
        self.assertEqual(expected, actual, name)

    def api(self, path, actor=None, expected=200, **p):
        actor = actor or self.prep
        step = dict(actor=self.actors[actor], path=path, expected=expected)
        step.update({k:p[k] for k in ('action', 'number', 'day', 'accept', 'month') if k in p})
        self.steps.append(step)
        try:
            body = actor.post(path, fund=self.f, **p)
            code = 200
        except AssertionError as err:
            info = err.args[0]
            if not isinstance(info, tuple) or len(info) != 4 or info[0] != path:
                raise
            _, _, code, step['message'] = info
            body = None
        step['http'] = code
        self.assertIn(code, expected if isinstance(expected, tuple) else (expected,), step)
        return body

    def read(self):
        return self.api('je_workspace', action='read')

    def write(self, data, **kwargs):
        return self.api('je_workspace', action='write', candidate=harness.candidate(data), **kwargs)

    def ledger(self, month=DEC, **kwargs):
        view = self.api('ledger', self.rev, month=month, **kwargs)
        self.steps[-1].update(count=view['postedCount'], balances=balances(view),
            entries=[[e['seq'], e['day'], e['je']['number'], bool(e['original']),
                      signed(e['lines'], COST, 'usd_cents'), signed(e['lines'], COST), signed(e['lines'], FX)]
                     for e in rows(view)])
        self.assertEqual(view['debit'], view['credit'])
        self.assertEqual(0, sum(balances(view).values()))
        return view

    def seed(self):
        item = self.api('manual', day=DEC+'-01', number='OPEN-08', memo='合成期初资金',
            lines=[dict(side='D', account=CASH, amount='2000'), dict(side='C', account='期初权益', amount='2000')])
        self.approve_post(item)

    def prepare(self, trades=PAIR, *, currency='USD', native_rates=None, legacy=False, reverse_storage=False):
        """只把内置复算结果作为送审输入，独立断言原件与总账金额。"""
        data = self.read()
        self.assertEqual(0, data['_rev'])
        s = data['stores']
        opts = {} if legacy else dict(period_kind='month')
        s['books'].append(dict(id='a', name=OWNER, created_at='2026-11-01T00:00:00Z', **opts))
        for i, (code, name) in enumerate(CHART.items(), 1):
            s['coa'].append(dict(id=i, book_id='a', entity=OWNER, code=code, name=name))
        self.write(data)
        init = subprocess.run([ROOT/'runtime/je-node.exe', ROOT/'tests/je_audit08.cjs', '--quality'],
            input=json.dumps(self.read()).encode(), cwd=ROOT, capture_output=True, check=True, timeout=30,
            env=dict(SystemRoot=os.environ['SystemRoot'], TEMP=str(self.work), TMP=str(self.work)))
        self.write(json.loads(init.stdout))
        data = self.read()
        s = data['stores']
        s['bank_accounts'].append(dict(id=21, book_id='a', entity=OWNER, bank=BANK,
                                  currency=currency, cash_code='1101', cash_name=CASH))
        market = 'HK' if currency == 'HKD' else 'US'
        for i, ticker in enumerate(sorted({r[-1] for r in trades}), 30):
            asset = dict(key=currency+'|'+ticker, ccy=currency, name=PROJECT, project=PROJECT,
                         ticker=ticker, market=market, category='secondary')
            s['meta'].append(dict(id=i, book_id='a', key='inv.asset', value=asset))
        table = []
        for key, kind, day, qty, gross, ticker in trades:
            table.append([key, kind, day, day, qty, float(Decimal(str(gross)) / qty), gross, 0, gross,
                          '008', ticker, market, currency, BANK, PROJECT, (native_rates or {}).get(day, 1)])
        raw = xlsx(table)
        self.keep('source', raw)
        self.source = sha(raw)
        s['sources'].append(dict(id=self.source, sha256=self.source, name='Synthetic08.xlsx', size=len(raw),
                                 content_b64=base64.b64encode(raw).decode('ascii')))
        for i, row in enumerate(table, 1):
            event = dict(key=row[0], tradeId=row[0], kind=row[1], date=row[2], settleDate=row[3],
                         qty=row[4], price=row[5], gross=row[6], fee=0, sourceLocal=row[8], rate=row[-1],
                         asset=currency+'|'+row[10], ccy=currency, project=PROJECT, bank=BANK, brokerAccount='008',
                         order=i, source_row=i+1, sheet_name='Trades', source_id=self.source, raw=dict(zip(HEADER,row)))
            s['meta'].append(dict(id=50+i, book_id='a', key='inv.event', source_id=self.source, value=event))
        scope = dict(book_id='a', kind='month', start=DEC+'-01', end=END, categories=['investment'])
        self.write(data, **({} if legacy else dict(scope=dict(scope, mode='append', categories=['investment','settings']))))
        data = self.read()
        scope['mode'] = 'generate'
        if legacy:
            scope.update(kind='quarter', start='2026-10-01')
        result = je_guard.replay_accounting(data, {}, dict(type='posting', scope=scope, books=['a']))
        docs = result['invest']
        self.steps.append(dict(period=scope, reason=result.get('reason')))
        self.check('0092 按交易生成', [t[0] for t in trades], [d['value']['key'] for d in docs])
        data['stores']['meta'].extend(docs[::-1] if reverse_storage else docs)
        if reverse_storage:
            saved = self.write(data, scope=scope, expected=(200,409,422))
            if not saved:
                self.assertFalse(self.api('je_overview')['vouchers'])
                data['stores']['meta'][-len(docs):] = docs
                self.write(data, scope=scope)
        else:
            self.write(data, scope=scope)
        self.refresh()
        self.assertEqual(set(self.vs), {r[0] for r in trades})
        self.steps.append(dict(trades=table, stored=list(self.vs)))
        original = self.api('je_workspace', self.rev, action='source', id=self.source)
        self.assertEqual(raw, base64.b64decode(original['content_b64'], validate=True))

    def refresh(self):
        view = self.api('je_overview')
        self.revision = view['revision']
        self.vs = {v['number']: v for v in view['vouchers']}

    def request(self, names):
        dates = sorted({self.vs[k]['day'] for k in names})
        return dict(revision=self.revision, keys=[self.vs[k]['key'] for k in names], mapping=CHART.copy(),
                    rates=[dict(day=d, rate=self.rates[d], source='SEQ08-汇率依据-'+d) for d in dates])

    def submit(self, *names):
        req = self.request(names)
        self.steps.append(dict(selected=list(names), rates=req['rates']))
        view = self.api('je_preview', **req)
        self.assertEqual(view['debit'], view['credit'])
        items = self.api('je_submit', signature=view['signature'], **req)['items']
        self.assertEqual(view['rows'], [i['payload'] for i in items])
        self.steps.append(dict(submitted=[i['payload']['je']['number'] for i in items]))
        return items

    def review(self, items):
        return self.api('je_review', self.rev, records=harness.records(items), accept=True)['items']

    def post(self, items, expected=200):
        self.steps.append(dict(postRequest=[i['payload']['je']['number'] for i in items]))
        return self.api('je_post', self.rev, expected, records=harness.records(items))

    def book(self, *names):
        approved = self.review(self.submit(*names))
        self.post(approved)
        return approved

    def reverse(self, item, number, day=END, expected=200, actor=None):
        self.steps.append(dict(reversing=item['payload']['je']['number']))
        return self.api('reverse', actor, expected, original=item['id'], number=number, day=day, memo='合成全额冲回')

    def approve_post(self, item):
        approved = self.api('decision', self.rev, accept=True, **record(item))
        return self.api('post', self.rev, **record(approved))

    def verify_cost(self, expected, month=DEC):
        v = self.ledger(month)
        self.check('人民币期末成本（分）', expected, balances(v)[COST])
        return v

    def export(self):
        raw = self.api('je_book', self.rev, month=DEC)
        self.keep('export', raw)
        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        try:
            table = list(wb['原币与本位币'].values)[1:]
            self.assertTrue(table)
            self.assertTrue(all(r[22] == self.source and r[21] == 'Trades' for r in table))
            return table
        finally:
            wb.close()

    def test_01_same_day_reverse_selection(self):
        self.prepare(SAME)
        self.api('je_preview', expected=409, **self.request(['A-SELL']))
        self.assertEqual(0, self.ledger()['postedCount'])
        approved = self.review(self.submit('A-SELL', 'Z-BUY'))
        self.check('同日按成交顺序，非编号字典序', ['Z-BUY','A-SELL'],
                   [i['payload']['je']['number'] for i in approved])
        self.post(approved[::-1])
        v = self.verify_cost(0)
        self.check('同日按原行过账', [(1,2,70000), (2,3,-70000)], [
            (e['seq'], e['je']['sourceRows'][0]['source_row'], signed(e['lines'], COST)) for e in rows(v)])
        self.post(approved, 409)
        self.assertEqual(v, self.ledger())

    def test_02_same_day_permuted_storage(self):
        # 不改成交顺序、ID、行号、金额，只交换提交候选中的两条 inv.journal。
        self.prepare(SAME, reverse_storage=True)
        self.book('A-SELL','Z-BUY')
        v = self.verify_cost(0)
        self.check('同日顺序与凭证数组排列无关', ['Z-BUY','A-SELL'], [e['je']['number'] for e in rows(v)])

    def test_03_reversed_post_and_partial_rollback(self):
        self.prepare(PARTS)
        approved = self.review(self.submit('A-EXIT', 'B-PART', 'Z-BUY'))
        buy, part, sell = approved
        self.api('post', self.rev, 409, **record(sell))
        self.post([sell], 409)
        self.assertEqual(0, self.ledger()['postedCount'])
        self.post([buy, sell], 409)
        self.assertEqual(0, self.ledger()['postedCount'])
        self.post([buy])
        self.verify_cost(70000)
        self.post([sell, part])
        self.check('过账序号连续且成本不倒置', [(1,'Z-BUY'), (2,'B-PART'), (3,'A-EXIT')],
                   [(e['seq'], e['je']['number']) for e in rows(self.verify_cost(0))])

    def test_04_backdated_reversal_across_year(self):
        self.seed()
        self.prepare()
        buy, sale = self.book('A-SELL','Z-BUY')
        self.approve_post(self.reverse(sale, 'R-SALE', NEXT))
        before = self.verify_cost(0)
        self.verify_cost(70000, JAN)
        self.try_early_reversal(buy)
        dec, jan = self.ledger(), self.ledger(JAN)
        self.check('次年冲卖出后不可倒签冲买入', [0,70000,True],
                   [balances(dec)[COST], balances(jan)[COST], before['signature']==dec['signature']])



    def test_05_two_hkd_sales_in_three_batches(self):
        trades = [(k, kind, d, qty, amount, 'HK1') for (k, kind, d, qty, _, _), amount in
                  zip(PARTS, [780, 374.4, 514.8])]
        self.prepare(trades, currency='HKD', native_rates={D1:7.8,D2:7.8,D3:7.8})
        pending = self.submit('Z-BUY')
        req = self.request(['B-PART'])
        self.api('je_preview', expected=409, **req)
        approved = self.review(pending)
        self.api('je_preview', expected=409, **req)
        self.post(approved)
        self.verify_cost(70000)
        self.api('je_preview', expected=409, **self.request(['A-EXIT']))
        self.book('B-PART')
        self.verify_cost(42000)
        self.book('A-EXIT')
        v = self.verify_cost(0)
        self.check('三批原币、美分、人民币分、汇兑和收益，借正贷负',
            [[78000,10000,70000,0,0], [-31200,-4000,-28000,-800,-5760], [-46800,-6000,-42000,1200,-4080]],
            [[signed(e['lines'], COST, f) for f in ('native_cents','usd_cents','amount_cents')] +
             [signed(e['lines'], FX), signed(e['lines'], GAIN)] for e in rows(v)])
        self.check('清仓余额', {CASH:9440, COST:0, FX:400, GAIN:-9840}, balances(v))
        detail = self.export()
        self.check('Excel 成本的原币、美元、人民币和原件行',
            [('D','HKD',78000,10000,70000,'2'), ('C','HKD',31200,4000,28000,'3'),
             ('C','HKD',46800,6000,42000,'4')],
            [(r[7],r[8],cents(r[9]),cents(r[10]),cents(r[12]),r[16]) for r in detail if r[6]==COST])
        self.check('Excel 汇兑单列人民币，原币与美元均为零',
                   [('C',0,0,800),('D',0,0,1200)],
                   [(r[7],cents(r[9]),cents(r[10]),cents(r[12])) for r in detail if r[6]==FX])

    def test_06_weighted_history_and_half_cent(self):
        self.prepare([('Z1','BUY',D1,4,40,'A'),('Z2','BUY',D2,6,62.45,'A'),
                      ('B1','SELL',D3,7,84,'A'),('A1','SELL',END,3,36,'A')])
        self.book('Z2','Z1')
        self.verify_cost(72964)
        self.book('B1')
        self.verify_cost(21886)
        self.book('A1')
        v = self.verify_cost(0)
        self.check('两笔历史汇率，美元半分进一，人民币按美分比例，末笔转余数',
            [(4000,28000,0), (6245,44964,0), (-7172,-51078,2308), (-3073,-21886,-240)],
            [(signed(e['lines'], COST,'usd_cents'),signed(e['lines'], COST),signed(e['lines'], FX))
             for e in rows(v)])
        self.check('7 股与 3 股合计损益', {CASH:10076, COST:0, FX:2068, GAIN:-12144}, balances(v))

    def test_07_same_project_independent_securities(self):
        self.seed()
        self.prepare([PAIR[0],('Y-BUY','BUY',D2,5,50,'B'),('B-SELL','SELL',D3,5,55,'B'),PAIR[1]])
        self.book('B-SELL','Y-BUY')
        self.verify_cost(0)
        self.api('je_preview', expected=409, **self.request(['A-SELL']))
        buy, sale = self.book('A-SELL','Z-BUY')
        v = self.verify_cost(0)
        self.check('同项目 B 可先清仓，A 不借用 B 的持仓', [(1,70000),(2,36000),(3,-36000),(4,-70000)],
            [(e['je']['sourceRows'][0]['source_row']-1,signed(e['lines'],COST)) for e in rows(v)])
        self.check('A、B 两套结转', [0,2000,-2000], [signed(e['lines'], FX) for e in rows(v)[1:]])
        self.reverse(buy,'R-DEPENDENT',expected=409)
        self.approve_post(self.reverse(sale,'R-SELL'))
        self.verify_cost(70000)
        self.approve_post(self.reverse(buy,'R-BUY'))
        self.check('单冲 A 后只剩 B 的财务影响', {CASH:201400,'期初权益':-200000,COST:0,FX:2000,GAIN:-3400},
                   balances(self.verify_cost(0)))

    def test_08_mixed_submission_batches(self):
        self.prepare([PAIR[0],('Y-BUY','BUY',D2,5,50,'B'),('B-SELL','SELL',D3,5,55,'B'),PAIR[1]])
        a = self.review(self.submit('A-SELL','Z-BUY'))
        b = self.review(self.submit('B-SELL','Y-BUY'))
        # 两批分别批准，客户端交叉选择。B 买入在首位，A 卖出缺前序，整个请求回滚。
        self.post([b[0],a[1]],409)
        self.assertEqual(0,self.ledger()['postedCount'])
        self.post([a[1],b[1],b[0],a[0]])
        v = self.verify_cost(0)
        self.check('跨两批逆序请求按成交日分配过账序号', [1,2,3,4],
                   [self.seq(v,k) for k in ('Z-BUY','Y-BUY','B-SELL','A-SELL')])
        self.check('跨批清仓借贷和汇差', {CASH:3400,COST:0,FX:0,GAIN:-3400}, balances(v))
        self.post([a[1],b[1]],409)
        self.assertEqual(v,self.ledger())

    @staticmethod
    def seq(view, name):
        return next(e['seq'] for e in rows(view) if e['je']['number']==name)


    def test_09_reverse_chain_and_void_reversal(self):
        self.seed()
        self.prepare(PARTS)
        buy, part, sale = self.book('A-EXIT','B-PART','Z-BUY')
        old = self.verify_cost(0)
        self.reverse(buy,'EARLY-BUY',expected=409)
        self.reverse(part,'EARLY-PART',expected=409)
        voided = self.reverse(sale,'VOID-EXIT')
        self.reverse(part,'PENDING-EXIT',expected=409)
        self.api('void', **record(voided), note='撤销冲销申请')
        self.reverse(part,'VOIDED-EXIT',expected=409)
        self.assertEqual(old, self.ledger())
        undo = self.reverse(sale,'R-EXIT')
        approved = self.api('decision', self.rev, accept=True, **record(undo))
        self.reverse(part,'APPROVED-EXIT',expected=409)
        self.assertEqual(old['signature'], self.ledger()['signature'])
        self.api('post', self.rev, **record(approved))
        self.verify_cost(42000)
        self.reverse(sale,'DUPLICATE-EXIT',expected=409)
        self.reverse(buy,'PART-REMAINS',expected=409)
        self.approve_post(self.reverse(part,'R-PART'))
        self.verify_cost(70000)
        self.approve_post(self.reverse(buy,'R-BUY'))
        v = self.verify_cost(0)
        self.check('倒序冲回后只余初始资金', {CASH:200000,'期初权益':-200000,COST:0,FX:0,GAIN:0}, balances(v))
        self.assertEqual(6,len(rows(v)))
        for forward, reverse in zip(rows(v)[:3],reversed(rows(v)[3:])):
            self.assertEqual(forward['item'],reverse['original'])
            self.assertEqual(forward['je']['evidence'], reverse['je']['evidence'])
            self.check('冲回逐行等额反向 '+forward['je']['number'],
                [dict(l,dr_cr='C' if l['dr_cr']=='D' else 'D') for l in forward['lines']], reverse['lines'])

    def test_10_void_purchase_cannot_leave_postable_sale(self):
        self.prepare()
        buy, sale = self.submit('A-SELL','Z-BUY')
        approved, = self.review([sale])
        self.api('void', expected=409, **record(approved), note='已批准未退回')
        # 先尝试作废仍有在途卖出的买入。若接受，两个过账接口均不可绕过成本检查。
        gone = self.api('void', expected=(200,409), **record(buy), note='原经办撤销买入')
        if gone:
            self.post([approved],409)
            self.api('post',self.rev,409,**record(approved))
        self.assertEqual(0,self.ledger()['postedCount'])
        returned = self.api('journal_return',self.rev,**record(approved),note='重做卖出')
        self.api('void',**record(returned),note='原经办撤销卖出')
        if not gone:
            self.api('void', **record(buy), note='依赖项已撤销')
        self.refresh()
        self.check('原件释放后可重新选择', ['available','available'], sorted(v['status'] for v in self.vs.values()))
        self.api('je_preview',expected=409,**self.request(['A-SELL']))
        new = self.book('A-SELL','Z-BUY')
        self.assertTrue({buy['id'],sale['id']}.isdisjoint(i['id'] for i in new))
        self.check('新批次只记两笔', 2, self.verify_cost(0)['postedCount'])
        self.post([approved],409)

    def test_11_lock_and_next_period(self):
        self.seed()
        self.prepare(legacy=True)
        buy, sale = self.book('Z-BUY','A-SELL')
        unsealed = self.ledger(precheck=True)
        self.assertTrue(unsealed['blocked'])
        self.api('close', self.rev, 409, month=DEC, signature=unsealed['signature'], precheck=unsealed.get('precheck'))
        locked = self.seal_legacy()
        pre = self.ledger(precheck=True)
        self.assertEqual([],pre['blocked'])
        self.steps.append(dict(acceptedWarnings=pre['warnings']))
        close = dict(month=DEC,signature=pre['signature'],precheck=pre['precheck'],acceptWarnings=bool(pre['warnings']))
        self.api('close',expected=403,**close)
        self.api('close',self.rev,**close)
        self.api('je_workspace',self.rev,409,action='unlock',
                 value=dict(book_id='a',expected_rev=locked['_rev'],reason='验证总账已锁'))
        self.reverse(sale,'DEC-R',expected=409)
        self.reverse(buy,'JAN-WRONG-ORDER',NEXT,409)
        self.assertEqual(locked,self.read())
        self.approve_post(self.reverse(sale,'JAN-SALE',NEXT))
        self.verify_cost(70000,JAN)
        self.approve_post(self.reverse(buy,'JAN-BUY',NEXT))
        self.verify_cost(0,JAN)
        dec = self.ledger()
        self.check('历史期锁定且摘要不变', [END,pre['signature'],0],
                   [dec['cutoff'],dec['signature'],balances(dec)[COST]])

    def test_12_role_boundaries_before_and_after_reversal(self):
        reader, ir, other = self.make('只读甲','read'), self.make('投关乙','ir'), self.make('经办丙','prepare')
        self.actors.update({reader:'只读',ir:'IR',other:'其他经办'})
        self.seed()
        self.prepare()
        pending = self.submit('A-SELL','Z-BUY')
        req = self.request(['A-SELL','Z-BUY'])
        self.api('void',other,403,**record(pending[0]),note='他人不得撤销')
        self.api('je_preview',self.rev,403,**req)
        self.api('je_review',expected=403,records=harness.records(pending),accept=True)
        approved = self.review(pending)
        for actor in (self.prep,other,reader,ir,self.admin):
            self.api('je_post',actor,403,records=harness.records(approved))
            self.api('post',actor,403,**record(approved[0]))
        self.assertEqual(1,self.ledger()['postedCount'])
        self.post(approved)
        for actor in (reader,ir,self.admin,self.rev):
            self.reverse(approved[1],'DENIED',expected=403,actor=actor)
        undo = self.reverse(approved[1],'R-EXIT')
        self.api('void',other,403,**record(undo),note='他人不得撤销')
        self.api('decision',expected=403,accept=True,**record(undo))
        self.approve_post(undo)
        original = self.verify_cost(70000)
        for actor in (reader,ir,self.admin):
            self.api('je_book',actor,403,month=DEC)
            self.api('je_workspace',actor,403,action='source',id=self.source)
        self.api('je_overview',ir,403)
        self.api('ledger',ir,403,month=DEC)
        self.assertEqual([],self.api('state',ir)['items'])
        protected = [self.source,'SEQ08-汇率依据-',approved[1]['payload']['je']['evidence']]
        for path, args in [('state',{}), ('je_overview',{}), ('ledger',dict(month=DEC))]:
            text = json.dumps(self.api(path,reader,**args),ensure_ascii=False)
            self.check(path+' 只读不含原件、汇率依据和凭证指纹', [False]*3, [x in text for x in protected])
        self.assertEqual(original,self.ledger())


    def test_13_pending_reversal_invalidates_sale_preview(self):
        self.prepare()
        buy, = self.book('Z-BUY')
        req = self.request(['A-SELL'])
        trial = self.api('je_preview', **req)
        undo = self.reverse(buy,'HOLD-BUY')
        self.api('je_submit', expected=409, signature=trial['signature'], **req)
        self.api('je_preview', expected=409, **req)
        self.assertEqual(1,self.verify_cost(70000)['postedCount'])
        self.api('void',**record(undo),note='冲销申请作废，继续交易')
        sale, = self.submit('A-SELL')
        self.reverse(buy,'SALE-PENDING',expected=409)
        self.post(self.review([sale]))
        self.check('撤销冲回后有效交易只入账一次',2,self.verify_cost(0)['postedCount'])

    def test_14_change_cost_mapping_mid_position(self):
        self.prepare()
        req = self.request(['Z-BUY'])
        for invalid in (CASH, GAIN):
            req['mapping']['1211000'] = invalid
            self.api('je_preview',expected=409,**req)
        self.book('Z-BUY')
        before = self.verify_cost(70000)
        req = self.request(['A-SELL'])
        req['mapping']['1211000'] = '长期股权投资'
        self.api('je_preview',expected=409,**req)
        self.assertEqual(before,self.ledger())
        self.book('A-SELL')
        self.assertNotIn('长期股权投资', balances(self.verify_cost(0)))

    def test_15_delegate_limit_includes_fx_debit(self):
        viewer = self.make('限额复核','read')
        self.actors[viewer] = '临时复核'
        self.prepare(PARTS)
        self.book('B-PART','Z-BUY')
        sale, = self.submit('A-EXIT')
        # 现金借 448.80，汇损借 12，成本贷 420，投资收益贷 40.80。
        self.check('审核金额含汇兑借方',46080,sale['payload']['amount'])
        today = datetime.now(TZ).date().isoformat()
        granted = self.api('duty_grant',self.admin,uid=viewer.uid,role='review',scope='ledger',
                           limit='448.80',start=today,end=today,reason='合成汇损限额测试')
        duty = granted['id']
        self.api('switch_duty',viewer,id=duty)
        self.api('je_review',viewer,403,records=[record(sale)],accept=True,asDuty=duty)
        self.api('decision',viewer,403,**record(sale),accept=True,asDuty=duty)
        approved = self.review([sale])
        self.api('je_post',viewer,403,records=harness.records(approved),asDuty=duty)
        self.api('post',viewer,403,**record(approved[0]),asDuty=duty)
        self.verify_cost(42000)
        self.api('duty_revoke',self.admin,id=duty,reason='合成限额测试结束')
        self.api('je_post',viewer,403,records=harness.records(approved),asDuty=duty)
        self.post(approved)
        self.verify_cost(0)

    def test_16_separate_monthly_sources_and_batches(self):
        self.prepare([PAIR[0]])
        purchase_source = self.source
        snapshot = self.read()
        s = snapshot['stores']
        table = [['JAN-SELL','SELL',NEXT,NEXT,10,11,110,0,110,'008','A','US','USD',BANK,PROJECT,1]]
        raw = xlsx(table)
        self.keep('jan-source',raw)
        digest = sha(raw)
        self.assertNotEqual(digest,purchase_source)
        s['sources'].append(dict(id=digest,sha256=digest,name='January08.xlsx',size=len(raw),
                                 content_b64=base64.b64encode(raw).decode('ascii')))
        event = dict(key='JAN-SELL',tradeId='JAN-SELL',kind='SELL',date=NEXT,settleDate=NEXT,
                     qty=10,price=11,gross=110,fee=0,sourceLocal=110,rate=1,asset='USD|A',ccy='USD',
                     project=PROJECT,bank=BANK,brokerAccount='008',order=2,source_row=2,
                     sheet_name='Trades',source_id=digest,raw=dict(zip(HEADER,table[0])))
        s['meta'].append(dict(id=max(r['id'] for r in s['meta'])+1,book_id='a',key='inv.event',
                              source_id=digest,value=event))
        scope = dict(book_id='a',kind='month',start=JAN+'-01',end=JAN+'-31',categories=['investment'])
        self.write(snapshot,scope=dict(scope,mode='append'))
        snapshot = self.read()
        scope['mode'] = 'generate'
        calc = je_guard.replay_accounting(snapshot,{},dict(type='posting',scope=scope,books=['a']))
        self.check('次月只新制一张',['JAN-SELL'],[r['value']['key'] for r in calc['invest']])
        snapshot['stores']['meta'].extend(calc['invest'])
        self.write(snapshot,scope=scope)
        self.refresh()
        self.rates[NEXT] = '7.2'
        self.api('je_preview',expected=409,**self.request(['JAN-SELL']))
        ordered = self.review(self.submit('JAN-SELL','Z-BUY'))
        self.post(ordered[::-1])
        dec, jan = self.verify_cost(70000), self.verify_cost(0,JAN)
        self.check('前月买入、次月卖出各追本月原件', [purchase_source,digest],
                   [rows(v)[0]['je']['sourceRows'][0]['source_id'] for v in (dec,jan)])
        cost = next(a for a in jan['accounts'] if a['name']==COST)
        self.check('次年期初、借、贷、期末',[70000,0,70000,0],
                   [cost[k] for k in ('opening','debit','credit','closing')])
        self.check('跨年损益及现金',{COST:0,CASH:9200,GAIN:-7200,FX:-2000},balances(jan))

    def try_early_reversal(self, buy):
        # 允许在申请或实际过账处拦截。若错误放行，留下两个期末的真实数值。
        invalid = self.reverse(buy, 'R-EARLY', END, (200,409,422))
        if invalid:
            ok = self.api('decision', self.rev, (200,409,422), accept=True, **record(invalid))
            if ok:
                self.api('post', self.rev, (200,409,422), **record(ok))

    def seal_legacy(self):
        snap = self.read()
        checks = {k:dict(status='na',count=0) for k in harness.CHECKS}
        for k in ('investment_flows','investment_vouchers','investment_reports'):
            checks[k] = dict(status='pass', count=2 if k!='investment_reports' else 1)
        lock = dict(book_id='a', expected_rev=snap['_rev'], cutoff=END, checks=checks)
        self.api('je_workspace',expected=403,action='lock',value=lock)
        self.api('je_workspace',self.rev,action='lock',value=lock)
        locked = self.read()
        self.assertEqual(END,locked['_book_locks']['a']['cutoff'])
        return locked

    def test_17_no_negative_cost_lock(self):
        self.seed()
        self.prepare(legacy=True)
        buy, sale = self.book('Z-BUY','A-SELL')
        self.approve_post(self.reverse(sale,'JAN-SALE',NEXT))
        self.try_early_reversal(buy)
        dec = self.ledger()
        if balances(dec)[COST] == 0:
            # 已从上游拦下，无负成本可进入锁账。
            self.verify_cost(70000,JAN)
            self.check('拒绝倒签后原交易不变',2,len(rows(dec)))
            return
        self.seal_legacy()
        pre = self.ledger(precheck=True)
        self.steps.append(dict(blocked=pre['blocked'],warnings=pre.get('warnings')))
        if not pre['blocked'] and 'precheck' in pre:
            self.api('close',self.rev,(200,409,422),month=DEC,signature=pre['signature'],
                     precheck=pre['precheck'],acceptWarnings=bool(pre['warnings']))
        final = self.ledger()
        self.steps.append(dict(cutoff=final['cutoff'],cost=balances(final)[COST]))
        self.check('单一证券无期初，负成本不可锁入基金总账', '', final['cutoff'])

    def test_18_same_day_two_buys_in_source_order(self):
        # 两笔均为买入，没有卖出加权成本校验替代来源顺序校验。
        self.prepare([PAIR[0],('A-BUY','BUY',D1,10,200,'A')],reverse_storage=True)
        approved = self.review(self.submit('A-BUY','Z-BUY'))
        self.post(approved[::-1])
        v = self.verify_cost(210000)
        self.check('同日按原件顺序取成本，第二笔不可排到第一笔之前',
                   [(1,'Z-BUY',2,70000),(2,'A-BUY',3,140000)],
                   [(e['seq'],e['je']['number'],e['je']['sourceRows'][0]['source_row'],signed(e['lines'],COST))
                    for e in rows(v)])


if __name__ == '__main__':
    unittest.main()
