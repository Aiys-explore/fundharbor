r"""A07 多角色协作。仅合成库和回环 HTTP，不使用浏览器、Office 或邮件接口。

从仓库根执行 runtime\python.exe -B -m unittest discover -s tests -p test_team07.py -v
"""
import base64
import hashlib
import io
import json
import os
import secrets
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Barrier, Lock
from unittest.mock import patch

import test_http

QA = test_http.ROOT / '.qa' / 'team7'
SHANGHAI = timezone(timedelta(hours=8))
DENIED = (403, 409, 422)
REVOKED = (401, *DENIED)
MONTH = '2026-01'
END = '2026-01-31'


def setUpModule():
    global evidence
    QA.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='run-', dir=QA))
    print('A07', evidence.relative_to(test_http.ROOT), flush=True)


def ref(item):
    return dict(id=item['id'], version=item['version'])


def stamp(row):
    return dict(key=row['key'], stamp=row['stamp'])


def manual(number, amount='100.00', day=END, debit='审计费', credit='应付费用'):
    return dict(number=number, memo='A07 合成凭证', day=day, lines=[
        dict(side='D', amount=amount, account=debit),
        dict(side='C', amount=amount, account=credit)])


def interest(code):
    return dict(name='合成投资人', code=code, kind='LP', commit='200',
                rate='1', clause='合成条款', effective='2026-01-01')


class TeamCase(unittest.TestCase):
    # Only borrow fixtures. Inheriting TestLocal would also collect its Office tests.
    start = test_http.TestLocal.start
    stop = staticmethod(test_http.TestLocal.stop)
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(dir=evidence, prefix='case-'))
        self.enterContext(patch.dict(os.environ, TMP=tmp, TEMP=tmp, TMPDIR=tmp,
                                     NO_PROXY='127.0.0.1,localhost'))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        for key in ('CX_QA_PDF', 'CX_ENGINE'):
            os.environ.pop(key, None)
        self.root = Path(tmp) / 'A07 合成账套'
        self.log = evidence / (self._testMethodName + '.jsonl')
        self.log_lock = Lock()
        self.start()
        self.team()
        self.today = datetime.now(SHANGHAI).date()
        self.labels = {self.admin: '管理员', self.prep: '经办', self.rev: '复核甲'}

    def trace(self, **event):
        # Never log full requests, response bodies, sessions or setup information.
        with self.log_lock, self.log.open('a', encoding='utf-8') as out:
            print(json.dumps(event, ensure_ascii=False), file=out)

    def api(self, client, path, allowed=(200,), *, fund=None, **data):
        f = self.f if fund is None else fund
        status = 200
        try:
            value = client.post(path, fund=f, **data)
        except AssertionError as exc:
            # Client.post exposes (path, expected, actual, message) on a non-200.
            info = exc.args[0]
            if not isinstance(info, tuple) or len(info) != 4 or info[0] != path:
                raise
            status, value = info[2], None
        self.trace(actor=self.labels.get(client, '其他'), fund='A' if f == self.f else 'B',
                   path=path, status=status)
        self.assertIn(status, allowed, f'{path} / {self.labels.get(client, "其他")}')
        return value if status == 200 else status

    def account(self, name, role='read', *, both=False, only_other=False):
        """Create a user and a factory for distinct sessions of the same identity."""
        secret = secrets.token_urlsafe(24)
        uid = self.admin.post('user', user=name, password=secret)['id']
        if not only_other:
            self.api(self.admin, 'grant', uid=uid, role=role)
        if both or only_other:
            self.api(self.admin, 'grant', uid=uid, role=role, fund=self.other)

        def login():
            client = test_http.Client(self.url)
            client.post('login', user=name, password=secret)
            client.uid = uid
            self.labels[client] = name
            return client
        return login

    def date(self, offset=0):
        return (self.today + timedelta(days=offset)).isoformat()

    def grant(self, client, role='review', scope='ledger', limit='', **opts):
        args = dict(uid=client.uid, role=role, scope=scope, start=self.date(-1),
                    end=self.date(1), limit=limit, reason='合成代班')
        result = self.api(self.admin, 'duty_grant', **dict(args, **opts))
        return result['id'] if isinstance(result, dict) else result

    def switch(self, client, duty, allowed=(200,), **opts):
        return self.api(client, 'switch_duty', allowed, id=duty, **opts)

    def capacity(self, client, base, role=None, duty='', scope='all', **opts):
        s = self.api(client, 'state', **opts)
        self.assertEqual((s['baseRole'], s['role'], s['duty'], s['scope']),
                         (base, role or base, duty, scope))
        self.assertIsInstance(s['duties'], list)
        if duty:
            self.assertIn(duty, [d['id'] for d in s['duties']])
        return s

    def threshold(self, amount='100', **opts):
        return self.api(self.admin, 'team_limit', threshold=amount, reason='合成门槛', **opts)

    def queue(self, client=None, **opts):
        q = self.api(client or self.prep, 'team_queue', **opts)
        self.assertIsInstance(q['reviewers'], list)
        keys = [r['key'] for r in q['rows']]
        self.assertEqual(len(keys), len(set(keys)))
        return {r['key']: r for r in q['rows']}

    def row(self, item, client=None, kind='action'):
        key = kind + '/' + item['id']
        rows = self.queue(client)
        self.assertIn(key, rows)
        r = rows[key]
        self.assertTrue({'version', 'creator', 'number', 'amount', 'required',
                         'endorsedBy', 'assigned', 'stamp'} <= r.keys())
        self.assertTrue(r['stamp'])
        self.assertEqual(r['version'], item.get('version', item.get('rev')))
        if kind == 'action':
            self.assertEqual((r['creator'], r['number']), (item['creator'], item['number']))
        return r

    def assign(self, actor, row, target=None, allowed=(200,), **opts):
        return self.api(actor, 'team_assign', allowed, **stamp(row),
                        uid=target.uid if target else '', reason='合成移交', **opts)

    def endorse(self, actor, row, allowed=(200,), **opts):
        return self.api(actor, 'team_endorse', allowed, **stamp(row), **opts)

    def approve(self, client, item, allowed=(200,), *, accept=True, **opts):
        path = 'op_review' if item['kind'] == 'op' else 'decision'
        return self.api(client, path, allowed, **ref(item), accept=accept,
                        note='' if accept else '退回核对', **opts)

    def post(self, client, item, allowed=(200,), **opts):
        return self.api(client, 'post', allowed, **ref(item), **opts)

    def ledger(self, month=MONTH):
        return self.api(self.prep, 'ledger', month=month)


class TestTeam07(TeamCase):
    def test_calendar_inclusive_and_invalid_windows(self):
        user = self.account('代岗')()
        before = self.grant(user, start=self.date(-366), end=self.date(-1))
        after = self.grant(user, start=self.date(1), end=self.date(366))
        valid = [self.grant(user, start=self.date(a), end=self.date(b))
                 for a, b in [(-365, 0), (0, 365), (0, 0)]]
        for duty in (before, after):
            self.switch(user, duty, DENIED)
        for duty in valid:
            self.switch(user, duty)
            state = self.capacity(user, 'read', 'review', duty, 'ledger')
            self.assertCountEqual([d['id'] for d in state['duties']], valid)
        for changes in [dict(start=self.date(0), end=self.date(366)),
                        dict(start=self.date(1), end=self.date(0)),
                        dict(start='2026-02-29'), dict(end='2026-13-01'),
                        dict(role='admin'), dict(scope='unknown'), dict(role='ir'),
                        dict(limit='0'), dict(limit='-1'), dict(limit='0.001'),
                        dict(limit=100), dict(reason=' ')]:
            with self.subTest(changes=changes):
                self.grant(user, allowed=DENIED, **changes)
        self.assertEqual(len(self.api(self.admin, 'team_admin')['duties']), 5)
        self.trace(day=self.date(), active=len(valid), inactive=2)

    def test_session_fund_and_stale_page(self):
        login = self.account('跨基金', 'prepare', both=True)
        a, b = login(), login()
        duty = self.grant(a, scope='ledger')
        self.switch(self.rev, duty, DENIED)
        self.switch(a, duty, DENIED, fund=self.other)
        self.switch(a, duty)
        self.capacity(a, 'prepare', 'review', duty, 'ledger')
        self.capacity(b, 'prepare')
        self.capacity(a, 'prepare', fund=self.other)
        item = self.api(self.prep, 'manual', **manual('A-SESSION'))
        self.approve(b, item, DENIED, asDuty=duty)
        self.approve(a, item, DENIED, asDuty='')
        self.api(a, 'manual', DENIED, **manual('STALE'), asDuty='')
        self.api(a, 'manual', fund=self.other, **manual('B-ONLY'), asDuty='')
        self.assertEqual([x['number'] for x in self.queue(a).values()], ['A-SESSION'])
        self.assertEqual([x['number'] for x in self.queue(a, fund=self.other).values()], ['B-ONLY'])
        self.assign(a, self.row(item), a, DENIED, fund=self.other)
        self.assertFalse(self.row(item)['assigned'])
        self.approve(a, item, asDuty=duty)
        self.switch(a, '')
        self.capacity(a, 'prepare')
        self.api(a, 'manual', DENIED, **manual('STALE'), asDuty=duty)
        self.api(a, 'manual', **manual('STALE'), asDuty='')

    def test_revoke_and_remove_fund(self):
        login = self.account('撤权对象', both=True)
        user, other_session = login(), login()
        duty = self.grant(user)
        for actor in (user, other_session):
            self.switch(actor, duty)
        pending = self.api(self.prep, 'manual', **manual('M-REVOKE'))
        self.api(self.admin, 'duty_revoke', DENIED, fund=self.other, id=duty, reason='跨基金')
        self.api(self.admin, 'duty_revoke', id=duty, reason='代班结束')
        for actor in (user, other_session):
            self.approve(actor, pending, REVOKED, asDuty=duty)
        self.api(self.admin, 'duty_revoke', DENIED, id=duty, reason='重复撤权')
        user = login()
        self.switch(user, duty, DENIED)
        self.assertFalse(self.capacity(user, 'read')['duties'])
        new = self.grant(user)
        self.switch(user, new)
        self.api(self.admin, 'grant', uid=user.uid, role='none')
        self.approve(user, pending, REVOKED, asDuty=new)
        again = login()
        self.api(again, 'state', DENIED)
        self.capacity(again, 'read', fund=self.other)
        self.grant(again, allowed=DENIED)
        self.api(self.admin, 'grant', uid=user.uid, role='read')
        self.switch(login(), new, DENIED)
        self.assertFalse(self.row(pending)['endorsedBy'])
        self.approve(self.rev, pending)
        self.assertEqual(self.ledger()['postedCount'], 0)

    def test_admin_bystanders_and_cross_fund_targets(self):
        reader = self.account('旁观者')()
        outsider = self.account('乙基金复核', 'review', only_other=True)()
        ir = self.account('分发岗', 'ir')()
        peer = self.account('其他经办', 'prepare')()
        duty = self.grant(reader, role='ir', scope='delivery')
        self.grant(outsider, allowed=DENIED)
        for user in (reader, ir, self.rev, self.prep):
            with self.subTest(actor=self.labels[user]):
                self.api(user, 'team_admin', DENIED)
                self.api(user, 'team_limit', DENIED, threshold='1', reason='越权')
                self.api(user, 'duty_revoke', DENIED, id=duty, reason='越权')
                self.api(user, 'duty_grant', DENIED, uid=user.uid, role='review',
                         scope='all', start=self.date(), end=self.date(), limit='', reason='越权')
        self.threshold('10')
        item = self.api(self.prep, 'manual', **manual('M-PRIVATE'))
        r = self.row(item)
        for actor in (reader, ir, outsider, self.admin):
            with self.subTest(actor=self.labels[actor]):
                self.api(actor, 'team_queue', DENIED)
                self.api(actor, 'manual', DENIED, **manual('INVALID'))
                self.assign(actor, r, self.rev, DENIED)
                self.endorse(actor, r, DENIED)
                self.approve(actor, item, DENIED)
        self.assign(peer, r, self.rev, DENIED)
        for target in (ir, outsider, self.prep, reader):
            self.assign(self.prep, r, target, DENIED)
        self.assertEqual(self.row(item), r)
        self.assign(self.prep, r, self.rev)
        admin = self.api(self.admin, 'team_admin')
        self.assertEqual(admin['threshold'], 1000)
        self.assertEqual(len(admin['assignments']), 1)
        self.assertEqual(admin['assignments'][0]['assigned'], self.rev.uid)
        self.assertFalse({'items', 'ledger', 'balances', 'rows', 'packets'} & admin.keys())
        self.assertFalse({'number', 'amount', 'payload', 'lines', 'memo'} &
                         admin['assignments'][0].keys())
        self.assertNotIn(item['number'], json.dumps(admin))
        self.switch(reader, duty)
        self.capacity(reader, 'read', 'ir', duty, 'delivery')
        self.api(reader, 'ledger', DENIED, month=MONTH)
        self.api(reader, 'team_queue', DENIED)
        self.approve(reader, item, DENIED)
        self.assertEqual(self.ledger()['postedCount'], 0)

    def test_scope_applies_to_writes_while_base_is_unchanged(self):
        user = self.account('临时经办')()
        investor = self.grant(user, 'prepare', 'investor')
        ledger = self.grant(user, 'prepare', 'ledger')
        self.switch(user, investor)
        contract = self.api(user, 'interest', **interest('A07-LP'), asDuty=investor)
        self.api(user, 'manual', DENIED, **manual('M-SCOPE'), asDuty=investor)
        self.switch(user, ledger)
        self.api(user, 'interest', DENIED, **interest('A07-LP2'), asDuty=ledger)
        self.api(user, 'void', DENIED, **ref(contract), note='错域撤回')
        item = self.api(user, 'manual', **manual('M-SCOPE'), asDuty=ledger)
        self.assertEqual(list(self.queue(user)), ['action/' + item['id']])
        reviewer = self.account('专项复核')()
        delegated = self.grant(reviewer, scope='investor')
        self.switch(reviewer, delegated)
        self.approve(reviewer, item, DENIED)
        self.assign(self.prep, self.row(item), reviewer, DENIED)
        self.approve(reviewer, contract, asDuty=delegated)
        approved = self.approve(self.rev, item)
        self.post(reviewer, approved, DENIED)
        self.post(self.rev, approved)
        self.assertEqual(self.ledger()['postedCount'], 1)
        self.switch(user, '')
        self.api(user, 'manual', DENIED, **manual('BASE-READ'))

    def test_creator_cannot_review_own_work_after_permanent_regrant(self):
        login = self.account('换岗本人', 'prepare')
        maker = login()
        second = self.account('第二复核', 'review')()
        self.threshold()
        item = self.api(maker, 'manual', **manual('REGRANT'))
        duty = self.grant(maker, scope='all')
        self.switch(maker, duty)
        self.capacity(maker, 'prepare', 'review', duty)
        self.api(self.admin, 'grant', uid=maker.uid, role='review')
        permanent = login()
        self.capacity(permanent, 'review')
        self.switch(permanent, duty, DENIED)
        row = self.row(item)
        self.assign(permanent, row, permanent, DENIED)
        self.endorse(permanent, row, DENIED)
        self.endorse(self.rev, row)
        self.approve(permanent, item, DENIED)
        self.approve(permanent, item, DENIED, accept=False)
        approved = self.approve(second, item)
        self.post(permanent, approved, DENIED)
        self.post(self.rev, approved)
        self.assertEqual(self.ledger()['postedCount'], 1)

    def test_temporary_reviewer_cannot_review_own_work(self):
        self.threshold()
        item = self.api(self.prep, 'manual', **manual('M-SELF'))
        duty = self.grant(self.prep)
        self.switch(self.prep, duty)
        row = self.row(item)
        self.endorse(self.prep, row, DENIED, asDuty=duty)
        self.assign(self.prep, row, self.prep, DENIED)
        self.endorse(self.rev, row)
        self.approve(self.prep, item, DENIED, asDuty=duty)
        approved = self.approve(self.account('独立终审', 'review')(), item)
        self.post(self.prep, approved, DENIED, asDuty=duty)
        self.assertEqual(self.ledger()['postedCount'], 0)
        self.post(self.rev, approved)
        self.assertFalse(self.queue())

    def test_threshold_exact_cent_and_disable(self):
        second = self.account('终审', 'review')()
        for invalid in ('0', '-1', '0.001', 100, True):
            with self.subTest(value=invalid):
                self.threshold(invalid, allowed=DENIED)
        self.threshold('100.00')
        self.assertEqual(self.api(self.admin, 'team_admin')['threshold'], 10000)
        self.assertIsNone(self.api(self.admin, 'team_admin', fund=self.other)['threshold'])
        for amount, cents, required in [('99.99', 9999, False), ('100', 10000, True),
                                         ('100.01', 10001, True)]:
            with self.subTest(amount=amount):
                item = self.api(self.prep, 'manual', **manual('M-' + str(cents), amount))
                row = self.row(item)
                self.assertEqual(row['amount'], cents)
                self.assertIs(row['required'], required)
                self.trace(amount=cents, required=row['required'])
                if required:
                    self.approve(second, item, DENIED)
                    self.endorse(self.rev, row)
                    self.approve(self.rev, item, DENIED)
                    self.endorse(second, self.row(item), DENIED)
                else:
                    self.endorse(self.rev, row, DENIED)
                approved = self.approve(second, item)
                ready = self.row(approved)
                self.assertFalse(ready['required'])
                self.assertFalse(ready['assigned'])
                self.post(second, approved)
                self.post(self.rev, approved, DENIED)
                self.assertNotIn(row['key'], self.queue())
        self.threshold('')
        self.assertIsNone(self.api(self.admin, 'team_admin')['threshold'])
        item = self.api(self.prep, 'manual', **manual('M-OFF', '200'))
        self.assertFalse(self.row(item)['required'])
        self.post(self.rev, self.approve(self.rev, item))
        ledger = self.ledger()
        self.assertEqual((ledger['postedCount'], ledger['debit'], ledger['credit']), (4, 50000, 50000))
        self.trace(postings=ledger['postedCount'], debit=ledger['debit'], credit=ledger['credit'])

    def test_limit_on_endorse_approval_post_and_unrestricted_base(self):
        user = self.account('限定复核', 'review')()
        self.threshold()
        duty = self.grant(user, limit='100.00')
        self.switch(user, duty)
        self.assertEqual(self.capacity(user, 'review', 'review', duty, 'ledger')['limit'], 10000)
        ok = self.api(self.prep, 'manual', **manual('M-EXACT'))
        over = self.api(self.prep, 'manual', **manual('M-OVER', '100.01'))
        self.endorse(self.rev, self.row(ok))
        self.post(user, self.approve(user, ok, asDuty=duty), asDuty=duty)
        self.endorse(user, self.row(over), DENIED, asDuty=duty)
        self.endorse(self.rev, self.row(over))
        self.approve(user, over, DENIED, asDuty=duty)
        self.switch(user, '')
        approved = self.approve(user, over, asDuty='')
        self.switch(user, duty)
        self.post(user, approved, DENIED, asDuty=duty)
        self.assertEqual(self.ledger()['postedCount'], 1)
        self.switch(user, '')
        self.post(user, approved, asDuty='')
        self.assertEqual(self.ledger()['debit'], 20001)

    def test_return_resubmit_and_policy_change_invalidate_endorsements(self):
        other = self.account('另一复核', 'review')()
        self.threshold()
        item = self.api(self.prep, 'manual', **manual('M-REWORK'))
        returned = self.approve(self.rev, item, accept=False)
        self.assertEqual(returned['status'], 'returned')
        self.assertFalse(self.queue())
        revision = self.api(self.prep, 'resubmit', **ref(returned))
        self.endorse(self.rev, self.row(revision))
        stale = self.row(revision)
        returned = self.approve(other, revision, accept=False)
        current = self.api(self.prep, 'resubmit', **ref(returned))
        row = self.row(current)
        self.assertEqual(current['version'], 5)
        self.assertFalse(row['endorsedBy'])
        self.endorse(other, stale, DENIED)
        self.approve(other, current, DENIED)
        self.endorse(self.rev, row)
        old = self.row(current)
        self.threshold('99')
        self.assertFalse(self.row(current)['endorsedBy'])
        self.assign(self.prep, old, other, DENIED)
        self.approve(other, current, DENIED)
        self.endorse(self.rev, self.row(current))
        self.post(other, self.approve(other, current))
        self.assertEqual(self.ledger()['postedCount'], 1)

    def test_one_identity_two_sessions_and_revoked_endorsement(self):
        login = self.account('初审代岗')
        a, b = login(), login()
        first = self.grant(a)
        other = self.grant(b, scope='all')
        self.switch(a, first)
        self.switch(b, other)
        self.threshold()
        item = self.api(self.prep, 'manual', **manual('M-SAME'))
        self.endorse(a, self.row(item), asDuty=first)
        old = self.row(item)
        self.assertEqual(old['endorsedBy'], a.uid)
        self.approve(b, item, DENIED, asDuty=other)
        self.assign(self.prep, old, b, DENIED)
        self.api(self.admin, 'duty_revoke', id=first, reason='撤销原初审资格')
        row = self.row(item)
        self.assertFalse(row['endorsedBy'])
        self.assertNotEqual(old['stamp'], row['stamp'])
        self.approve(self.rev, item, DENIED)
        self.endorse(b, row, asDuty=other)
        self.post(self.rev, self.approve(self.rev, item))
        self.assertFalse(self.queue())

    def race(self, actors, attempt, label):
        ready = Barrier(len(actors), timeout=12)

        def submit(actor):
            ready.wait()
            response = attempt(actor, (200, *DENIED))
            return 200 if isinstance(response, dict) else response

        with ThreadPoolExecutor(max_workers=len(actors)) as workers:
            results = list(workers.map(submit, actors))
        self.trace(race=label, status=results)
        self.assertEqual(results.count(200), 1, (label, results))
        return actors[results.index(200)]

    def test_simultaneous_claim_endorse_review_and_post(self):
        second = self.account('复核乙', 'review')()
        actors = [self.rev, second]
        self.threshold()
        item = self.api(self.prep, 'manual', **manual('M-RACE'))
        before = self.row(item)
        winner = self.race(actors, lambda a, allowed: self.assign(a, before, a, allowed), '并发认领')
        loser = next(a for a in actors if a != winner)
        current = self.row(item)
        self.assertEqual(current['assigned'], winner.uid)
        self.assertNotEqual(before['stamp'], current['stamp'])
        self.assign(self.prep, before, loser, DENIED)
        self.assign(winner, current)
        unassigned = self.row(item)
        self.assertFalse(unassigned['assigned'])
        self.assertNotEqual(unassigned['stamp'], before['stamp'])
        self.assign(loser, before, loser, DENIED)
        first = self.race(actors, lambda a, allowed: self.endorse(a, unassigned, allowed), '并发初审')
        self.assertEqual(self.row(item)['endorsedBy'], first.uid)
        self.approve(first, item, DENIED)
        third = self.account('复核丙', 'review')()
        finalists = [next(a for a in actors if a != first), third]
        final = self.race(finalists, lambda a, allowed: self.approve(a, item, allowed), '并发终审')
        approved = next(x for x in self.api(self.prep, 'state')['items'] if x['id'] == item['id'])
        self.assertEqual((approved['status'], approved['reviewer'], approved['version']),
                         ('approved', final.uid, 2))
        self.race(actors, lambda a, allowed: self.post(a, approved, allowed), '并发过账')
        self.assertFalse(self.queue())
        gl = self.ledger()
        self.assertEqual((gl['postedCount'], gl['debit'], gl['credit']), (1, 10000, 10000))
        self.assertEqual(gl['entries'][0]['item'], item['id'])
        history = self.api(self.prep, 'state')['history']
        for action in ('金额初审', '通过记账凭证', '总账过账'):
            self.assertEqual(sum(e['action'] == action and e['ref'] == item['number']
                                 for e in history), 1, action)
        self.assertEqual(sum(e['action'] == '工作移交' and e['ref'] == before['key']
                             for e in history), 2)
        self.trace(postings=gl['postedCount'], debit=gl['debit'], credit=gl['credit'])

    def test_handoff_admin_release_and_separate_posting_owner(self):
        second = self.account('复核乙', 'review')()
        bystander = self.account('复核丙', 'review')()
        self.threshold()
        item = self.api(self.prep, 'manual', **manual('M-HANDOFF'))
        self.assign(self.prep, self.row(item), self.rev)
        assigned = self.row(item)
        self.endorse(self.rev, assigned, DENIED)
        self.assign(bystander, assigned, bystander, DENIED)
        self.assign(self.rev, assigned, second)
        moved = self.row(item)
        self.assertEqual(moved['assigned'], second.uid)
        self.assign(self.rev, moved, self.rev, DENIED)
        self.endorse(self.rev, moved)
        self.approve(bystander, item, DENIED)
        self.approve(bystander, item, DENIED, accept=False)
        approved = self.approve(second, item)
        ready = self.row(approved)
        self.assertFalse(ready['assigned'])
        self.assertFalse(ready['endorsedBy'])
        self.assign(self.prep, moved, self.rev, DENIED)
        self.assign(self.prep, ready, bystander)
        self.post(second, approved, DENIED)
        admin_row, = self.api(self.admin, 'team_admin')['assignments']
        self.assertEqual(stamp(admin_row), stamp(self.row(approved)))
        self.assign(self.admin, admin_row, second, DENIED)
        self.assign(self.admin, admin_row)
        self.assign(self.admin, admin_row, None, DENIED)
        self.assertFalse(self.api(self.admin, 'team_admin')['assignments'])
        self.assign(self.prep, self.row(approved), self.rev)
        self.post(bystander, approved, DENIED)
        self.assertEqual(self.ledger()['postedCount'], 0)
        self.post(self.rev, approved)
        self.assertFalse(self.api(self.admin, 'team_admin')['assignments'])
        entry, = self.ledger()['entries']
        self.assertEqual((entry['maker'], entry['reviewer'], entry['operator']), ('经办01', '复核乙', '复核02'))
        self.trace(maker=entry['maker'], reviewer=entry['reviewer'], operator=entry['operator'])

    def test_ineligible_assignment_revocation_and_audit_visibility(self):
        temp = self.account('专项代岗')()
        observer = self.account('双基金观察', both=True)()
        limited = self.grant(temp, limit='99.99')
        item = self.api(self.prep, 'manual', **manual('M-AUDIT'))
        self.assign(self.prep, self.row(item), temp, DENIED)
        self.api(self.admin, 'duty_revoke', id=limited, reason='原额度不足')
        eligible = self.grant(temp, limit='100')
        self.switch(temp, eligible)
        self.assign(self.prep, self.row(item), temp)
        self.approve(self.rev, item, DENIED)
        self.api(self.admin, 'duty_revoke', id=eligible, reason='撤销待办代班')
        self.approve(temp, item, REVOKED, asDuty=eligible)
        self.assign(self.prep, self.row(item), temp, DENIED)
        self.assign(self.prep, self.row(item), self.rev)
        self.post(self.rev, self.approve(self.rev, item))
        self.threshold('120')
        history = self.api(observer, 'state')['history']
        sibling = self.api(observer, 'state', fund=self.other)['history']
        self.assertTrue(set(e['seq'] for e in history).isdisjoint(e['seq'] for e in sibling))
        expected = [
            ('admin', '新增临时授权', eligible, '合成代班'),
            ('专项代岗', '切换工作角色', eligible, ''),
            ('admin', '撤销临时授权', eligible, '撤销待办代班'),
            ('admin', '审批门槛调整', '120', '合成门槛'),
            ('复核02', '总账过账', item['number'], 'JE-000001')]
        for actor, action, reference, note in expected:
            matches = [e for e in history if (e['actor'], e['action'], e['ref']) == (actor, action, reference)]
            self.assertEqual(len(matches), 1, action)
            self.assertIn(note, matches[0]['note'])
        transfers = [e for e in history if e['action'] == '工作移交' and e['ref'] == 'action/' + item['id']]
        self.assertEqual(len(transfers), 2)
        self.assertTrue(all(e['actor'] == '经办01' and '合成移交' in e['note'] for e in transfers))
        self.trace(events=[e['action'] for e in history], sibling_events=[e['action'] for e in sibling])

    def op(self, kind, number, day=END, *, settle=False, **fields):
        data = dict(type=kind, number=number, day=day, ref='合成业务依据', **fields)
        sig = self.api(self.prep, 'op_preview', data=data)['signature']
        item = self.api(self.prep, 'op_submit', data=data, signature=sig)
        if settle:
            item = self.approve(self.rev, item)
            if item['payload']['lines']:
                self.post(self.rev, item)
        return item

    def test_payment_dual_approval_limit_and_asof(self):
        opening = self.api(self.prep, 'manual', **manual('OPEN', '1000', '2026-01-01', '银行存款', '期初权益'))
        self.post(self.rev, self.approve(self.rev, opening))
        plan = self.op('plan', 'PLAN', '2026-01-01', settle=True, name='合成服务费', vendor='虚构公司',
                       start='2026-01-01', end=END, frequency='month', method='fixed', amount='240')
        self.op('accrue', 'ACCRUE', settle=True, plan=plan['id'], period=END)
        invoice = self.op('invoice', 'INVOICE', '2026-02-01', settle=True, plan=plan['id'], amount='240')
        self.threshold('120.01')
        pay = self.op('pay', 'PAY', '2026-02-02', invoice=invoice['id'], bank='A07-BANK', amount='120.01')
        before = self.api(self.prep, 'ops', asof='2026-02-01')
        self.assertEqual((before['cash'], before['feesDue']), (100000, 24000))
        row = self.row(pay)
        self.assertEqual((row['amount'], row['required']), (12001, True))
        reviewer = self.account('运营复核')()
        small = self.grant(reviewer, scope='operations', limit='120')
        enough = self.grant(reviewer, scope='operations', limit='120.01')
        ledger = self.grant(reviewer, scope='ledger')
        own = self.grant(self.prep, scope='operations')
        self.switch(self.prep, own)
        self.endorse(self.prep, row, DENIED)
        self.switch(reviewer, small)
        self.endorse(reviewer, row, DENIED)
        self.switch(reviewer, ledger)
        self.endorse(reviewer, row, DENIED)
        self.approve(self.rev, pay, DENIED)
        self.endorse(self.rev, row)
        self.approve(self.rev, pay, DENIED)
        self.approve(self.prep, pay, DENIED, asDuty=own)
        self.approve(reviewer, pay, DENIED, asDuty=ledger)
        self.switch(reviewer, small)
        self.approve(reviewer, pay, DENIED, asDuty=small)
        self.switch(reviewer, enough)
        approved = self.approve(reviewer, pay, asDuty=enough)
        self.post(self.prep, approved, DENIED, asDuty=own)
        self.switch(self.prep, '')
        self.switch(reviewer, small)
        self.post(reviewer, approved, DENIED, asDuty=small)
        self.switch(reviewer, ledger)
        self.post(reviewer, approved, DENIED)
        self.assertEqual(self.api(self.prep, 'ops', asof='2026-02-02')['cash'], before['cash'])
        self.assign(self.prep, self.row(approved), reviewer)
        self.post(self.rev, approved, DENIED)
        self.switch(reviewer, enough)
        self.post(reviewer, approved, asDuty=enough)
        self.post(reviewer, approved, DENIED)
        self.assertFalse(self.queue())
        for asof, cash, payable in [('2026-02-01', 100000, 24000), ('2026-02-02', 87999, 11999)]:
            s = self.api(self.prep, 'ops', asof=asof)
            self.assertEqual((s['cash'], s['feesDue'], s['invoices'][0]['remaining']),
                             (cash, payable, payable))
            self.trace(asof=asof, cash=s['cash'], payable=s['feesDue'])
        feb = self.ledger('2026-02')
        self.assertEqual(feb['postedCount'], 4)
        self.assertEqual([e['source'] for e in feb['entries']], ['INVOICE', 'PAY'])
        balances = {a['name']: a['closing'] for a in feb['accounts']}
        self.assertEqual((balances['银行存款'], balances['应付费用']), (87999, -11999))

    def test_rate_without_amount_needs_only_independent_review(self):
        contract = self.api(self.prep, 'interest', **interest('RATE-LP'))
        self.approve(self.rev, contract)
        self.threshold('0.01')
        fee = self.op('fee_rule', 'RATE', interest=contract['id'], rate='1.5')
        row = self.row(fee)
        self.assertEqual((row['amount'], row['required']), (0, False))
        self.endorse(self.rev, row, DENIED)
        duty = self.grant(self.prep, scope='investor')
        self.switch(self.prep, duty)
        self.approve(self.prep, fee, DENIED, asDuty=duty)
        self.approve(self.rev, fee)
        self.assertFalse(self.queue(self.rev))

    def je_pair(self):
        # Two independent USD 10.00 manual vouchers at 7.00, each CNY 70.00.
        mapping = {'1101': '银行存款', '6101': '利息收入'}
        data = self.api(self.prep, 'je_workspace', action='read')
        stores = data['stores']
        stores['books'].append(dict(id='b1', name='QA', created_at='2026-01-01T00:00:00Z'))
        stores['coa'].extend(dict(id=i, book_id='b1', entity='QA', code=code, name=name)
                             for i, (code, name) in enumerate(mapping.items(), 1))
        data.pop('_book_locks')
        self.api(self.prep, 'je_workspace', action='write', candidate=data)
        for ident in (1, 2):
            data = self.api(self.prep, 'je_workspace', action='read')
            data.pop('_book_locks')
            lines = [dict(dr_cr=side, code=code, currency='USD', amount_cents=1000, usd_cents=1000)
                     for side, code in [('D', '1101'), ('C', '6101')]]
            data['stores']['vouchers'].append(dict(
                id=ident, book_id='b1', entity='QA', date=END, period=MONTH, source_ids=[],
                no=f'MJ-{MONTH}-{ident:05}', entry_mode='manual', description=f'合成分录 {ident}',
                manual_reason=f'合成依据 {ident}', lines=lines))
            self.api(self.prep, 'je_workspace', action='write', candidate=data, operation='manual_voucher')
        view = self.api(self.prep, 'je_overview')
        args = dict(revision=view['revision'], keys=[v['key'] for v in view['vouchers']],
                    rates=[dict(day=END, rate='7', source='合成汇率')], mapping=mapping)
        preview = self.api(self.prep, 'je_preview', **args)
        self.assertEqual((preview['debit'], preview['credit']), (14000, 14000))
        items = self.api(self.prep, 'je_submit', **args, signature=preview['signature'])['items']
        self.assertEqual([self.row(i)['amount'] for i in items], [7000, 7000])
        return items

    def test_je_batch_limit_and_atomicity(self):
        self.threshold('70')
        pair = self.je_pair()
        reviewer = self.account('核算代岗')()
        low = self.grant(reviewer, limit='139.99')
        high = self.grant(reviewer, limit='140')
        self.switch(reviewer, high)
        decisions = dict(records=list(map(ref, pair)), accept=True)
        self.endorse(self.rev, self.row(pair[0]))
        self.api(reviewer, 'je_review', DENIED, **decisions)
        self.approve(reviewer, pair[1], DENIED)
        self.assertEqual([self.row(i)['version'] for i in pair], [1, 1])
        self.endorse(self.rev, self.row(pair[1]))
        self.api(self.rev, 'je_review', DENIED, **decisions)
        self.switch(reviewer, low)
        self.api(reviewer, 'je_review', DENIED, **decisions, asDuty=low)
        self.assertEqual([self.row(i)['version'] for i in pair], [1, 1])
        self.switch(reviewer, high)
        self.assign(self.prep, self.row(pair[1]), reviewer)
        third = self.account('核算复核', 'review')()
        self.api(third, 'je_review', DENIED, **decisions)
        self.assertEqual([self.row(i)['version'] for i in pair], [1, 1])
        approved = self.api(reviewer, 'je_review', **decisions, asDuty=high)['items']
        self.assertEqual([(a['status'], a['version']) for a in approved], [('approved', 2)] * 2)
        records = list(map(ref, approved))
        self.switch(reviewer, low)
        self.api(reviewer, 'je_post', DENIED, records=records, asDuty=low)
        self.assertEqual(self.ledger()['postedCount'], 0)
        self.assign(self.prep, self.row(approved[1]), reviewer)
        self.api(self.rev, 'je_post', DENIED, records=records)
        self.post(self.rev, approved[1], DENIED)
        self.assertEqual(self.ledger()['postedCount'], 0)
        self.switch(reviewer, high)
        self.api(reviewer, 'je_post', records=records, asDuty=high)
        self.api(reviewer, 'je_post', DENIED, records=records, asDuty=high)
        self.assertFalse(self.queue())
        gl = self.ledger()
        self.assertEqual((gl['postedCount'], gl['debit'], gl['credit']), (2, 14000, 14000))
        self.trace(je_amounts=[7000, 7000], denied_limit=13999, approved_limit=14000,
                   postings=gl['postedCount'], debit=gl['debit'], credit=gl['credit'])

    def test_report_queue_signoff_scope_and_assignment(self):
        # A cash receipt against a liability has zero net assets and no LP allocations.
        opening = self.api(self.prep, 'manual', **manual('R-OPEN', '300', END, '银行存款', '其他应付款'))
        self.post(self.rev, self.approve(self.rev, opening))
        check = self.api(self.rev,'ledger',month=MONTH,precheck=True)
        self.assertFalse(check['warnings'])
        self.api(self.rev, 'close', month=MONTH, signature=self.ledger()['signature'],precheck=check['precheck'])
        report = self.api(self.prep, 'financials', month=MONTH)
        self.assertEqual((report['end'], report['blockers']), (END, []))
        self.threshold('0.01')
        doc = self.api(self.prep, 'financial_submit', month=MONTH, signature=report['signature'])
        row = self.row(doc, kind='report')
        self.assertEqual((row['creator'], row['amount'], row['required']), (self.prep.uid, 0, False))
        self.endorse(self.rev, row, DENIED)
        own = self.grant(self.prep, scope='reporting')
        self.switch(self.prep, own)
        self.api(self.prep, 'financial_review', DENIED, **ref(doc), accept=True, asDuty=own)
        self.switch(self.prep, '')
        actor = self.account('财报复核')()
        wrong = self.grant(actor, scope='ledger')
        self.switch(actor, wrong)
        self.assertNotIn(row['key'], self.queue(actor))
        self.api(actor, 'financial_review', DENIED, **ref(doc), accept=True)
        self.assign(self.prep, row, actor, DENIED)
        duty = self.grant(actor, scope='reporting')
        self.switch(actor, duty)
        self.assign(self.prep, row, actor)
        self.api(self.rev, 'financial_review', DENIED, **ref(doc), accept=True)
        result = self.api(actor, 'financial_review', **ref(doc), accept=True, asDuty=duty)
        self.assertEqual(result['status'], 'approved')
        self.assertFalse(self.queue())
        approved, = self.api(self.prep, 'financials', month=MONTH)['history']
        self.assertEqual((approved['id'], approved['checker']), (doc['id'], '财报复核'))
        self.trace(report_end=report['end'], checker=approved['checker'], status=approved['status'])

    def test_packet_local_pdf_independent_signoff(self):
        from openpyxl import load_workbook

        holder = self.api(self.prep, 'interest', **interest('A07-PDF'))
        self.approve(self.rev, holder)
        self.op('kyc', 'KYC-A07', '2026-01-01', settle=True, interest=holder['id'],
                category='person', identity='合成身份', signer='签字人', suitability='合成匹配',
                clearance='passed', screening='合成筛查', signed='2026-01-01', expires='2027-12-31')
        data = dict(number='CC-A07', investment='100', fee=False, quarter='2026-Q1', due=END)
        preview = self.api(self.prep, 'preview', **data)
        call = self.api(self.prep, 'capital', **data, signature=preview['signature'])
        self.approve(self.rev, call)
        cfg = dict(capital=call['id'], interest=holder['id'], cutoff='')
        book = load_workbook(io.BytesIO(self.api(self.prep, 'sheet', **cfg)))
        blob = io.BytesIO()
        try:
            rows = {r[0].value: r[3] for r in book['AFS_Output'].iter_rows(min_row=6)}
            rows['EMAIL'].value = 'synthetic@example.invalid'
            book.save(blob)
        finally:
            book.close()
        self.threshold('0.01')
        packet = self.api(self.prep, 'assemble', **cfg, excel=base64.b64encode(blob.getvalue()).decode())
        pdf = self.api(self.prep, 'convert', id=packet['id'], engine='local')
        sign = dict(id=packet['id'], hash=pdf['hash'], accept=True)
        r = self.row(packet, kind='packet')
        self.assertEqual((r['creator'], r['required'], r['amount']), (self.prep.uid, False, 0))
        self.endorse(self.rev, r, DENIED)
        own = self.grant(self.prep, scope='delivery')
        self.switch(self.prep, own)
        self.api(self.prep, 'sign', DENIED, **sign, asDuty=own)
        self.switch(self.prep, '')
        reviewer = self.account('定稿复核')()
        self.switch(reviewer, self.grant(reviewer, scope='reporting'))
        self.api(reviewer, 'sign', DENIED, **sign)
        self.assign(self.prep, r, reviewer, DENIED)
        delegated = self.grant(reviewer, scope='delivery')
        self.switch(reviewer, delegated)
        self.assign(self.prep, r, reviewer)
        self.api(self.rev, 'sign', DENIED, **sign)
        self.api(reviewer, 'sign', DENIED, **dict(sign, hash='wrong'))
        signed = self.api(reviewer, 'sign', **sign, asDuty=delegated)
        self.assertEqual(signed['status'], 'approved')
        self.assertNotIn(r['key'], self.queue())
        ir = self.account('核准件查阅', 'ir')()
        content = self.api(ir, 'artifact', id=packet['id'], format='pdf')
        self.assertTrue(content.startswith(b'%PDF'))
        self.assertEqual(hashlib.sha256(content).hexdigest(), pdf['hash'])
        self.trace(local_pdf=True, hash_verified=True, status=signed['status'])


class TestShanghaiDay07(TeamCase):
    """Only the isolated child's team clock is synthetic. No OS clock or database edits."""

    def start(self):
        self.clock = self.root.parent / 'utc.txt'
        self.set_utc('2026-12-31T15:59:59+00:00')
        # Keep the application timezone conversion, routing, transactions and sessions.
        # The clock's naive reading is UTC, so forgetting the Shanghai offset fails.
        code = """
import sys
from datetime import datetime
from pathlib import Path
sys.path.append(str(Path.cwd() / 'app'))
import launch, team
clock = Path(sys.argv.pop(1))
class SyntheticClock(datetime):
    @classmethod
    def now(cls, tz=None):
        dt = datetime.fromisoformat(clock.read_text(encoding='ascii'))
        return dt.astimezone(tz) if tz else dt.replace(tzinfo=None)
team.datetime = SyntheticClock
raise SystemExit(launch.main())
"""
        proc = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', code,
                                 str(self.clock), '--data', str(self.root), '--headless'],
                                stdout=subprocess.PIPE, encoding='utf-8', cwd=test_http.ROOT)
        self.addCleanup(self.stop, proc)
        address = proc.stdout.readline().strip()
        self.assertTrue(address.startswith('http://127.0.0.1:'), '合成服务未启动')
        self.url, _, self.key = address.partition('#')
        self.url = self.url.rstrip('/')
        self.admin = test_http.Client(self.url)

    def set_utc(self, instant):
        self.clock.write_text(instant, encoding='ascii')
        self.trace(utc=instant, shanghai=datetime.fromisoformat(instant).astimezone(SHANGHAI).isoformat())

    def test_active_session_expires_at_shanghai_midnight(self):
        user = self.account('跨日复核')()
        day = '2027-01-01'
        duty = self.grant(user, start=day, end=day)
        tomorrow = self.grant(user, start='2027-01-02', end='2027-01-02')
        self.switch(user, duty, DENIED)
        self.set_utc('2026-12-31T16:00:00+00:00')
        self.switch(user, duty)
        self.capacity(user, 'read', 'review', duty, 'ledger')
        item = self.api(self.prep, 'manual', **manual('M-CUTOFF'))
        ready = self.approve(user, item, asDuty=duty)
        self.threshold()
        pending = self.api(self.prep, 'manual', **manual('M-NEXT'))
        self.set_utc('2027-01-01T15:59:59+00:00')
        self.switch(user, tomorrow, DENIED)
        self.endorse(user, self.row(pending), asDuty=duty)
        before = self.row(pending)
        self.assertEqual(before['endorsedBy'], user.uid)
        self.set_utc('2027-01-01T16:00:00+00:00')
        self.post(user, ready, DENIED, asDuty=duty)
        self.assertEqual(self.ledger()['postedCount'], 0)
        self.assertFalse(self.row(pending)['endorsedBy'])
        self.approve(self.rev, pending, DENIED)
        self.assign(self.prep, before, self.rev, DENIED)
        active = self.capacity(user, 'read')['duties']
        self.assertEqual([d['id'] for d in active], [tomorrow])
        self.switch(user, duty, DENIED)
        self.switch(user, tomorrow)
        self.post(user, ready, DENIED, asDuty=duty)
        self.post(user, ready, asDuty=tomorrow)
        self.endorse(user, self.row(pending), asDuty=tomorrow)
        self.post(self.rev, self.approve(self.rev, pending))
        self.assertEqual(self.ledger()['postedCount'], 2)
        self.assertFalse(self.queue())
