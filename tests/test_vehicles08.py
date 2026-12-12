"""Synthetic only. Exercise FH's actual operations and ledger against new in-memory funds."""
import io
import sqlite3
import tempfile
import unittest
from copy import deepcopy
from fractions import Fraction
from pathlib import Path
from random import Random

from openpyxl import load_workbook

import core
import flow
import ledger
import operations
import team
import vehicles

START, DAY, NEXT = '2026-01-03', '2026-01-30', '2026-02-02'
AMOUNTS = dict(invested=10001, cost=5000, receivable=2765, value=8001,
               exit=4000, collected=1235, dividend=2, received=1237, realized=-999)


def vehicle(code, kind='parallel'):
    return dict(code=code, name='Entity ' + code, kind=kind, currency='CNY', day=START, ref='Register 17')


def edge(owner, target, percent):
    return dict(owner=owner, target=target, percent=percent)


def link(project, code, percent):
    return dict(project=project, vehicle=code, percent=percent)


def index(rows, key='vehicle'):
    return {r[key]: r for r in rows}


class Vehicle08(unittest.TestCase):
    def setUp(self):
        self.db = db = core.connect(':memory:')
        self.addCleanup(db.close)
        core.init(db)
        vehicles.install(db)
        self.roles = dict(m='prepare', r='review', s='review', q='read', i='ir', a='admin')
        db.executemany('insert into funds values(?,?)', [('F', 'Fund Test'), ('G', 'Other Test')])
        for who, role in self.roles.items():
            db.execute('insert into users(id,name,admin) values(?,?,?)', (who, 'Test-' + who, who == 'a'))
            if who != 'a':
                db.execute('insert into grants values(?,?,?)', (who, 'F', role))
        self.n = 0
        self.finance()
        self.pid = self.project()
        self.lot = self.buy(self.pid)
        sale = self.op('sell', project=self.pid, lot=self.lot, amount='40', units='50',
                       trade=START, costs='0')
        self.op('collect', sale=sale, amount='12.35', bank='Collect')
        self.op('dividend', project=self.pid, bank='Income', amount='0.02')
        self.op('mark', project=self.pid, amount='80.01')
        self.data = dict(number='PLAN-1', day=DAY, ref='Terms 12',
                         vehicles=[vehicle(c) for c in 'ABC'] + [vehicle('D', 'direct'),
                                   vehicle('S', 'spv'), vehicle('M', 'spv')],
                         stakes=[edge('M', 'S', '50'), edge('B', 'S', '50'),
                                 edge('A', 'M', '25'), edge('C', 'M', '75')],
                         allocations=[link(self.pid, 'S', '80'), link(self.pid, 'D', '20')])

    def user(self, who):
        return dict(id=who, admin=who == 'a')

    def finance(self, f='F'):
        lines = [dict(side=side, amount='5000', account=account)
                 for side, account in [('D', '银行存款'), ('C', '实收资本')]]
        a = ledger.handle(self.db, self.user('m'), 'prepare', f, 'manual',
                          dict(number='Seed', memo='Synthetic capital', day=START, lines=lines))
        flow.change(self.db, f, 'r', 'review', 'decision', dict(id=a['id'], version=1, accept=True))
        ledger.handle(self.db, self.user('r'), 'review', f, 'post', dict(id=a['id'], version=2))

    def op(self, kind, day=START, f='F', post=True, **fields):
        self.n += 1
        data = dict(type=kind, day=day, number='O'+str(self.n), ref='Synthetic', **fields)
        def req(who, path, **p):
            return operations.handle(self.db, self.user(who), self.roles[who], f, path, p)
        trial = req('m', 'op_preview', data=data)
        item = req('m', 'op_submit', data=data, signature=trial['signature'])
        ok = req('r', 'op_review', id=item['id'], version=1, accept=True)
        if trial['lines'] and post:
            ledger.handle(self.db, self.user('r'), 'review', f, 'post',
                          dict(id=item['id'], version=ok['version']))
        return item['id']

    def project(self, **kw):
        return self.op('project', name='Synthetic equity', instrument='Seed', approval='IC 1',
                       contract='Terms 2', conditions='Cleared', limit='4000', **kw)

    def buy(self, project, amount='100.01', **kw):
        return self.op('buy', project=project, units='100', trade=START, amount=amount,
                       bank='Buy'+str(self.n), costs='0', **kw)

    def call(self, path, who='m', role=None, f='F', **params):
        p = dict(fund=f, asUser=who, asDuty='', _session='test-'+who)
        p.update(params)
        return vehicles.handle(self.db, self.user(who), role or self.roles[who], f, 'vehicle_'+path, p)

    def denied(self, status, path, who='m', **params):
        with self.assertRaises(core.Error) as ex:
            self.call(path, who, **params)
        self.assertEqual(ex.exception.status, status, str(ex.exception))

    def submit(self, data=None):
        data = self.data if data is None else data
        v = self.call('preview', data=data)
        self.assertEqual(v['report']['asof'], data['day'])
        batch = self.call('submit', data=data, signature=v['signature'])
        self.assertEqual(batch['report'], v['report'])
        self.assertEqual(batch['status'], 'pending')
        return batch

    def review(self, batch, who='r', **kw):
        return self.call('review', who, id=batch['id'], stamp=batch['stamp'], accept=True, **kw)

    def lock(self):
        self.db.execute("insert into periods values('F','2026-01-31','r',?,'test','{}')", (DAY,))

    def duty(self, who, scope='operations', cap=None):
        ident = 'test-duty-' + who + scope
        self.db.execute("""insert into duties values(?,'F',?,'review',?,'2020-01-01','2099-01-01',
                           ?,'test',?,'a',null)""", (ident, who, scope, cap, DAY))
        self.db.execute("insert or replace into role_choices values(?,'F',?,?)",
                        (core.digest(('test-'+who).encode()), who, ident))
        return dict(asDuty=ident, role='review')

    def test_install_atomic_and_no_accounting_changes(self):
        self.db.execute('begin immediate')
        before = list(self.db.iterdump())
        vehicles.install(self.db)
        self.assertTrue(self.db.in_transaction)
        self.assertEqual(before, list(self.db.iterdump()))
        batch = self.submit()
        self.review(batch)
        self.db.rollback()
        self.assertEqual(before, list(self.db.iterdump()))
        state = operations.model(self.db, 'F', DAY)
        book = ledger.view(self.db, 'F', '2026-01')
        actions = flow.listing(self.db, 'F')
        self.review(self.submit())
        self.assertEqual(state, operations.model(self.db, 'F', DAY))
        self.assertEqual(book, ledger.view(self.db, 'F', '2026-01'))
        self.assertEqual(actions, flow.listing(self.db, 'F'))

    def test_real_fh_balance_and_path_oracle(self):
        b = self.review(self.submit())
        self.assertEqual(b['exposure'], 12003)
        proj, = b['report']['projects']
        self.assertEqual(proj['amounts'], AMOUNTS)
        for level, rates in [('direct', {'S':'80', 'D':'20'}),
                             ('ultimate', {'A':'10', 'B':'40', 'C':'30', 'D':'20'})]:
            self.assertEqual({r['vehicle']:r['percent'] for r in proj[level]}, rates)
            for k, n in AMOUNTS.items():
                self.assertEqual(sum(r['amounts'][k] for r in proj[level]), n)
                self.assertEqual(proj[level+'Difference'][k], 0)
        rows = index(proj['ultimate'])
        self.assertEqual(rows['A']['path'], ['A','M','S'])
        self.assertEqual(rows['A']['amounts']['realized'], -100)
        self.assertEqual(rows['A']['tail']['realized'], -1)
        self.assertEqual(rows['B']['amounts']['invested'], 4001)
        self.assertEqual(rows['B']['tail']['invested'], 1)
        self.assertEqual([r['type'] for r in proj['source']],
                         ['project','buy','sell','collect','dividend','mark'])
        for row in proj['source']:
            self.assertEqual(bool(row['seq']), row['type'] not in ('project','mark'))
        self.assertEqual(self.call('report', asof=DAY)['report'], b['report'])

    def test_unposted_future_other_fund_and_full_exit(self):
        self.finance('G')
        other = self.project(f='G')
        self.buy(other, f='G')
        not_bought = self.project()
        unposted = self.project()
        self.buy(unposted, post=False)
        future = self.project()
        self.buy(future, day=NEXT)
        shown = self.call('overview', asof=DAY)
        self.assertEqual([p['id'] for p in shown['projects']], [self.pid])
        for pid in (other, not_bought, unposted, future, self.lot):
            self.denied(409, 'preview', data=dict(self.data, allocations=[link(pid, 'S', '80'),
                                                                        link(pid, 'D', '20')]))
        self.op('sell', day=NEXT, project=self.pid, lot=self.lot, amount='61', units='50',
                trade=NEXT, costs='0')
        old = self.review(self.submit())
        live = self.call('report', asof=NEXT)['report']
        self.assertEqual([r['id'] for r in live['unassigned']], [future])
        proj, = live['projects']
        self.assertEqual((proj['amounts']['cost'],proj['amounts']['value']), (0,0))
        self.assertEqual(self.call('detail',id=old['id'])['report'],old['report'])
        self.denied(404, 'report', asof=START)

    def test_exact_products_ties_missing_mark_and_totals(self):
        other = self.project()
        self.buy(other, '0.01')
        plan = deepcopy(self.data)
        plan['allocations'] += [link(other,'C','50'), link(other,'A','50')]
        plan['stakes'][2]['percent'], plan['stakes'][3]['percent'] = '0.000001', '99.999999'
        plan['allocations'][0]['percent'], plan['allocations'][1]['percent'] = '33.333333', '66.666667'
        report = self.call('preview', data=plan)['report']
        projs = index(report['projects'],'id')
        x = index(projs[self.pid]['ultimate'])
        self.assertEqual(Fraction(x['A']['percent']), Fraction('33.333333') * Fraction('0.000001') / 200)
        self.assertEqual(sum(Fraction(r['percent']) for r in x.values()), 100)
        tied = index(projs[other]['ultimate'])
        self.assertEqual(tied['A']['tail']['cost'], 1)
        self.assertEqual(tied['C']['amounts']['cost'], 0)
        self.assertIsNone(tied['A']['amounts']['value'])
        self.assertIsNone(projs[other]['ultimateDifference']['value'])
        self.assertIsNone(index(report['totals'])['A']['amounts']['value'])
        self.assertEqual(sum(r['amounts']['cost'] for r in report['totals']), 5001)
        for k in ('allocations','stakes','vehicles'):
            plan[k].reverse()
        self.assertEqual(report, self.call('preview', data=plan)['report'])


    def test_4500_signed_splits_with_independent_integer_oracle(self):
        rng = Random(508)
        for _ in range(1500):
            n = rng.randint(2,12)
            boundaries = [0]+sorted(rng.sample(range(1,100_000_000),n-1))+[100_000_000]
            weights = [b-a for a,b in zip(boundaries,boundaries[1:])]
            paths = [(f'{i:02}',Fraction(w,1_000_000),[f'{i:02}']) for i,w in enumerate(weights)]
            for amount in (rng.randint(1,9_000_000_000_000_000),
                           -rng.randint(1,9_000_000_000_000_000),rng.randint(-10,10)):
                rows,delta = vehicles._allocate({'x':amount},paths)
                parts = [divmod(abs(amount)*w,100_000_000) for w in weights]
                left = abs(amount)-sum(t[0] for t in parts)
                extra = sorted(range(n),key=lambda i:(-parts[i][1],i))[:left]
                expected = [(base+int(i in extra))*(-1 if amount<0 else 1)
                            for i,(base,_) in enumerate(parts)]
                self.assertEqual([r['amounts']['x'] for r in rows],expected)
                self.assertEqual(delta['x'],0)

    def test_intermediate_spv_bridge_explains_signed_residuals(self):
        tiny = self.project()
        lot = self.buy(tiny,'0.02')
        self.op('sell', project=tiny, lot=lot, amount='0.01', units='100', trade=START, costs='0')
        data = dict(self.data,allocations=self.data['allocations']+[link(tiny,'S','60'),link(tiny,'D','40')])
        b = self.review(self.submit(data))
        projects = index(b['report']['projects'],'id')
        bridge = index(projects[self.pid]['bridge'])
        self.assertEqual(bridge['M']['percent'],'40')
        self.assertEqual(bridge['M']['path'],['M','S'])
        self.assertEqual(bridge['M']['amounts']['invested'],4000)
        self.assertIsNone(bridge['M']['direct'])
        self.assertIsNone(bridge['M']['difference'])
        row = index(projects[tiny]['bridge'])['S']
        self.assertEqual(row['direct']['exit'],1)
        self.assertEqual(row['amounts']['exit'],0)
        self.assertEqual(row['difference']['exit'],-1)
        self.assertEqual(row['difference']['realized'],1)
        self.assertEqual(projects[tiny]['ultimateDifference']['exit'],0)
        self.assertEqual(projects[tiny]['directDifference']['exit'],0)
        content,_ = self.call('excel',id=b['id'],stamp=b['stamp'])
        book = load_workbook(io.BytesIO(content),data_only=False,keep_links=False)
        self.assertTrue(any(row[-1] == -0.01 and row[1]=='S' for row in book['SPVBridge'].values))
        self.assertTrue(any(row[-1] == 0.01 and row[1]=='S' for row in book['SPVBridge'].values))

    def test_live_changes_do_not_appear_in_signed_amounts(self):
        b = self.review(self.submit())
        previous = self.call('report',asof=NEXT)
        self.assertFalse(previous['sourceChanged'])
        self.op('dividend',day=DAY,project=self.pid,amount='0.12',bank='Backdated')
        live = self.call('report',asof=DAY)
        self.assertTrue(live['sourceChanged'])
        self.assertEqual(live['signature'],b['signature'])
        self.assertNotEqual(live['reportHash'],b['reportHash'])
        self.assertEqual(self.call('detail',id=b['id']),b)
        self.assertEqual(live['report']['projects'][0]['amounts']['received'],1249)
        self.assertEqual(b['report']['projects'][0]['amounts']['received'],1237)
        self.denied(409,'excel',id=b['id'],stamp=previous['stamp'],asof=NEXT)
        output,_ = self.call('excel',id=b['id'],stamp=live['stamp'],asof=DAY)
        book = load_workbook(io.BytesIO(output),read_only=True)
        cells = set(v for _,v in book['Control'].values)
        self.assertIn(live['reportHash'],cells)
        self.assertIn(b['reportHash'],cells)
        book.close()

    def test_prior_links_cannot_be_silently_omitted(self):
        self.review(self.submit())
        another = self.project(day=NEXT)
        self.buy(another,day=NEXT)
        data = dict(self.data,day=NEXT,number='PLAN-2',
                    allocations=[link(another,'S','80'),link(another,'D','20')])
        self.denied(409,'preview',data=data)
        data['allocations'].extend(self.data['allocations'])
        self.assertEqual(len(self.review(self.submit(data))['report']['projects']),2)

    def test_graph_validation_and_precision(self):
        def bad(**changes):
            self.denied(422, 'preview', data=dict(self.data, **changes))
        nodes, edges, links = (self.data[k] for k in ('vehicles','stakes','allocations'))
        for rate in ('',0, True, {}, '1e2','0','-1','20.0000001','19.99','20.1','NaN',' 20%'):
            with self.subTest(rate=rate):
                bad(allocations=[links[0],link(self.pid,'D',rate)])
        bad(vehicles=nodes+[vehicle('a')])
        bad(vehicles=nodes+[vehicle('X')])
        bad(vehicles=nodes[1:])
        bad(vehicles=[dict(nodes[0],day=NEXT)]+nodes[1:])
        bad(vehicles=[dict(nodes[0],currency='€')]+nodes[1:])
        bad(vehicles=[dict(nodes[0],kind='fund')]+nodes[1:])
        bad(vehicles=[dict(nodes[0],ref='')]+nodes[1:])
        bad(allocations=[])
        bad(allocations=[links[0],link(self.pid,'D','10'),link(self.pid,'D','10')])
        bad(stakes=edges[:-1])
        bad(stakes=edges+[edge('S','D','100')])
        bad(stakes=[edge('B','S','25'),edge('B','S','25')]+edges[:1]+edges[2:])
        bad(stakes=[edge('M','S','50'),edge('B','S','50'),edge('S','M','60'),
                    edge('A','M','20'),edge('C','M','20')])
        bad(allocations=[link(self.pid,'S','60'),link(self.pid,'A','20'),links[1]])
        bad(stakes=edges[:2]+[edge('B','M','50'),edge('A','M','25'),edge('C','M','25')])
        bad(day='2026-02-30')
        bad(ref='  ')
        bad(fund='G')
        bad(allocations=[dict(links[0],cost=0),links[1]])
        self.denied(422, 'preview', data=self.data, exposure=0)

    def test_roles_fund_boundaries_redaction_and_limit(self):
        for who in ('q','i','a','r'):
            self.denied(403,'preview',who,data=self.data)
        self.denied(403,'overview','i',asof=DAY)
        self.denied(403,'overview',f='G',asof=DAY)
        self.denied(409,'overview',fund='G',asof=DAY)
        self.denied(409,'overview',asUser='r',asof=DAY)
        self.denied(403,'overview',role='review',asof=DAY)
        b = self.submit()
        params = dict(id=b['id'],stamp=b['stamp'],accept=True)
        self.denied(403,'review',**params)
        self.denied(403,'review','m',**self.duty('m'),**params)
        self.denied(403,'review','s',**self.duty('s',cap=12002),**params)
        self.denied(403,'review','q',**self.duty('q','ledger'),**params)
        self.db.execute("delete from role_choices where user='q'")
        self.denied(404,'detail','q',id=b['id'])
        self.assertFalse(self.call('overview','q',asof=DAY)['batches'])
        self.db.execute("insert into grants values('r','G','review')")
        self.denied(404,'detail','r',f='G',id=b['id'])
        self.denied(404,'review','r',f='G',**params)
        result = self.review(b, note='Internal signoff')
        for view in (self.call('detail','q',id=b['id']), self.call('report','q',asof=DAY),
                     self.call('overview','q',asof=DAY)):
            for secret in ('Terms 12','Register 17','Internal signoff'):
                self.assertNotIn(secret,core.encode(view))
        self.denied(403,'excel','q',id=b['id'],stamp=result['stamp'])
        self.denied(404,'excel','r',id=b['id'],stamp=result['stamp'],f='G')

    def test_stale_replay_change_return_and_history(self):
        v = self.call('preview',data=self.data)
        self.denied(409,'submit',data=dict(self.data,ref='New terms'),signature=v['signature'])
        b = self.submit()
        self.denied(409,'submit',data=self.data,signature=v['signature'])
        self.denied(409,'preview',data=dict(self.data,number='PLAN-2'))
        self.denied(409,'review','r',id=b['id'],stamp='wrong',accept=True)
        self.denied(422,'review','r',id=b['id'],stamp=b['stamp'],accept=1)
        self.denied(422,'review','r',id=b['id'],stamp=b['stamp'],accept=False,note='')
        self.op('dividend',day=DAY,project=self.pid,amount='1',bank='Extra')
        self.denied(409,'review','r',id=b['id'],stamp=b['stamp'],accept=True)
        returned = self.call('review','r',id=b['id'],stamp=b['stamp'],accept=False,note='Recheck terms')
        self.assertEqual(returned['status'],'returned')
        self.denied(409,'submit',data=self.data,signature=v['signature'])
        self.denied(409,'review','s',id=b['id'],stamp=b['stamp'],accept=True)
        b2 = self.submit(dict(self.data,number='PLAN-2'))
        accepted = self.review(b2)
        self.assertEqual(accepted['status'],'approved')
        self.denied(409,'review','s',id=b2['id'],stamp=b2['stamp'],accept=True)
        self.denied(409,'preview',data=dict(self.data,number='PLAN-3'))
        self.denied(409,'preview',data=dict(self.data,day=NEXT,number='plan-2'))
        self.denied(409,'preview',data=dict(self.data,number='PLAN-3',day=NEXT,
                                          vehicles=[dict(self.data['vehicles'][0],currency='USD')]+self.data['vehicles'][1:]))
        new = self.review(self.submit(dict(self.data,day=NEXT,number='PLAN-3')))
        self.assertEqual(self.call('report',asof=DAY)['id'],b2['id'])
        self.assertEqual(self.call('report',asof=NEXT)['id'],new['id'])
        self.assertEqual(self.call('detail',id=b['id']),returned)
        for table in ('vehicle_batches','vehicle_reviews'):
            for sql in (f'delete from {table}',f'update {table} set rowid=rowid',
                        f'insert or replace into {table} select * from {table}'):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(sql)

    def test_locked_period_and_safe_return(self):
        b = self.submit()
        self.lock()
        self.denied(409,'review','r',id=b['id'],stamp=b['stamp'],accept=True)
        self.call('review','r',id=b['id'],stamp=b['stamp'],accept=False,note='Locked period')
        self.denied(409,'preview',data=dict(self.data,number='PLAN-2'))
        self.review(self.submit(dict(self.data,day=NEXT,number='PLAN-2')))

    def test_reinstatement_does_not_revive_vehicle_approval(self):
        self.db.execute("insert into approval_policy values('F',1,1,?,'a')",(DAY,))
        b=self.submit()
        first=self.call('endorse','s',id=b['id'],stamp=b['stamp'])
        self.db.execute("update users set active=0 where id='s'")
        self.db.execute("update users set active=1 where id='s'")
        self.denied(409,'review','r',id=b['id'],stamp=first['stamp'],accept=True)
        now=self.call('detail','r',id=b['id'])
        self.assertIsNone(now['first'])
        new=self.call('endorse','s',id=b['id'],stamp=now['stamp'])
        self.assertEqual(self.call('review','r',id=b['id'],stamp=new['stamp'],accept=True)['status'],'approved')

    def test_temporary_role_expiry_and_threshold(self):
        self.db.execute("insert into approval_policy values('F',12003,1,?,'a')",(DAY,))
        b = self.submit()
        self.assertTrue(b['required'])
        self.denied(409,'review','r',id=b['id'],stamp=b['stamp'],accept=True)
        duty = self.duty('s',cap=12003)
        first = self.call('endorse','s',id=b['id'],stamp=b['stamp'],**duty)
        self.assertEqual(first['first']['duty'],duty['asDuty'])
        self.denied(409,'review','r',id=b['id'],stamp=b['stamp'],accept=True)
        self.denied(403,'review','s',id=b['id'],stamp=first['stamp'],accept=True,**duty)
        self.db.execute("update duties set revoked=? where uid='s'",(DAY,))
        self.denied(403,'detail','s',id=b['id'],**duty)
        self.denied(409,'review','r',id=b['id'],stamp=first['stamp'],accept=True)
        reopened = self.call('detail','r',id=b['id'])
        self.assertFalse(reopened['first'])
        fresh = self.call('endorse','r',id=b['id'],stamp=reopened['stamp'])
        self.assertEqual(self.review(fresh,'q',**self.duty('q',cap=12003))['status'],'approved')

    def test_temporary_preparer_preview_and_review_caps(self):
        user = self.user('a')
        today = team.today()
        grant = team.admin(self.db,user,'F','duty_grant',dict(uid='q',role='prepare',
                     scope='operations',reason='Temp evidence',start=today,end=today,limit=''))
        self.db.execute("insert into role_choices values(?,'F','q',?)",
                        (core.digest(b'test-q'),grant['id']))
        active = dict(role='prepare',asDuty=grant['id'])
        trial = self.call('preview','q',data=self.data,**active)
        self.denied(409,'submit','m',data=self.data,signature=trial['signature'])
        self.denied(409,'submit','q',role='prepare',asDuty='',data=self.data,signature=trial['signature'])
        b = self.call('submit','q',data=self.data,signature=trial['signature'],**active)
        self.assertEqual(b['makerDuty'],grant['id'])
        team.admin(self.db,user,'F','duty_revoke',dict(id=grant['id'],reason='End cover'))
        self.denied(403,'overview','q',asof=DAY,**active)
        ok = self.review(b)
        low = self.duty('s',cap=12002)
        self.denied(403,'excel','s',id=b['id'],stamp=ok['stamp'],**low)
        self.db.execute("update duties set end='2020-01-02' where uid='s'")
        self.denied(403,'detail','s',id=b['id'],**low)
        logs = core.many(self.db,"select actor,action,note from audit where fund='F' and ref=?",b['id'])
        self.assertEqual([r['actor'] for r in logs],['q','r'])
        self.assertIn(grant['id'],logs[0]['note'])

    def test_unchanged_totals_still_detect_new_source_and_no_session_leak(self):
        t = self.call('preview',data=self.data)
        self.op('mark',day=DAY,project=self.pid,amount='80.01')
        fresh = self.call('preview',data=self.data)
        self.assertEqual(t['report']['totals'],fresh['report']['totals'])
        self.assertNotEqual(t['signature'],fresh['signature'])
        self.denied(409,'submit',data=self.data,signature=t['signature'])
        self.review(self.submit())
        snapshot = core.one(self.db,"select snapshot from vehicle_batches where fund='F'")[0]
        for marker in ('test-m','_session','asDuty','bank','password'):
            self.assertNotIn(marker,snapshot)

    def test_policy_changed_and_preview_scope(self):
        v = self.call('preview',data=self.data)
        self.db.execute("insert into approval_policy values('F',1,1,?,'a')",(DAY,))
        self.denied(409,'submit',data=self.data,signature=v['signature'])
        b = self.submit()
        self.db.execute("update approval_policy set version=2, threshold=null where fund='F'")
        self.denied(409,'review','r',id=b['id'],stamp=b['stamp'],accept=True)

    def test_xlsx_round_trip_and_audit(self):
        self.data['vehicles'][0]['name'] = '=1+2'
        self.data['vehicles'][1]['currency'] = 'USD'
        b = self.submit()
        self.denied(409,'excel',id=b['id'],stamp=b['stamp'])
        ok = self.review(b,note='Seen')
        self.denied(409,'excel',id=b['id'],stamp=b['stamp'])
        content, name = self.call('excel','r',id=ok['id'],stamp=ok['stamp'])
        self.assertTrue(name.endswith('.xlsx'))
        book = load_workbook(io.BytesIO(content),data_only=False,keep_links=False)
        self.assertTrue({'Control','Vehicles','Ownership','Sources','Direct','LookThrough',
                         'Reconciliation','ByVehicle','Rounding'} <= set(book.sheetnames))
        cells = [c for sheet in book for row in sheet for c in row]
        self.assertTrue(all(c.data_type!='f' for c in cells))
        for value in (ok['id'],ok['signature'],'=1+2','Terms 12','Seen','USD','Test-m',
                      'Test-r',self.pid,self.lot,'A → M → S',-9.99,27.65):
            self.assertIn(value,{c.value for c in cells})
        self.assertEqual(len(list(book['LookThrough'].values)),5)
        self.assertEqual(len(list(book['Sources'].values)),7)
        self.assertIn(core.digest(content),str(core.many(self.db,"select * from audit where fund='F' and ref=?",ok['id'])))
        live = self.call('report',asof=NEXT)
        self.op('dividend',day=NEXT,project=self.pid,amount='1',bank='Later')
        self.denied(409,'excel','r',id=ok['id'],asof=NEXT,stamp=live['stamp'])
        self.assertEqual(self.call('detail',id=ok['id']),ok)


if __name__ == '__main__':
    qa = Path(__file__).resolve().parents[1]/'.qa'/'vehicle08'
    if qa.resolve() != qa:
        raise RuntimeError('Local QA directory required')
    qa.mkdir(parents=True,exist_ok=True)
    tempfile.tempdir = str(qa)
    unittest.main()
