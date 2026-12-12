"""Synthetic JE inputs for bank_ui08.cjs and an independent opening/reversal check.

The CLI can initialise only a new demo subdirectory of this test's own run.
The bundled interpreter resolves app modules from the selected build.
"""
from contextlib import closing
from pathlib import Path
import sys
import unittest

import business
import core
import demo
import je_workspace


BOOK = 'FX08'
DAY = '2026-07-31'
NAME = 'B08 Native'
QA = Path(__file__).resolve().parents[1] / '.qa' / 'bank-ui08'


def seed(db):
    core.init(db)
    demo.setup(db)
    admin = core.one(db, 'select id,admin from users where admin=1')
    db.execute('begin immediate')
    fund = business.admin(db, admin, dict(name=NAME), 'fund')['id']
    users = {}
    for name, role in [('经办01', 'prepare'), ('复核02', 'review'), ('只读04', 'read'), ('分发03', 'ir')]:
        user = core.one(db, 'select id,name,admin from users where name=?', name)
        business.admin(db, admin, dict(uid=user['id'], fund=fund, role=role), 'grant')
        users[role] = dict(user)
    doc, control = je_workspace.load(db, fund)
    doc['_rev'] = 1
    stores = doc['stores']
    stores['books'] = [dict(id=BOOK, name='B08 Treasury', period_kind='month')]
    stores['coa'] = [dict(book_id=BOOK, code=k, name=n) for k, n in
                     [('100', '银行存款'), ('300', '期初权益'), ('601', '利息收入')]]
    tb = dict(date=DAY, status='verified', rows=[dict(code='100', cents=1000), dict(code='300', cents=-1000)])
    stores['meta'] = [dict(id=1, book_id=BOOK, key='historical_opening_tb', value=tb)]
    for i, (ccy, usd) in enumerate([('USD', 1000), ('HKD', 130)], 1):
        lines = [dict(code=code, dr_cr=side, currency=ccy, amount_cents=1000, usd_cents=usd)
                 for code, side in [('100', 'D'), ('601', 'C')]]
        stores['vouchers'].append(dict(id=i, no='B08-' + ccy, book_id=BOOK, date='2026-08-03', lines=lines))
    je_workspace.save(db, fund, users['prepare']['id'], doc, control, 'Synthetic opening and original JE only')
    db.commit()
    return fund, users


def fresh_demo(raw):
    folder = Path(raw).resolve()
    if folder.parent.parent != QA.resolve() or not folder.parent.name.startswith('run-') or folder.name != 'demo':
        raise ValueError('Expected .qa/bank-ui08/run-*/demo')
    folder.mkdir(exist_ok=False)
    with closing(core.connect(folder / 'training.sqlite')) as db:
        seed(db)


class BankOpeningRoles(unittest.TestCase):
    def setUp(self):
        self.db = core.connect(':memory:')
        self.addCleanup(self.db.close)
        self.fund, self.users = seed(self.db)

    def request(self, role, operation, **params):
        user = self.users[role]
        with self.db:
            self.db.execute('begin immediate')
            return business.dispatch(self.db, user, operation, dict(fund=self.fund, asUser=user['id'], asDuty='', **params))

    def approve(self, item):
        approved = self.request('review', 'decision', id=item['id'], version=1, accept=True)
        self.request('review', 'post', id=item['id'], version=approved['version'])

    def test_approved_opening_and_reversal_excluded_from_turnover(self):
        key = dict(kind='opening', day=DAY, book=BOOK)
        state = self.request('prepare', 'basis_state', **key)
        self.assertEqual(state['issues'], [])
        rows = [dict(code='100', account='银行存款', currency='USD', native='10', usd='10', cny='70'),
                dict(code='300', account='期初权益', currency='USD', native='-10', usd='-10', cny='-70')]
        args = dict(key, signature=state['signature'], number='OPEN', source='Synthetic TB', rows=rows, holdings=[])
        trial = self.request('prepare', 'basis_preview', **args)
        opening = self.request('prepare', 'basis_submit', previewSignature=trial['signature'], **args)

        def balances():
            a = self.request('read', 'bank_overview', month='2026-07')['accounts']
            return [(x['currency'], x['opening'], x['closing'], x['count']) for x in a]

        self.assertEqual(balances(), [])
        self.approve(opening)
        self.assertEqual(balances(), [('USD', 1000, 1000, 0)])
        reversal = self.request('prepare', 'reverse', original=opening['id'], day=DAY, memo='Test reversal', number='UNDO')
        self.assertEqual(balances(), [('USD', 1000, 1000, 0)])
        self.approve(reversal)
        self.assertTrue(all(op == end == count == 0 for _, op, end, count in balances()))
        with self.assertRaises(core.Error) as denied:
            self.request('ir', 'bank_overview', month='2026-07')
        self.assertEqual(denied.exception.status, 403)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--fresh-demo':
        fresh_demo(sys.argv[2])
    else:
        unittest.main()
