"""Only synthetic postings and in-memory statements. Run with runtime/python.exe -B."""
import base64
import io
import sqlite3
import unittest

from openpyxl import load_workbook

import core
import team
import bank_match


MONTH = '2026-06'
DAY = MONTH + '-03'
CASH = '银行存款'


class BankTest(unittest.TestCase):
    def setUp(self):
        self.db = core.connect(':memory:')
        self.addCleanup(self.db.close)
        core.init(self.db)
        self.db.executemany('insert into funds values(?,?)', [('F', 'Synthetic'), ('G', 'Other')])
        self.roles = dict(m='prepare', r='review', s='review', q='read', i='ir', a='admin')
        for who, role in self.roles.items():
            self.db.execute('insert into users(id,name,admin) values(?,?,?)', (who, 'Test-' + who, who == 'a'))
            if who != 'a':
                self.db.execute('insert into grants values(?,?,?)', (who, 'F', role))
        bank_match.install(self.db)

    def call(self, path, p=None, who='m', *, role=None, fund='F', db=None):
        u = dict(id=who, admin=who == 'a')
        data = dict(fund=fund, asUser=who, asDuty='')
        data.update(p or {})
        return bank_match.handle(db or self.db, u, role or self.roles[who], fund, 'bank_' + path, data)

    def reject(self, code, *args, **kwargs):
        with self.assertRaises(core.Error) as failure:
            self.call(*args, **kwargs)
        self.assertEqual(code, failure.exception.status, str(failure.exception))

    def post(self, seq, amount=1000, *, day=DAY, fund='F', account=CASH,
             book=None, code='001', cur='HKD', cny=920, original=None, posted=True):
        ident = fund + str(seq)
        ref = dict(book=book, entity='Entity ' + book, number='N-' + str(seq)) if book else {}
        lines = []
        for side, name, native in [('D', account, code), ('C', '实收资本', '300')]:
            if amount < 0:
                side = 'C' if side == 'D' else 'D'
            line = dict(dr_cr=side, account=name, amount_cents=cny if book else abs(amount), currency='CNY')
            if book:
                line.update(native_code=native, native_currency=cur, native_cents=abs(amount),
                            usd_cents=abs(amount) if cur == 'USD' else 130)
            lines.append(line)
        snap = dict(lines=lines, original=original, source='S-' + ident, memo='Synthetic only',
                    kind='manual', maker='Test-m', reviewer='Test-r', amount=lines[0]['amount_cents'])
        if ref:
            snap['je'] = ref
        self.db.execute("""insert into actions(id,fund,kind,number,payload,creator,dt,reviewer,status)
            values(?,?,'manual',?,?,'m',?,'r',?)""", (ident, fund, ident, core.encode(dict(snap, day=day)),
                                                       DAY, 'approved' if posted else 'pending'))
        if posted:
            self.db.execute('insert into postings values(?,?,?,?,?,?,?)',
                            (ident, fund, seq, day, 'r', DAY, core.encode(snap)))
        return ident

    def overview(self, **kw):
        return self.call('overview', dict(month=MONTH), **kw)

    def test_install_and_posted_cash_catalog(self):
        self.db.execute('begin immediate')
        before = list(self.db.iterdump())
        bank_match.install(self.db)
        bank_match.install(self.db)
        self.assertTrue(self.db.in_transaction)
        self.assertEqual(before, list(self.db.iterdump()))
        self.db.commit()
        self.post(1, 3000, day='2026-05-01')
        self.post(2)
        self.post(3, -125)
        self.post(4, fund='G')
        self.post(5, account='应收利息')
        self.post(6, posted=False)
        self.post(7, day='2026-07-01')
        self.post(8, book='A')
        self.post(9, book='B')
        self.post(10, book='A', code='002')
        self.post(11, book='A', cur='USD')
        # An editable business payload must never supply the posted cash amount.
        self.db.execute("update actions set payload='{}' where id='F2'")
        prior = self.db.total_changes
        data = self.overview()
        self.assertEqual(self.db.total_changes, prior)
        self.assertEqual([], data['batches'])
        groups = {(a['book'], a['code'], a['currency']): a for a in data['accounts']}
        self.assertEqual(len(groups), 5)
        self.assertEqual(len({a['id'] for a in groups.values()}), 5)
        ops = groups[('', '', 'CNY')]
        self.assertEqual((3000, 3875, 2), (ops['opening'], ops['closing'], ops['count']))
        self.assertEqual(groups[('A', '001', 'HKD')]['closing'], 1000)
        self.assertEqual(groups[('A', '001', 'USD')]['entity'], 'Entity A')
        self.assertEqual(groups[('B', '001', 'HKD')]['account'], CASH)

    def packet(self, text, *ids):
        return dict(month=MONTH, filename='synthetic.csv', file=base64.b64encode(text.encode('utf-8-sig')).decode(),
                    columns=dict(account='户', day='记账', currency='原币', amount='收支', reference='编号', balance='月末'),
                    accounts=[dict(id=k, alias=chr(65 + i)) for i, k in enumerate(ids)])

    def test_multi_account_csv(self):
        self.post(1)
        self.post(2)
        self.post(3, -125)
        self.post(4, book='B')
        self.post(5, 1000, book='C')
        self.post(6, 1000, day='2026-06-04')
        self.post(7, 3000, day='2026-05-31')
        a, b, _ = self.overview()['accounts']
        p = self.packet('户,记账,原币,收支,编号,月末\nA,2026-06-03,CNY,10,x,\nB,2026-06-03,HKD,10,x,10\n'
                        'A,2026-06-03,CNY,-1.25,y,\nA,2026-06-03,CNY,10.01,z,48.76', a['id'], b['id'])
        prior = self.db.total_changes
        self.assertEqual(self.call('columns', {k: p[k] for k in ('filename', 'file')})['headers'],
                         ['户', '记账', '原币', '收支', '编号', '月末'])
        first = self.call('preview', p)
        self.assertEqual(self.db.total_changes, prior)
        self.assertEqual([r['candidates'] for r in first['rows']], [['F1:1', 'F2:1'], ['F4:1'], ['F3:1'], []])
        self.assertEqual([r['amount'] for r in first['rows']], [1000, 1000, -125, 1001])
        self.assertEqual(len({r['key'] for r in first['rows']}), 4)
        self.assertEqual([x['cny'] for x in first['entries']], [1000, 1000, -125, 1000, 920])
        self.assertEqual([(x['closing'], x['bank'], x['difference']) for x in first['accounts']],
                         [(5875, 4876, -999), (1000, 1000, 0)])
        self.assertEqual(first['signature'], self.call('preview', p)['signature'])
        self.assertNotIn('file', first)

    def test_template_xlsx_and_split_columns(self):
        from datetime import date
        self.post(1)
        self.post(2, -125)
        key = self.overview()['accounts'][0]['id']
        raw, filename = self.call('template', dict(month=MONTH))
        self.assertTrue(filename.endswith('.xlsx'))
        wb = load_workbook(io.BytesIO(raw))
        self.assertEqual(list(wb.active.values)[0], ('账户', '日期', '币种', '金额', '引用', '期末余额'))
        def upload():
            out = io.BytesIO()
            wb.save(out)
            return dict(filename=filename, file=base64.b64encode(out.getvalue()).decode(),
                        month=MONTH, accounts=[dict(id=key, alias='A')],
                        columns=dict(account='账户', day='日期', currency='币种', amount='金额',
                                     reference='引用', balance='期末余额'))
        self.assertEqual(self.call('preview', upload())['rows'][0]['day'][:7], MONTH)
        ws = wb.active
        ws.delete_rows(1, ws.max_row)
        ws.append(['账户', '日期', '币种', '入', '出', '引用', '期末余额'])
        ws.append(['A', date(2026, 6, 3), 'cny', 10, None, '001', None])
        ws.append(['A', DAY, 'CNY', None, 1.25, 2, 8.75])
        def split():
            p = upload()
            p['columns'].pop('amount')
            p['columns'].update(inflow='入', outflow='出')
            return p
        t = self.call('preview', split())
        self.assertEqual([r['amount'] for r in t['rows']], [1000, -125])
        self.assertEqual([r['reference'] for r in t['rows']], ['001', '2'])
        self.assertEqual(t['accounts'][0]['difference'], 0)
        ws['E2'] = 1
        self.reject(422, 'preview', split())
        ws['E2'] = None
        ws['D2'] = '=5+5'
        self.reject(422, 'preview', split())
        ws['D2'] = 10
        wb.create_sheet('Another')
        self.reject(422, 'preview', split())
        self.reject(422, 'columns', dict(filename='x.xlsx', file='YQ=='))
        wb.close()

    def test_invalid_rows_and_duplicate(self):
        self.post(1)
        a = self.overview()['accounts'][0]['id']
        header = '户,记账,原币,收支,编号,月末\n'
        good = 'A,2026-06-03,CNY,10,abc,'
        for old, new in [('abc', ''), ('10', '1e1'), ('10', '0'), ('10', '10.001'), ('06-', '05-'),
                         ('06-03', '06-31'), ('CNY', 'HKD'), ('A,', 'Z,')]:
            with self.subTest(value=new):
                self.reject(422, 'preview', self.packet(header + good.replace(old, new), a))
        self.reject(409, 'preview', self.packet(header + good + '\n' + good.replace('abc', ' ＡＢＣ '), a))
        self.reject(422, 'preview', self.packet(header.replace('月末', '收支') + good, a))
        self.reject(422, 'preview', self.packet(header + good, 'unknown'))
        self.reject(422, 'preview', self.packet(header + good, a, a))
        p = self.packet(header + good, a)
        self.assertIsNone(self.call('preview', p)['accounts'][0]['difference'])
        self.reject(422, 'preview', dict(p, file='bad=xxx'))
        self.reject(422, 'columns', dict(p, filename='other.xls'))
        self.reject(422, 'preview', dict(p, columns=dict(p['columns'], amount='月末')))

    def trial(self, *lines, account=None):
        if account is None:
            account = self.overview()['accounts'][0]['id']
        contents = ['户,记账,原币,收支,编号,月末', *(lines or ['A,2026-06-03,CNY,10,one,10'])]
        p = self.packet('\n'.join(contents), account)
        v = self.call('preview', p)
        choices = {r['key']: r['candidates'][0] if len(r['candidates']) == 1 else '' for r in v['rows']}
        return v, dict(p, choices=choices, signature=v['signature'])

    def decide(self, batch, **kwargs):
        return dict(dict(id=batch['id'], signature=batch['signature'], accept=True), **kwargs)

    def test_explicit_choices_no_writes_to_original_tables(self):
        self.post(1)
        self.post(2)
        self.post(3, -125)
        def originals():
            tables = [r[0] for r in self.db.execute(
                "select name from sqlite_schema where type='table' and name not like 'bank_%'")]
            return {t: [tuple(r) for r in self.db.execute('select * from ' + t)] for t in tables}
        before = originals()
        v, p = self.trial('A,2026-06-03,CNY,10,same,', 'A,2026-06-03,CNY,-1.25,unique,',
                          'A,2026-06-03,CNY,0.01,extra,8.76')
        a, b, c = [r['key'] for r in v['rows']]
        self.reject(422, 'submit', dict(p, choices={a: 'F1:1'}))
        self.reject(422, 'submit', dict(p, choices={a: 'F1:1', b: 'F1:1', c: ''}))
        self.reject(422, 'submit', dict(p, choices={a: 'F3:1', b: 'F2:1', c: ''}))
        self.reject(422, 'submit', dict(p, choices={a: 'F1:1', b: 'F3:1', c: 'F2:1'}))
        p['choices'][a] = 'F2:1'
        self.reject(422, 'submit', p)  # no explanation for open items
        p['note'] = 'Missing statement item and unmatched cent'
        self.reject(422, 'submit', dict(p, rows=v['rows'], amount=1))
        self.reject(409, 'submit', dict(p, signature='old'))
        changed = base64.b64decode(p['file']).replace(b'10,same', b'11,same')
        self.reject(409, 'submit', dict(p, file=base64.b64encode(changed).decode()))
        result = self.call('submit', p)
        self.assertEqual(result['status'], 'pending')
        self.assertEqual(result['exposure'], 1125)
        self.assertEqual(result['unmatched'], [c])
        self.assertEqual(result['outstanding'], ['F1:1'])
        self.assertEqual(result['accounts'][0]['difference'], -999)
        self.assertEqual(result['choices'][a], 'F2:1')
        self.assertEqual(self.call('detail', dict(id=result['id']), 'r')['signature'], result['signature'])
        self.assertEqual(self.overview()['batches'][0]['id'], result['id'])
        self.reject(409, 'submit', p)
        self.assertEqual(originals(), before)
        self.assertEqual(len(self.overview()['batches']), 1)

    def test_one_candidate_still_requires_manual_selection(self):
        self.post(1)
        _, p = self.trial()
        self.reject(422, 'submit', dict(p, choices={}))
        self.reject(422, 'submit', dict(p, choices={next(iter(p['choices'])): ''}))
        self.assertEqual(self.call('submit', p)['choices'], p['choices'])

    def test_independent_return_sign_and_reuse(self):
        self.post(1)
        self.post(2)
        v, p = self.trial('A,2026-06-03,CNY,10,one,20')
        key = v['rows'][0]['key']
        p.update(choices={key: 'F1:1'}, note='Second same-day transfer outstanding')
        b = self.call('submit', p)
        args = self.decide(b)
        self.reject(422, 'review', dict(args, accept=False), 'r')
        self.reject(422, 'review', args, 'r')
        self.reject(409, 'review', dict(args, signature='old'), 'r')
        self.reject(422, 'review', dict(args, accept=1), 'r')
        self.reject(422, 'review', dict(args, choices={}, ack=True), 'r')
        returned = self.call('review', dict(args, accept=False, note='Check source'), 'r')
        self.assertEqual(returned['status'], 'returned')
        self.reject(409, 'review', dict(args, ack=True), 's')
        b2 = self.call('submit', p)
        self.assertNotEqual(b2['id'], b['id'])
        accepted = self.call('review', self.decide(b2, ack=True), 's')
        self.assertEqual((accepted['status'], accepted['reviewer']), ('approved', 's'))
        self.assertEqual(accepted['outstanding'], ['F2:1'])
        self.reject(409, 'review', self.decide(b2, ack=True), 'r')
        self.reject(409, 'preview', dict(p, filename='renamed.csv'))
        raw = base64.b64decode(p['file'])
        duplicate = raw.replace(b'one', b' ONE ').replace(b'A,2026', b'B,2026')
        self.reject(409, 'preview', dict(p, file=base64.b64encode(duplicate).decode(),
                                         accounts=[dict(id=v['accounts'][0]['id'], alias='B')]))
        new_v, new_p = self.trial('A,2026-06-03,CNY,10,two,20')
        self.assertEqual(new_v['rows'][0]['candidates'], ['F2:1'])
        self.reject(422, 'submit', dict(new_p, choices={new_v['rows'][0]['key']: 'F1:1'}))
        self.assertEqual(self.call('detail', {'id': b['id']}, 'r')['reviewNote'], 'Check source')
        self.assertEqual([r['status'] for r in self.overview()['batches']], ['approved', 'returned'])
        for table in ('bank_batches', 'bank_reviews', 'bank_matches'):
            for sql in ('update ' + table + ' set rowid=rowid', 'delete from ' + table):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(sql)

    def test_reversal_before_and_after_review(self):
        self.post(1)
        v, p = self.trial()
        b = self.call('submit', p)
        self.post(2, -1000, original='F1', day='2026-07-01', posted=False)
        self.assertTrue(self.call('detail', dict(id=b['id']), 'r')['stale'])
        self.reject(409, 'review', self.decide(b), 'r')
        self.call('review', self.decide(b, accept=False, note='Reversal pending'), 'r')
        self.assertEqual(self.call('preview', p)['rows'][0]['candidates'], [])
        self.db.execute("update actions set status='void' where id='F2'")
        self.post(3, -1000, original='F1')
        self.reject(409, 'submit', p)
        t = self.call('preview', p)
        self.assertEqual(t['accounts'][0]['closing'], 0)
        self.assertEqual([e['state'] for e in t['entries']], ['reversed', 'reversal'])
        self.assertEqual(t['rows'][0]['candidates'], [])
        self.post(4)
        _, other = self.trial()
        final = self.call('submit', other)
        self.call('review', self.decide(final), 'r')
        self.post(5, -1000, original='F4', day='2026-07-01')
        detail = self.call('detail', dict(id=final['id']), 'r')
        self.assertEqual(detail['reversals'], ['F4:1'])
        self.assertEqual(detail['status'], 'approved')
        self.reject(409, 'preview', other)

    def test_ledger_changed_after_trial_and_submit(self):
        self.post(1)
        _, p = self.trial()
        self.post(2, 150, day='2026-05-03')
        self.reject(409, 'submit', p)
        _, p2 = self.trial('A,2026-06-03,CNY,10,one,11.50')
        b = self.call('submit', p2)
        self.post(3, 1)
        self.reject(409, 'review', self.decide(b), 'r')
        self.assertEqual(self.call('detail', dict(id=b['id']))['status'], 'pending')
        self.call('review', self.decide(b, accept=False, note='Refresh'), 'r')

    def test_concurrent_signatures(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        self.post(1)
        _, p = self.trial()
        batch = self.call('submit', p)
        uri = 'file:/synthetic_bank_' + core.uid() + '?vfs=memdb'
        anchor = sqlite3.connect(uri, uri=True, isolation_level=None)
        self.addCleanup(anchor.close)
        self.assertEqual(anchor.execute('pragma database_list').fetchone()[2], '')
        self.db.backup(anchor)
        gate = Barrier(2)
        def sign(who):
            db = sqlite3.connect(uri, uri=True, isolation_level=None, timeout=5)
            db.row_factory = sqlite3.Row
            try:
                gate.wait(timeout=5)
                return self.call('review', self.decide(batch), who, db=db)['status']
            except core.Error as exc:
                return str(exc.status)
            finally:
                db.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(list(pool.map(sign, ['r', 's'])), ['approved', '409'])
        self.assertEqual(anchor.execute('select count(*) from bank_matches').fetchone()[0], 1)
        self.assertEqual(anchor.execute('select count(*) from bank_reviews').fetchone()[0], 1)

    def delegate(self, who, role, *, scope='ledger', limit=None, expired=False):
        token, ident = core.uid(), core.uid()
        day = '2001-01-01' if expired else team.today()
        self.db.execute('insert into duties values(?,?,?,?,?,?,?,?,?,?,?,null)',
                        (ident, 'F', who, role, scope, day, day, limit, 'test', DAY, 'a'))
        self.db.execute('insert into role_choices values(?,?,?,?)', (core.digest(token.encode()), 'F', who, ident))
        return dict(_session=token, asDuty=ident)

    def test_authority_and_duties(self):
        self.post(1)
        _, p = self.trial()
        b = self.call('submit', p)
        self.reject(403, 'overview', dict(month=MONTH), 'i')
        self.reject(403, 'overview', dict(month=MONTH), 'a', role='review')
        self.reject(403, 'overview', dict(month=MONTH), 'm', fund='G')
        self.reject(403, 'overview', dict(month=MONTH), 'q', role='review')
        self.reject(409, 'overview', dict(month=MONTH, asUser='r'), 'm')
        self.reject(409, 'submit', dict(p, asDuty='invalid'))
        self.reject(403, 'review', self.decide(b), 'm')
        self.reject(403, 'submit', p, 'r')
        self.reject(403, 'columns', p, 'q')
        self.reject(403, 'preview', p, 'q')
        self.reject(403, 'template', dict(month=MONTH), 'q')
        self.reject(403, 'excel', dict(id=b['id']), 'q')
        self.assertEqual(self.overview(who='q')['batches'][0]['id'], b['id'])
        data = self.call('detail', dict(id=b['id']), 'q')
        self.assertNotIn('reference', data['rows'][0])
        self.assertNotIn('filename', data)
        self.assertNotIn('signature', data)
        self.db.execute("insert into grants values('q','G','read')")
        self.reject(404, 'detail', dict(id=b['id']), 'q', fund='G')
        self.reject(403, 'review', self.decide(b, **self.delegate('m', 'review')), 'm', role='review')
        off = self.delegate('r', 'review', scope='operations')
        self.reject(403, 'detail', dict(id=b['id'], **off), 'r')
        self.reject(403, 'review', self.decide(b, **off), 'r')
        self.reject(403, 'review', self.decide(b, **self.delegate('r', 'review', expired=True)), 'r')
        off = self.delegate('r', 'review')
        self.db.execute("update duties set revoked='now' where id=?", (off['asDuty'],))
        self.reject(403, 'review', self.decide(b, **off), 'r')
        self.db.execute("update users set active=0 where id='s'")
        self.reject(403, 'review', self.decide(b), 's')
        self.assertEqual(self.call('detail', dict(id=b['id']))['status'], 'pending')

    def test_native_cny_approval_total_no_netting(self):
        self.post(1, book='A')
        self.post(2, -1000, book='A', cny=925)
        _, p = self.trial('A,2026-06-03,HKD,10,in,', 'A,2026-06-03,HKD,-10,out,0')
        b = self.call('submit', p)
        self.assertEqual(b['exposure'], 1845)
        low = self.delegate('q', 'review', limit=1844)
        self.reject(403, 'review', self.decide(b, **low), 'q', role='review')
        self.reject(403, 'review', self.decide(b, **low, accept=False, note='no'), 'q', role='review')
        ok = self.delegate('q', 'review', limit=1845)
        self.assertEqual(self.call('review', self.decide(b, **ok), 'q', role='review')['status'], 'approved')

    def test_export_signed_evidence_as_literals(self):
        self.post(1, book='A')
        self.post(2, -1000, book='A')
        _, p = self.trial('A,2026-06-03,HKD,10,=1+1,', 'A,2026-06-03,HKD,-9.99,other,0.01')
        b = self.call('submit', dict(p, note='Test gap'))
        signed = self.call('review', self.decide(b, ack=True), 'r')
        self.reject(409, 'excel', dict(id=b['id'], signature='changed'))
        for who in ('m', 'r'):
            raw, name = self.call('excel', dict(id=b['id'], signature=signed['signature']), who)
            self.assertTrue(name.endswith('.xlsx'))
            wb = load_workbook(io.BytesIO(raw))
            self.assertEqual(wb.sheetnames, ['对账信息', '余额差异', '银行流水', '总账分录'])
            for ws in wb:
                self.assertFalse(any(c.data_type == 'f' for row in ws for c in row))
            rows = list(wb['银行流水'].values)
            matched, gap = [dict(zip(rows[0], values)) for values in rows[1:]]
            self.assertEqual((matched['引用'], matched['原币金额'], matched['人民币金额']), ('=1+1', 10, 9.2))
            self.assertEqual(gap['核对结果'], '未匹配')
            self.assertIn('未达', list(wb['总账分录'].values)[2])
            self.assertIn(0.01, list(wb['余额差异'].values)[1])
            self.assertIn(signed['signature'], [r[1] for r in wb['对账信息'].values])
            wb.close()

    def test_fh_dispatch_actual_posting_and_translation(self):
        import business
        import je_workspace
        def dispatch(path, who='m', **payload):
            user = dict(id=who, user='Test-' + who, admin=False)
            with self.db:
                self.db.execute('begin immediate')
                return business.dispatch(self.db, user, path, dict(payload, fund='F', asUser=who, asDuty=''))
        item = dispatch('manual', day=DAY, number='SYNTHETIC-1', memo='Synthetic operating deposit',
                        lines=[dict(side='D', account=CASH, amount='10.00'),
                               dict(side='C', account='实收资本', amount='10.00')])
        approved = dispatch('decision', 'r', id=item['id'], version=item['version'], accept=True)
        self.assertEqual(dispatch('bank_overview', month=MONTH)['accounts'], [])
        dispatch('post', 'r', id=item['id'], version=approved['version'])

        data, ctrl = je_workspace.load(self.db, 'F')
        data['_rev'] = 1
        data['stores']['books'] = [dict(id='SYN', name='Synthetic HKD')]
        original = [dict(code=k, dr_cr=side, currency='HKD', amount_cents=1000, usd_cents=130)
                    for k, side in [('001', 'D'), ('301', 'C')]]
        data['stores']['vouchers'] = [dict(id=1, book_id='SYN', no='Test-1', date=DAY, lines=original)]
        je_workspace.save(self.db, 'F', 'm', data, ctrl, 'Synthetic only')
        args = dict(keys=list(je_workspace.vouchers(data)), revision=1,
                    rates=[dict(day=DAY, rate='7.10', source='synthetic')], mapping={'001': CASH, '301': '实收资本'})
        trial = dispatch('je_preview', **args)
        je = dispatch('je_submit', **args, signature=trial['signature'])['items'][0]
        reviewed = dispatch('je_review', 'r', records=[dict(id=je['id'], version=je['version'])], accept=True)['items'][0]
        dispatch('je_post', 'r', records=[dict(id=je['id'], version=reviewed['version'])])
        snapshot = dispatch('ledger', month=MONTH)
        scope = dispatch('bank_overview', month=MONTH)['accounts']
        self.assertEqual([(a['book'], a['currency']) for a in scope], [('', 'CNY'), ('SYN', 'HKD')])
        upload = self.packet('户,记账,原币,收支,编号,月末\nA,2026-06-03,CNY,10,1,10\nB,2026-06-03,HKD,10,1,10',
                             *[a['id'] for a in scope])
        preview = dispatch('bank_preview', **upload)
        self.assertEqual([r['cny'] for r in preview['entries']], [1000, 923])
        submitted = dispatch('bank_submit', **upload, signature=preview['signature'],
                             choices={r['key']: r['candidates'][0] for r in preview['rows']})
        result = dispatch('bank_review', 's', **self.decide(submitted))
        self.assertEqual(result['exposure'], 1923)
        self.assertEqual(result['status'], 'approved')
        self.assertEqual(dispatch('ledger', month=MONTH), snapshot)
        self.assertEqual(dispatch('bank_detail', 'q', id=result['id'])['status'], 'approved')
        with self.assertRaises(core.Error):
            dispatch('bank_excel', 'q', id=result['id'], signature=result['signature'])
        dispatch('bank_excel', 's', id=result['id'], signature=result['signature'])
        logs = list(self.db.execute('select actor,action,note from audit where fund=? and ref=? order by rowid',
                                    ('F', result['id'])))
        self.assertEqual([tuple(row) for row in logs], [(who, label, result['signature']) for who, label in
                         [('m', '提交对账批次'), ('s', '核签对账批次'), ('s', '导出对账批次')]])

    def test_append_only_also_blocks_sql_replace(self):
        self.post(1)
        _, p = self.trial()
        b = self.call('submit', p)
        self.call('review', self.decide(b), 'r')
        for table in ('bank_batches', 'bank_reviews', 'bank_matches'):
            with self.subTest(table=table), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(f'insert or replace into {table} select * from {table}')
        self.assertEqual(self.db.execute('pragma foreign_key_check').fetchall(), [])

    def test_two_custom_cny_accounts_and_cross_fund(self):
        for n, name in enumerate(('Synthetic East', 'Synthetic West'), 1):
            rule = dict(type='account_rule', day=DAY, account=dict(name=name, code=str(990+n),
                                                                   category='asset', cash=True))
            self.db.execute("""insert into actions(id,fund,kind,number,payload,creator,dt,reviewer,status)
                values(?,'F','op',?,?,'m',?,'r','approved')""", ('rule'+str(n), name, core.encode(rule), DAY))
            self.post(n, account=name)
        self.post(1, fund='G')
        self.db.execute("insert into grants values('m','G','prepare')")
        keys = [a['id'] for a in self.overview()['accounts']]
        other = self.overview(fund='G')['accounts'][0]['id']
        p = self.packet('户,记账,原币,收支,编号,月末\nA,2026-06-03,CNY,10,same,10\nB,2026-06-03,CNY,10,same,10', *keys)
        v = self.call('preview', p)
        self.assertEqual([r['candidates'] for r in v['rows']], [['F1:1'], ['F2:1']])
        self.reject(422, 'preview', dict(p, accounts=[dict(id=other, alias='A'), p['accounts'][1]]))
        self.reject(422, 'preview', p, fund='G')
        self.reject(422, 'preview', dict(p, accounts=[dict(id=k, alias='A') for k in keys]))
        bad = {r['key']: id_ for r, id_ in zip(v['rows'], ['F2:1', 'F1:1'])}
        self.reject(422, 'submit', dict(p, choices=bad, signature=v['signature']))
        choices = {r['key']: r['candidates'][0] for r in v['rows']}
        saved = self.call('submit', dict(p, choices=choices, signature=v['signature']))
        self.call('review', self.decide(saved), 'r')
        unrelated = self.packet('户,记账,原币,收支,编号,月末\nA,2026-06-03,CNY,10,same,10', other)
        self.assertEqual(self.call('preview', unrelated, fund='G')['rows'][0]['candidates'], ['G1:1'])

    def test_no_match_batch_documents_differences_without_clearing(self):
        self.post(1)
        v, p = self.trial('A,2026-06-03,CNY,10.01,open,10.01')
        self.assertEqual(v['unmatched'], [v['rows'][0]['key']])
        self.assertEqual(v['outstanding'], ['F1:1'])
        self.reject(422, 'submit', p)
        p['note'] = 'Difference of one cent. Do not clear.'
        b = self.call('submit', p)
        self.reject(409, 'submit', p)
        self.reject(422, 'review', self.decide(b), 'r')
        signed = self.call('review', self.decide(b, ack=True), 'r')
        self.assertEqual((signed['status'], signed['exposure']), ('approved', 0))
        self.assertEqual(self.db.execute('select count(*) from bank_matches').fetchone()[0], 0)
        self.assertEqual(signed['accounts'][0]['difference'], 1)
        self.post(2, 1001)
        self.assertEqual(self.call('preview', p)['rows'][0]['candidates'], ['F2:1'])

    def test_existing_synthetic_schema_and_no_account_overwrite(self):
        from pathlib import Path
        db = core.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript(Path(core.__file__).with_name('schema.sql').read_text(encoding='utf8'))
        db.execute("insert into funds values('Existing','Synthetic pre-install')")
        rows = list(db.iterdump())
        db.execute('begin immediate')
        bank_match.install(db)
        self.assertTrue(db.in_transaction)
        db.rollback()
        self.assertEqual(list(db.iterdump()), rows)
        bank_match.install(db)
        self.assertEqual(db.execute('select name from funds').fetchone()[0], 'Synthetic pre-install')
        self.assertEqual([r[0] for r in db.execute(
            "select name from sqlite_master where type='table' and name like 'bank_%' order by name")],
            ['bank_batches', 'bank_matches', 'bank_reviews'])
