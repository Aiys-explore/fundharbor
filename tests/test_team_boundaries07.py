"""Regression tests for revoked sign-offs, amount caps and assigned approvers."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path.cwd() / 'tests'))
import test_team07 as t

setUpModule = t.setUpModule
OBSERVE = (200, *t.DENIED)
STRICT = True

class Boundaries(t.TeamCase):
    op = t.TestTeam07.op

    def observed(self, name, result, **fields):
        status = 200 if isinstance(result, dict) else result
        self.trace(boundary=name, http=status, **fields)

    def test_server_uses_session_scope_for_overview(self):
        member = self.account('授权范围核验')()
        manual = self.api(self.prep, 'manual', **t.manual('SCOPE-ONLY-GL'))
        for role in ('prepare', 'review'):
            for scope in ('delivery', 'reporting', 'operations', 'investor', 'ledger'):
                duty = self.grant(member, role, scope)
                self.switch(member, duty)
                state = self.api(member, 'state', scope='all')
                self.assertEqual(state['scope'],scope)
                self.assertEqual(manual['id'] in [a['id'] for a in state['items']],scope=='ledger')
                self.assertFalse(any(r['ref']=='SCOPE-ONLY-GL' for r in state['history']))
                if scope!='ledger':
                    self.api(member, 'ledger', (403,), month=t.END[:7], scope='all')
                if scope in ('delivery','reporting'):
                    self.api(member, 'ops', (403,), asof=t.END, scope='all')
        self.switch(member,'')
        self.assertTrue(any(a['id']==manual['id'] for a in self.api(member,'state')['items']))

    def test_restore_base_reviewer(self):
        first = self.account('基础初审岗', 'review')()
        self.threshold()
        item = self.api(self.prep, 'manual', **t.manual('RESTORE'))
        self.endorse(first, self.row(item))
        old = self.row(item)
        self.assertEqual(old['endorsedBy'], first.uid)
        self.api(self.admin, 'grant', uid=first.uid, role='none')
        self.assertFalse(self.row(item)['endorsedBy'])
        denied = self.approve(self.rev, item, t.DENIED)
        self.api(self.admin, 'grant', uid=first.uid, role='review')
        current = self.row(item)
        old_result = self.assign(self.prep, old, self.rev, OBSERVE)
        final = self.approve(self.rev, item, OBSERVE)
        self.observed('撤掉基础权限再授予后直接终审', final, removed_http=denied,
                      endorsement_restored=current['endorsedBy'] == first.uid,
                      old_stamp_http=200 if isinstance(old_result, dict) else old_result,
                      old_stamp_restored=old['stamp'] == current['stamp'])
        if STRICT:
            self.assertEqual((bool(current['endorsedBy']), current['stamp'] == old['stamp'],
                              isinstance(old_result, dict), isinstance(final, dict)),
                             (False, False, False, False), '重新授权不得恢复旧初审、旧 stamp 或允许直接终审')

    def test_limited_reviewer_dispatch(self):
        low = self.account('限额代岗')()
        duty = self.grant(low, limit='99.99')
        self.switch(low, duty)
        item = self.api(self.prep, 'manual', **t.manual('LIMIT', '100'))
        self.assertEqual(self.row(item)['amount'], 10000)
        blocked = self.approve(low, item, t.DENIED)
        result = self.assign(low, self.row(item), self.rev, OBSERVE, asDuty=duty)
        self.observed('限额低于单据金额者将未指派单据转给他人', result, review_http=blocked,
                      assigned=self.row(item)['assigned'] == self.rev.uid)
        if STRICT:
            self.assertFalse(self.row(item)['assigned'], '不能复核该金额的旁观复核岗不得代派工')

    def test_return_assigned_operation(self):
        other = self.account('运营代岗')()
        for num, (assigned, limit) in enumerate([(True, '99.99'), (False, '99.99'),
                                                 (True, '100'), (False, '100')], 1):
            plan = self.op('plan', f'PLAN-{num}', '2026-01-01', settle=True, name=f'合成费{num}',
                           vendor='合成服务商', start='2026-01-01', end=t.END, frequency='month',
                           method='fixed', amount='100')
            op = self.op('accrue', f'ACCRUE-{num}', plan=plan['id'], period=t.END)
            approved = self.approve(self.rev, op)
            self.assertEqual(self.row(approved)['amount'], 10000)
            if assigned:
                self.assign(self.prep, self.row(approved), self.rev)
            self.switch(other, self.grant(other, scope='operations', limit=limit))
            blocked = self.post(other, approved, t.DENIED) if assigned or limit == '99.99' else None
            result = self.api(other, 'op_return', OBSERVE, **t.ref(approved), note='合成退回')
            state = self.api(self.prep, 'ops', asof=t.END)
            current = next(r for r in state['records'] if r['id'] == op['id'])
            self.observed('退回已审未过账运营单', result, assigned_to_other=assigned, limit=limit,
                          post_http=blocked, status_seen=current['status'],
                          queued='action/' + op['id'] in self.queue())
            self.assertEqual(self.ledger()['postedCount'], 0)
            if STRICT:
                with self.subTest(assigned_to_other=assigned, limit=limit):
                    expected = 'approved' if assigned or limit == '99.99' else 'returned'
                    self.assertEqual(current['status'], expected, '退回须符合该单据的复核与派工条件')


if __name__ == '__main__':
    unittest.main(verbosity=2)
