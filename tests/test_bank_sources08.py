"""Historical bank sources. Only synthetic SQLite bytes, local replay and XLSX readback."""
import base64
import sqlite3
import sys
import tempfile
import unittest
from collections import Counter
from contextlib import closing
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / p) for p in ('tests', 'app', 'app/engines')]

import business
import core
import shadow
import shadow_fixture08 as fixture
from openpyxl import load_workbook

START, END = fixture.DATES
ENTITY = 'Parallel Alpha'
BANK = 'Synthetic Bank'
HK = (ENTITY, 1, BANK, 'QA', 'HKD')
US = (ENTITY, 2, BANK, 'QA', 'USD')
LEGACY = ('Entity', 'Row', 'Status', 'CCY', 'Opening ¢', 'Receipts ¢', 'Payments ¢',
          'Actual ¢', 'Delta ¢', 'Flows')
GROUPS = ('Entity', 'Row', 'Institution', 'Account', 'CCY', 'Status', 'Opening ID',
          'Prior check ID', 'Ending ID', 'Expected cents', 'Actual cents', 'Delta cents',
          'Flows', 'Unlinked', 'Unlinked net cents', 'Ambiguous', 'Flow check')
ACTIVITY = ('Entity', 'Row', 'Institution', 'Account', 'CCY', 'Date', 'Flow ID',
            'Amount cents', 'Source', 'Link', 'Journal')
OLD_HK = (ENTITY, 1, 'pass', 'HKD', 0, 156, 0, 156, 0, 1)
OLD_US = (ENTITY, 2, 'pass', 'USD', 1010, 0, 3, 1007, 0, 1)


def stores():
    return shadow.decode(fixture.snapshot(2, supported=True))['data']['stores']


def encode_stores(data):
    """Serialize altered fixtures with a fresh digest, including rows that lack IDs."""
    with closing(sqlite3.connect(':memory:')) as db:
        db.executescript('create table workspace(singleton,format,header);'
                         'create table ledger(store,ordinal,payload);')
        header = dict(_rev=31, _ver=9, stores=list(data))
        db.execute('insert into workspace values(1,1,?)', (fixture.pack(header),))
        db.executemany('insert into ledger values(?,0,?)',
                       [(key, fixture.pack(rows)) for key, rows in data.items()])
        db.commit()
        return db.serialize()


def movement(source, fid, amount, **fields):
    record = dict(source, id=fid, amount=amount, amount_rounded=amount)
    record.update(fields)
    return record


def values(wb, title):
    return list(wb[title].values)[1:]


class BankSources(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        qa = ROOT / '.qa' / 'bank-source08'
        qa.mkdir(parents=True, exist_ok=True)
        cls.work = Path(tempfile.mkdtemp(prefix='run-', dir=qa))
        fixture.refs(cls.work)
        cls.refs = [(n, (cls.work / n).read_bytes()) for n in fixture.REFS]

    def readback(self, payload, name):
        with (self.work / (name + '.xlsx')).open('xb') as out:
            out.write(payload)
        with ZipFile(BytesIO(payload)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertFalse(any('externalLinks' in n or n.endswith('.bin') for n in archive.namelist()))
        wb = load_workbook(BytesIO(payload), data_only=False)
        self.addCleanup(wb.close)
        self.assertEqual(next(wb['Bank checkpoints'].values), LEGACY)
        for sheet in wb:
            for row in sheet:
                for cell in row:
                    self.assertNotEqual(cell.data_type, 'f', (sheet.title, cell.coordinate))
                    self.assertIsNone(cell.hyperlink)
                    self.assertFalse(any(m in str(cell.value) for m in fixture.MARKERS))
        return wb

    def calculate(self, data=None, *, raw=None, tag='', full=False, refs=()):
        if raw is None:
            raw = encode_stores(data)
        snap = shadow.decode(raw)
        before = deepcopy(snap)
        options = dict(refs=refs)
        if full:
            options['refs'] = self.refs
            options['prior'] = dict(start='2026-01-01',
                                    snapshot=shadow.decode(fixture.snapshot(1, prior_only=True)))
        result = shadow.calculate(snap, START, END, fund=fixture.FUND, **options)
        wb = self.readback(shadow.workbook(result), self._testMethodName + tag)
        self.assertEqual(snap, before)
        self.assertEqual(dict(values(wb, 'Evidence'))['hash'], fixture.sha(raw))
        for title, field, header in [('Bank checkpoints', 'banks', LEGACY),
                                     ('Bank evidence', 'bankEvidence', GROUPS),
                                     ('Bank activity', 'bankActivity', ACTIVITY)]:
            self.assertIn(title, wb.sheetnames)
            self.assertEqual(next(wb[title].values), header)
            rows = [tuple(None if x == '' else x for x in row) for row in result[field]]
            self.assertEqual(values(wb, title), rows)
        old = values(wb, 'Bank checkpoints')
        groups = values(wb, 'Bank evidence')
        flows = values(wb, 'Bank activity')
        self.assertEqual(len(groups), len(old))
        self.assertEqual(len(set(g[:2] for g in groups)), len(old))
        self.assertEqual(len(flows), sum(x[9] for x in old))
        self.assertEqual(result['bankLinks'], dict(Counter(a[9] for a in flows)))
        self.assertEqual(result['bankFlowCheck'], dict(Counter(g[16] for g in groups)))
        for cp, g in zip(old, groups):
            self.assertEqual((*g[:2], g[5], g[4], *g[10:13]), (*cp[:4], *cp[7:]))
            items = [a for a in flows if a[:5] == g[:5]]
            self.assertEqual(len(items), cp[9])
            unpaid = [a[7] for a in items if a[9] == 'unlinked']
            self.assertEqual(g[13:16], (len(unpaid), None if None in unpaid else sum(unpaid),
                                        sum(a[9] == 'ambiguous' for a in items)))
            for a in items:
                if a[9] in ('unlinked', 'ambiguous'):
                    self.assertIsNone(a[10])
            if g[16] == 'match':
                amounts = [a[7] for a in items]
                self.assertTrue(all(type(x) is int for x in amounts))
                self.assertEqual((sum(x for x in amounts if x > 0), -sum(x for x in amounts if x < 0)),
                                 cp[5:7])
                self.assertEqual(g[9], None if cp[4] is None else cp[4] + sum(amounts))
                if g[11] is not None:
                    self.assertEqual(g[10] - g[9], g[11])
        self.check_exceptions(result, wb, groups, flows)
        return result, wb, groups, flows

    def check_exceptions(self, result, wb, groups, flows):
        # Match each issue to a separate exported exception, including repeated IDs.
        problem_groups = [g for g in groups if g[16] in ('gap', 'difference')]
        problem_rows = [a for a in flows if a[9] != 'linked']
        exceptions = values(wb, 'Exceptions')
        self.assertCountEqual([(row[1], row[2], row[3]) for row in exceptions if row[0] == 'bankFlow'],
                              [(g[0], str(g[1]), g[16]) for g in problem_groups])
        expected = [(a[0], str(a[1]), 'difference' if a[9] == 'ambiguous' else 'gap', a[8], a[9])
                    for a in problem_rows]
        exported = [(row[1], row[2].split(' / ')[0], row[3], row[4], row[5].split(' / ')[0])
                    for row in exceptions if row[0] == 'bankLink']
        self.assertCountEqual(exported, expected)
        if problem_rows:
            self.assertCountEqual([row[:11] for row in values(wb, 'Bank link review')], problem_rows)
        if problem_rows or problem_groups:
            self.assertIs(result['clear'], False, (result['bankLinks'], result['bankFlowCheck']))

    def test_same_text_number_in_activity_journal_and_cash_replay(self):
        cases = [('  ', '2'), (' PAR-2 ', 'PAR-2'), ('', '2'), (1234, '1234'),
                 (0, '0'), (None, '2'), ('\ufeff 000042\u00a0', '000042'), ('=2+4', '=2+4')]
        for idx, (source, expected) in enumerate(cases):
            with self.subTest(source=source):
                data = stores()
                data['vouchers'][1]['no'] = source
                _, wb, _, flows = self.calculate(data, tag=str(idx))
                self.assertEqual(flows[0][7], 156)
                self.assertEqual(flows[0][9], 'linked')
                for sheet, addr in [('Journal', 'B2'), ('Bank activity', 'K2'), ('Cash replay', 'B2')]:
                    cell = wb[sheet][addr]
                    self.assertEqual((cell.value, cell.data_type), (expected, 's'), sheet)

    def test_two_formats_legacy_and_signed_activity(self):
        for fmt in (1, 2):
            with self.subTest(format=fmt):
                r, wb, groups, flows = self.calculate(raw=fixture.snapshot(fmt, supported=True),
                                                      full=True, tag=str(fmt))
                self.assertTrue(r['clear'])
                self.assertEqual(r['stats']['bank'], {'match': 2})
                self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
                self.assertEqual(groups, [
                    (*HK, 'pass', 2, None, 3, 156, 156, 0, 1, 0, 0, 0, 'match'),
                    (*US, 'pass', 4, None, 5, 1007, 1007, 0, 1, 0, 0, 0, 'match')])
                self.assertEqual(flows, [
                    (*HK, START, 1, 156, '2', 'linked', 'PAR-2'),
                    (*US, END, 2, -3, '3', 'linked', '=1+2')])
                self.assertEqual(values(wb, 'Cash replay'), [
                    (ENTITY, 'PAR-2', 'match', 1, 156, 156, None),
                    (ENTITY, '=1+2', 'match', 1, 3, 3, None)])
                self.assertEqual([x[3:7] for x in values(wb, 'Trial balance')],
                                 [(1010, 20, 3, 1027), (-1010, 3, 20, -1027)])
                self.assertEqual([x[1] for x in values(wb, 'Journal')], ['PAR-2']*2 + ['=1+2']*2)
                self.assertEqual(values(wb, 'Exceptions'), [])

    def test_no_bank_data_keeps_empty_original(self):
        r = shadow.calculate(shadow.decode(fixture.snapshot(2)), START, END)
        wb = self.readback(shadow.workbook(r), self._testMethodName)
        self.assertEqual(values(wb, 'Bank checkpoints'), [])
        self.assertNotIn('bank', r['stats'])
        for name in ('Bank evidence', 'Bank activity'):
            if name in wb.sheetnames:
                self.assertEqual(values(wb, name), [])

    def test_balance_difference_does_not_change_flow_check(self):
        raw = fixture.snapshot(2, supported=True, wrong_balance=True)
        r, wb, groups, _ = self.calculate(raw=raw, full=True)
        self.assertFalse(r['clear'])
        self.assertEqual(r['stats']['bank'], {'difference': 1, 'match': 1})
        self.assertEqual(values(wb, 'Bank checkpoints'),
                         [(ENTITY, 1, 'break', 'HKD', 0, 156, 0, 157, 1, 1), OLD_US])
        self.assertEqual(groups[0], (*HK, 'break', 2, None, 3, 156, 157, 1, 1, 0, 0, 0, 'match'))
        self.assertEqual([x[:4] for x in values(wb, 'Exceptions')], [('bank', ENTITY, '1', 'difference')])

    def test_unlinked_cash_kept_separate_from_bank_delta(self):
        s = stores()
        h, u = s['flows']
        s['flows'].extend([movement(h, 11, .50), movement(h, 12, -.20),
                           movement(u, 13, -.40), movement(u, 14, .40)])
        s['checkpoints'][1]['balance'] = 1.83
        r, wb, groups, rows = self.calculate(s)
        self.assertEqual(r['bankLinks'], {'linked': 2, 'unlinked': 4})
        self.assertEqual(values(wb, 'Bank checkpoints'), [
            (ENTITY, 1, 'break', 'HKD', 0, 206, 20, 183, -3, 3),
            (ENTITY, 2, 'pass', 'USD', 1010, 40, 43, 1007, 0, 3)])
        self.assertEqual(groups[0][9:], (186, 183, -3, 3, 2, 30, 0, 'match'))
        self.assertEqual(groups[1][9:], (1007, 1007, 0, 3, 2, 0, 0, 'match'))
        self.assertEqual({a[6]: a[7] for a in rows if a[9] == 'unlinked'},
                         {11: 50, 12: -20, 13: -40, 14: 40})
        self.assertEqual(len(values(wb, 'Journal')), 4)

    def test_gross_mismatch_even_when_net_and_balance_match(self):
        # Import-time receipts and payments are each one cent below the stored line amounts.
        s = stores()
        h = s['flows'][0]
        h.update(amount_rounded=1.57, amount_inputs=dict(amount=1.56, fx=7.8, amount_rounded=1.56, amount_usd=.20))
        s['flows'].append(movement(h, 91, -.16, amount_rounded=-.17,
                                   amount_inputs=dict(amount=-.16, fx=7.8, amount_rounded=-.16, amount_usd=-.02)))
        s['checkpoints'][1]['balance'] = 1.40
        r, wb, groups, rows = self.calculate(s)
        self.assertEqual(values(wb, 'Bank checkpoints')[0], (ENTITY, 1, 'pass', 'HKD', 0, 156, 16, 140, 0, 2))
        self.assertCountEqual([a[7] for a in rows if a[:5] == HK], [157, -17])
        self.assertEqual(groups[0][9:], (140, 140, 0, 2, 1, -17, 0, 'difference'))
        self.assertEqual(r['bankFlowCheck'], {'match': 1, 'difference': 1})

    def test_same_ids_isolated_by_book(self):
        s = stores()
        other = fixture.synthetic('Q', 'Parallel Beta', 2000, 5)
        other['vouchers'][1].update(no='BETA-02', source_ids=['1'])
        for store, records in other.items():
            s[store].extend(records)
        identity = dict(book_id='Q', entity='Parallel Beta')
        s['flows'].extend([movement(s['flows'][0], 1, 1.78, source_row=81, **identity),
                           movement(s['flows'][1], 2, -.05, source_row=82, **identity)])
        s['checkpoints'].extend([dict(cp, balance=bal, **identity)
                                 for cp, bal in zip(s['checkpoints'], (0, 1.78, 1, .95))])
        r, _, groups, rows = self.calculate(s)
        self.assertEqual(len(groups), 4)
        self.assertEqual(r['bankLinks'], {'linked': 3, 'unlinked': 1})
        self.assertEqual({(a[0], a[6]): (a[7], a[8], a[9], a[10]) for a in rows}, {
            (ENTITY, 1): (156, '2', 'linked', 'PAR-2'),
            (ENTITY, 2): (-3, '3', 'linked', '=1+2'),
            ('Parallel Beta', 1): (178, '81', 'linked', 'BETA-02'),
            ('Parallel Beta', 2): (-5, '82', 'unlinked', None)})

    def test_only_voucher_outside_period_and_previous_day_check(self):
        s = stores()
        h, u = s['flows']
        for v, ids in zip(s['vouchers'], ([1], [], [], [2])):
            v['source_ids'] = ids
        s['flows'].extend([movement(h, 11, 99, date='2026-01-31'),
                           movement(u, 12, -99, date='2026-03-01')])
        cp = s['checkpoints']
        cp.append(dict(cp[0], id=67, kind='ending', date='2026-01-31'))
        cp[2].update(id=68, kind='ending', date='2026-01-31')
        r, wb, groups, rows = self.calculate(s, full=True)
        self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
        self.assertEqual(groups[0][6:9], (2, 67, 3))
        self.assertEqual(groups[1][6:9], (68, None, 5))
        self.assertEqual(r['bankLinks'], {'outside': 2})
        self.assertEqual([a[5:] for a in rows], [
            (START, 1, 156, '2', 'outside', 'PAR-1'), (END, 2, -3, '3', 'outside', 'PAR-4')])
        self.assertEqual({a[1] for a in values(wb, 'Journal')}, {'PAR-2', '=1+2'})

    def test_multiple_journals_do_not_pick_a_winner(self):
        s = stores()
        s['vouchers'][0]['source_ids'] = [1]        # Outside and in-period.
        s['vouchers'][1]['source_ids'] = [1, 2]     # Two in-period vouchers for ID 2.
        r, wb, groups, rows = self.calculate(s)
        self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
        self.assertEqual(r['bankLinks'], {'ambiguous': 2})
        self.assertEqual([a[7] for a in rows], [156, -3])
        self.assertEqual([g[13:] for g in groups], [(0, 0, 1, 'match')]*2)

    def test_duplicate_and_missing_flow_ids(self):
        for kind in ('duplicate', 'cross_group', 'missing', 'empty', 'spaces'):
            with self.subTest(kind=kind):
                s = stores()
                h, u = s['flows']
                if kind == 'duplicate':
                    s['flows'].append(movement(h, 1, .10, row=55))
                elif kind == 'cross_group':
                    u['id'] = '1'
                elif kind == 'missing':
                    del h['id']
                else:
                    h['id'] = '' if kind == 'empty' else '  '
                    s['vouchers'][1]['source_ids'] = [h['id']]
                r, wb, groups, rows = self.calculate(s, tag='-' + kind)
                affected = rows if kind == 'cross_group' else [a for a in rows if a[:5] == HK]
                count = 2 if kind in ('duplicate', 'cross_group') else 1
                self.assertEqual(len(affected), count)
                for a in affected:
                    self.assertEqual((a[7], a[9], a[10]), (None, 'ambiguous', None))
                self.assertEqual(r['bankLinks']['ambiguous'], count)
                self.assertEqual(groups[0][9], None)
                self.assertEqual(groups[0][15:], (2 if kind == 'duplicate' else 1, 'gap'))
                if kind == 'duplicate':
                    self.assertEqual(values(wb, 'Bank checkpoints')[0],
                                     (ENTITY, 1, 'break', 'HKD', 0, 166, 0, 156, -10, 2))
                else:
                    self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])

    def test_missing_duplicate_or_invalid_voucher_id_retains_signed_amounts(self):
        for case, invalid in [('missing', None), ('duplicate', 2), ('padded', ' 2 '),
                              ('null', None), ('empty', ''), ('bom', '\ufeff'),
                              ('whitespace', '  '), ('boolean', True), ('fraction', 2.5)]:
            with self.subTest(case=case):
                s = stores()
                first, second = s['vouchers'][1:3]
                if case == 'missing':
                    del first['id']
                elif case in ('duplicate', 'padded'):
                    second['id'] = invalid
                else:
                    first['id'] = invalid
                r, wb, groups, rows = self.calculate(s, tag='-' + case, refs=self.refs)
                self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
                self.assertEqual(r['bankFlowCheck'], {'match': 2})
                self.assertEqual([(a[6], a[7]) for a in rows], [(1, 156), (2, -3)])
                # An unreliable voucher must not erase independently identifiable bank cash.
                affected = [1, 2] if case in ('duplicate', 'padded') else [1]
                for fid in affected:
                    row = next(a for a in rows if a[6] == fid)
                    self.assertEqual(row[9:], ('ambiguous', None))
                    group = next(g for g in groups if g[:5] == row[:5])
                    self.assertEqual(group[13:16], (0, 0, 1))
                self.assertIs(r['clear'], False)

    def assert_reference_matches(self, result):
        # A missing JE/TB or FX reference would make clear=False even without the new checks.
        for kind, total in [('bank', 2), ('voucher', 2), ('cashSource', 2), ('je', 4),
                            ('fx', 4), ('tb', 2), ('native', 2)]:
            self.assertEqual(result['stats'].get(kind), {'match': total}, kind)

    def test_blank_flow_id_with_explicit_rates_blocks_clear(self):
        s = stores()
        s['flows'][0]['id'] = '  '
        v = s['vouchers'][1]
        v['source_ids'] = ['  ']
        for line in v['lines']:
            line['source_flow_id'] = '  '
        r, _, groups, rows = self.calculate(s, refs=self.refs)
        self.assert_reference_matches(r)
        self.assertEqual((rows[0][7], rows[0][9], rows[0][10]), (None, 'ambiguous', None))
        self.assertEqual(groups[0][15:], (1, 'gap'))
        self.assertIs(r['clear'], False)

    def test_ambiguous_link_alone_blocks_clear(self):
        s = stores()
        s['vouchers'][0]['source_ids'] = [1]  # January also claims the February receipt.
        r, _, groups, rows = self.calculate(s, refs=self.refs)
        self.assert_reference_matches(r)
        self.assertEqual(r['bankFlowCheck'], {'match': 2})
        self.assertEqual(r['bankLinks'], {'ambiguous': 1, 'linked': 1})
        self.assertEqual(rows[0][7:], (156, '2', 'ambiguous', None))
        self.assertEqual(groups[0][9:], (156, 156, 0, 1, 0, 0, 1, 'match'))
        self.assertIs(r['clear'], False)

    def test_flow_check_gap_or_difference_alone_blocks_clear(self):
        # The legacy report and the saved cash rule use the valid import baseline.
        # Corrupt only the itemized rounded amount. Both flow IDs remain linked.
        for check, stored, cents in [('gap', 'not-an-amount', None), ('difference', 1.57, 157)]:
            with self.subTest(check=check):
                s = stores()
                h = s['flows'][0]
                h['amount_inputs'] = {k: h[k] for k in ('amount', 'fx', 'amount_rounded', 'amount_usd')}
                h['amount_rounded'] = stored
                r, wb, groups, rows = self.calculate(s, tag='-' + check, refs=self.refs)
                self.assert_reference_matches(r)
                self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
                self.assertEqual(r['bankLinks'], {'linked': 2})
                self.assertEqual(r['bankFlowCheck'], {'match': 1, check: 1})
                self.assertEqual(rows[0][7], cents)
                self.assertEqual(groups[0][16], check)
                self.assertIs(r['clear'], False)

    def test_unlinked_or_outside_alone_blocks_clear(self):
        # Only ID 99 needs review. Both statement balances, all four JE lines and both TB rows tie.
        for state in ('unlinked', 'outside'):
            with self.subTest(state=state):
                s = stores()
                s['flows'].append(movement(s['flows'][0], 99, .07, row=99))
                s['checkpoints'][1]['balance'] = 1.63
                if state == 'outside':
                    s['vouchers'][0]['source_ids'] = [99]
                r, wb, groups, rows = self.calculate(s, tag='-' + state, refs=self.refs)
                self.assert_reference_matches(r)
                self.assertIs(r['clear'], False)
                self.assertEqual(r['bankLinks'], {'linked': 2, state: 1})
                self.assertEqual(r['bankFlowCheck'], {'match': 2})
                self.assertEqual(groups[0][9:13], (163, 163, 0, 2))
                self.assertEqual(groups[0][13:15], (1, 7) if state == 'unlinked' else (0, 0))
                item = next(a for a in rows if a[6] == 99)
                self.assertEqual(item[7:], (7, '99', state, 'PAR-1' if state == 'outside' else None))
                self.assertEqual([x[:5] for x in values(wb, 'Exceptions')],
                                 [('bankLink', ENTITY, '1 / 99', 'gap', '99')])

    def test_malformed_flow_id_does_not_abort_export(self):
        for kind, bad in [('array', [1]), ('object', {'x': 1})]:
            with self.subTest(kind=kind):
                s = stores()
                s['flows'][0]['id'] = bad
                r, wb, groups, rows = self.calculate(s, tag='-' + kind, refs=self.refs)
                self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
                self.assertEqual((rows[0][7], rows[0][9], rows[0][10]), (None, 'ambiguous', None))
                self.assertEqual(groups[0][15:], (1, 'gap'))
                self.assertEqual(rows[1][7:], (-3, '3', 'linked', '=1+2'))
                self.assertIs(r['clear'], False)

    def test_malformed_fx_line_id_never_borrows_a_rate(self):
        for kind, bad in [('array', [1]), ('object', {'x': 1})]:
            with self.subTest(kind=kind):
                s = stores()
                for line in s['vouchers'][1]['lines']:
                    line['source_flow_id'] = bad
                r, wb, _, _ = self.calculate(s, tag='-' + kind, refs=self.refs_without_hkd_rate())
                self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
                records = values(wb, 'FX source check')
                self.assertEqual(len(records), 2)
                for row in records:
                    self.assertEqual(row[13:16], (None, None, None))
                    self.assertIn(row[16], ('gap', 'conflict', 'unpaired'))
                self.assertIs(r['clear'], False)

    def test_malformed_source_ids_cannot_link_individual_digits(self):
        s = stores()
        s['vouchers'][1]['source_ids'] = '12'
        s['vouchers'][2]['source_ids'] = []
        _, _, _, rows = self.calculate(s)
        self.assertEqual([(a[6], a[7], a[9], a[10]) for a in rows],
                         [(1, 156, 'unlinked', None), (2, -3, 'unlinked', None)])

    def test_missing_opening_ending_and_both(self):
        s = stores()
        s['checkpoints'] = [s['checkpoints'][1], s['checkpoints'][2]]
        s['flows'].append(movement(s['flows'][1], 71, -.12, acct='ZZ'))
        r, _, groups, _ = self.calculate(s)
        self.assertEqual(r['stats']['bank'], {'gap': 3})
        self.assertEqual(r['bankFlowCheck'], {'match': 3})
        self.assertEqual(groups, [
            (*HK, 'missing_opening', None, None, 3, None, 156, None, 1, 0, 0, 0, 'match'),
            (*US, 'missing_ending', 4, None, None, 1007, None, None, 1, 0, 0, 0, 'match'),
            (ENTITY, 3, BANK, 'ZZ', 'USD', 'missing_opening_and_ending', None, None, None,
             None, None, None, 1, 1, -12, 0, 'match')])

    def test_conflicting_opening_duplicate_ending(self):
        s = stores()
        cp = s['checkpoints']
        cp.extend([dict(cp[0], id=77, kind='ending', date='2026-01-31', balance=.01),
                   dict(cp[3], id=78)])
        r, _, groups, _ = self.calculate(s)
        self.assertEqual(r['stats']['bank'], {'gap': 2})
        self.assertEqual(groups[0][5:12], ('opening_conflict', None, None, 3, None, 156, None))
        self.assertEqual(groups[1][5:12], ('ending_conflict', 4, None, None, 1007, None, None))
        self.assertEqual(r['bankFlowCheck'], {'match': 2})

    def test_missing_amount_never_becomes_zero(self):
        s = stores()
        s['flows'][0].update(amount=None, amount_rounded=None)
        s['vouchers'][1]['source_ids'] = []
        _, _, groups, rows = self.calculate(s)
        self.assertEqual(groups[0][5:], ('invalid_amount', 2, None, 3, None, 156, None,
                                         1, 1, None, 0, 'gap'))
        self.assertIsNone(rows[0][7])

    def test_literal_excel_cells_and_source_coordinates(self):
        s = stores()
        for record in [s['flows'][0], *s['checkpoints'][:2]]:
            record.update(bank='=10+2', acct='=101')
        s['flows'][0].update(id='=33', source_id='=7+3', source_sheet='Rows', source_row=18)
        s['checkpoints'][0]['id'] = '=8'
        s['vouchers'][1]['source_ids'] = ['=33']
        _, wb, _, _ = self.calculate(s)
        for sheet, cells in [('Bank evidence', {'C2': '=10+2', 'D2': '=101', 'G2': '=8'}),
                             ('Bank activity', {'C2': '=10+2', 'D2': '=101', 'G2': '=33',
                                                'I2': '=7+3 / Rows / 18', 'K3': '=1+2'}),
                             ('Journal', {'B4': '=1+2'})]:
            for address, text in cells.items():
                cell = wb[sheet][address]
                self.assertEqual((cell.value, cell.data_type), (text, 's'))

    def test_stored_workflow_is_not_a_journal_link(self):
        s = stores()
        s['flows'][0].update(status='booked', include=False, voucher_id='QA-PLACEHOLDER')
        s['flows'][1].update(status='pending', include=True)
        for v in s['vouchers']:
            v['source_ids'] = []
        r, wb, groups, rows = self.calculate(s)
        self.assertEqual(r['bankUnlinked'], {'booked': 1, 'pending': 1})
        self.assertEqual(r['bankLinks'], {'unlinked': 2})
        self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
        self.assertEqual([g[14] for g in groups], [156, -3])
        self.assertEqual(values(wb, 'Bank link review'), [
            (*rows[0], 'booked', False, True), (*rows[1], 'pending', True, False)])

    def test_zero_override_distinguished_from_no_activity(self):
        s = stores()
        s['flows'] = [s['flows'][0]]
        s['flows'][0]['amount_rounded_override'] = 0
        s['checkpoints'][1]['balance'] = 0
        s['checkpoints'][3]['balance'] = 10.10
        r, wb, groups, rows = self.calculate(s)
        self.assertEqual(values(wb, 'Bank checkpoints'), [
            (ENTITY, 1, 'pass', 'HKD', 0, 0, 0, 0, 0, 1),
            (ENTITY, 2, 'pass', 'USD', 1010, 0, 0, 1010, 0, 0)])
        self.assertEqual([g[12] for g in groups], [1, 0])
        self.assertEqual([a[7] for a in rows], [0])
        self.assertEqual(r['bankFlowCheck'], {'match': 2})

    def refs_without_hkd_rate(self):
        # Clear only the exported HKD rate, to exercise source tracing on both JE lines.
        je = load_workbook(BytesIO(self.refs[1][1]))
        je.active['G2'].value = je.active['G3'].value = None
        buffer = BytesIO()
        je.save(buffer)
        je.close()
        return [self.refs[0], (self.refs[1][0], buffer.getvalue())]

    def test_bank_and_fx_require_valid_source_identity(self):
        import fx_trace
        refs = self.refs_without_hkd_rate()
        cases = [
            ('valid', 1, [1], 'linked', 'match'),
            ('spaces', '  ', ['  '], 'ambiguous', 'conflict'),
            ('string', '1', '12', 'unlinked', 'unpaired'),
            ('number', 1, 12, 'unlinked', 'unpaired'),
            ('repeat', 1, [1, 1], 'ambiguous', 'conflict'),
        ]
        for label, fid, ids, link, saved in cases:
            with self.subTest(case=label):
                s = stores()
                s['flows'][0]['id'] = fid
                v = s['vouchers'][1]
                v['source_ids'] = ids
                for line in v['lines']:
                    line['source_flow_id'] = fid
                # Malformed source_ids can prevent JE pairing upstream. Also test the
                # rate resolver with an explicit line to ensure it cannot lend a rate.
                evidence = fx_trace.Evidence(s)
                key = (ENTITY, 'PAR-2', START, '100', 'HKD', 'D', 156, 20)
                evidence.add(key, 'P', 'cash:2', 0, 'R2 / Parallel JE / 2')
                direct = dict(zip(fx_trace.FIELDS, evidence.rows[0]))
                if label == 'valid':
                    self.assertEqual((direct['Saved check'], direct['Saved rate']), ('match', '7.8'))
                else:
                    self.assertEqual((direct['Saved check'], direct['Business proof']), ('conflict', 'conflict'))
                    self.assertIsNone(direct['Saved rate'])
                r, wb, _, rows = self.calculate(s, tag='-' + label, refs=refs)
                self.assertEqual(rows[0][9], link)
                self.assertEqual(r['rateEvidence']['saved'], {saved: 2})
                self.assertEqual(r['rateEvidence']['daily'], {'gap': 2})
                sh = wb['FX source check']
                header = next(sh.values)
                lines = [dict(zip(header, line)) for line in values(wb, sh.title)]
                self.assertEqual(len(lines), 2)
                for line in lines:
                    self.assertEqual((line['Voucher'], line['Saved check']), ('PAR-2', saved))
                    if label == 'valid':
                        self.assertEqual((line['Saved rate'], line['Saved USD cents'],
                                          line['Saved less JE cents'], line['Business proof']),
                                         ('7.8', 20, 0, 'replayed'))
                    else:
                        for key in ('Saved rate', 'Saved USD cents', 'Saved less JE cents'):
                            self.assertIsNone(line[key])
                        self.assertIn(line['Business proof'], ('gap', 'conflict'))

    def test_dispatch_permissions_signature_and_no_postings(self):
        db = core.connect(':memory:')
        self.addCleanup(db.close)
        core.init(db)
        db.execute('insert into funds values(?,?)', (fixture.FUND, 'Synthetic bank test'))
        users = {}
        for role in fixture.ROLES:
            user = dict(id='TEST-' + role, name='QA-' + role, admin=int(role == 'admin'))
            users[role] = user
            db.execute('insert into users(id,name,admin) values(:id,:name,:admin)', user)
            if role != 'admin':
                db.execute('insert into grants values(?,?,?)', (user['id'], fixture.FUND, role))

        def encoded(changed=False):
            raw = fixture.snapshot(2, supported=True, wrong_balance=changed)
            return base64.b64encode(raw).decode('ascii')

        def dispatch(role, route, **extra):
            p = dict(fund=fixture.FUND, start=START, end=END, copy=original)
            p.update(extra)
            return business.dispatch(db, users[role], route, p)

        def denied(role, route, status, **extra):
            with self.assertRaises(core.Error) as ctx:
                dispatch(role, route, **extra)
            self.assertEqual(ctx.exception.status, status)

        original = encoded()
        before = db.total_changes
        audits = []
        for role in ('prepare', 'review'):
            preview = dispatch(role, 'shadow_preview')
            self.assertEqual(preview['bankLinks'], {'linked': 2})
            self.assertEqual(preview['bankFlowCheck'], {'match': 2})
            self.assertTrue({'bankActivity', 'bankEvidence', 'bankExceptions', 'banks', 'journal'}.isdisjoint(preview))
            signature = preview['signature']
            payload, filename = dispatch(role, 'shadow_book', signature=signature)
            self.assertEqual(filename, 'FundHarbor-Parallel-' + END + '.xlsx')
            wb = self.readback(payload, 'export-' + role)
            self.assertEqual(dict(values(wb, 'Evidence'))['signature'], signature)
            self.assertEqual(values(wb, 'Bank checkpoints'), [OLD_HK, OLD_US])
            self.assertEqual([x[9] for x in values(wb, 'Bank evidence')], [156, 1007])
            self.assertEqual([x[7] for x in values(wb, 'Bank activity')], [156, -3])
            audits.append((users[role]['id'], '历史副本核对导出', END, fixture.FUND, signature))

        for role in ('ir', 'read', 'admin'):
            for path in ('shadow_preview', 'shadow_book'):
                with self.subTest(role=role, path=path):
                    denied(role, path, 403, signature=signature)
        stale = stores()
        stale['vouchers'][1]['source_ids'] = []
        changed = base64.b64encode(encode_stores(stale)).decode('ascii')
        unmatched = dispatch('review', 'shadow_preview', copy=changed)
        self.assertEqual(unmatched['bankLinks'], {'linked': 1, 'unlinked': 1})
        self.assertTrue({'bankActivity', 'bankEvidence', 'bankExceptions'}.isdisjoint(unmatched))
        denied('review', 'shadow_book', 409, signature=signature, copy=changed)
        denied('prepare', 'shadow_book', 409, signature=signature, copy=encoded(True))
        denied('review', 'shadow_book', 409, signature='0'*64)
        denied('review', 'shadow_preview', 403, fund='OTHER')

        def revoked(role):
            self.assertEqual(role, 'review')
            raise core.Error(403, 'Synthetic revocation')

        denied('review', 'shadow_book', 403, signature=signature, _recheck=revoked)
        self.assertEqual([tuple(x) for x in db.execute(
            'select actor,action,ref,fund,note from audit order by seq')], audits)
        self.assertEqual(db.total_changes - before, 2)
        for table in ('postings', 'actions', 'revisions'):
            self.assertEqual(db.execute('select count(*) from ' + table).fetchone()[0], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
