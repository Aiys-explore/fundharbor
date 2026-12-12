"""FundHarbor 0.6 A01–A03. Run by discovery with -s tests -p test_roles_a.py."""
import hashlib
import json
import secrets
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

import test_http


class TestRolesA(unittest.TestCase):
    # Use only the fixture methods. Importing TestLocal into module scope would
    # also let unittest discover its unrelated tests.
    start = test_http.TestLocal.start
    stop = staticmethod(test_http.TestLocal.stop)
    setup_org = test_http.TestLocal.setup_org
    team = test_http.TestLocal.team
    approved = test_http.TestLocal.approved

    def setUp(self):
        evidence = test_http.ROOT / '.qa' / 'role-a'
        evidence.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=evidence, prefix='case-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / '虚构机构 A'
        self.start()
        self.team()
        self.interest = self.approved(
            'interest', name='虚构机构甲', code='LP-A', kind='LP', commit='10000',
            rate='0', clause='测试合同 A 第 1 条', effective='2026-01-01')

    def kyc(self, number, **changes):
        data = dict(type='kyc', number=number, day='2026-02-01', ref='测试依据 A',
                    interest=self.interest, category='entity', owners='A-UBO-73XD',
                    signer='虚构签署人甲', identity='A-ID-64QH', suitability='测试匹配',
                    clearance='passed',screening='A-SCREEN-58VN', signed='2026-01-31', expires='2026-03-31')
        return dict(data, **changes)

    def records(self, client=None, fund=None):
        result = (client or self.rev).post('ops', fund=fund or self.f, asof='2026-06-30')
        return result['records']

    def signature(self, data, maker=None):
        result = (maker or self.prep).post('op_preview', fund=self.f, data=data)
        self.assertTrue(result['signature'])
        return result['signature']

    def submit(self, data, maker=None):
        maker = maker or self.prep
        item = maker.post('op_submit', fund=self.f, data=data, signature=self.signature(data, maker))
        self.assertEqual((item['status'], item['creator'], item['number']),
                         ('pending', maker.uid, data['number']))
        return item

    def decision(self, item, accept=True, note=''):
        return dict(fund=self.f, id=item['id'], version=item['version'], accept=accept, note=note)

    def approve(self, item):
        result = self.rev.post('op_review', **self.decision(item))
        self.assertEqual((result['id'], result['status'], result['reviewer'], result['version']),
                         (item['id'], 'approved', self.rev.uid, item['version'] + 1))
        return result

    def call_input(self, due):
        quarter = (int(due[5:7]) - 1) // 3 + 1
        return dict(fund=self.f, number='CALL-A', fee=False, investment='123.45',
                    quarter=f'{due[:4]}-Q{quarter}', due=due)

    def call_allowed(self, due):
        result = self.prep.post('preview', **self.call_input(due))
        self.assertEqual(result['total'], 12345)
        self.assertEqual([(r['interest'], r['due']) for r in result['rows']],
                         [(self.interest, 12345)])
        self.assertTrue(result['signature'])

    def call_blocked(self, due):
        why = self.reject(self.prep, 'preview', **self.call_input(due))
        self.assertIn('KYC', why)

    def reject(self, client, path, **params):
        # Client.post reports mismatches as (path, expected, actual, body).
        # Never retry a write just to check a second allowed error code.
        try:
            reply = client.post(path, 409, **params)
        except AssertionError as exc:
            endpoint, _, actual, body = exc.args[0]
            if endpoint != path or actual != 422 or not body:
                raise
            return body
        self.assertTrue(reply['error'])
        return reply['error']

    def test_a01_required_fields_and_dates(self):
        data = self.kyc('A01')
        signature = self.signature(data)
        for field in ('interest', 'category', 'owners', 'signer', 'identity', 'suitability',
                      'screening', 'clearance', 'signed', 'expires', 'day', 'number', 'ref'):
            with self.subTest(missing=field):
                incomplete = data.copy()
                del incomplete[field]
                self.prep.post('op_preview', 422, fund=self.f, data=incomplete)
        for field, value in [('category', 'unknown'), ('owners', '  '), ('identity', '  '),
                             ('screening', '  '), ('signed', '2026-02-02'),
                             ('expires', '2026-01-31'), ('expires', '2026-02-30')]:
            with self.subTest(field=field, value=value):
                self.prep.post('op_preview', 422, fund=self.f, data=dict(data, **{field: value}))
        self.reject(self.prep, 'op_submit', fund=self.f,
                    data=dict(data, owners=''), signature=signature)
        self.assertEqual(self.records(), [])

    def test_a01_clearance_and_evidence_hash(self):
        fingerprint = hashlib.sha256(b'fictional KYC evidence A01').hexdigest()
        valid = self.kyc('A01-CHECK', evidenceHash=fingerprint)
        signature = self.signature(valid)
        missing = valid.copy()
        del missing['clearance']
        invalid = [
            ('missing clearance', missing, 'clearance|筛查'),
            ('failed clearance', dict(valid, clearance='failed'), 'clearance|筛查'),
            ('short hash', dict(valid, evidenceHash=fingerprint[:-1]), 'hash|指纹'),
            ('long hash', dict(valid, evidenceHash=fingerprint + '0'), 'hash|指纹'),
            ('non-hex hash', dict(valid, evidenceHash='g' + fingerprint[1:]), 'hash|指纹'),
        ]
        for case, data, reason in invalid:
            # A previously valid signature must not admit an invalid submission.
            for path, extra in [('op_preview', {}), ('op_submit', {'signature': signature})]:
                with self.subTest(case=case, path=path):
                    error = self.prep.post(path, 422, fund=self.f, data=data, **extra)
                    self.assertRegex(error['error'].lower(), reason)
        self.assertEqual(self.records(), [])
        self.call_blocked('2026-02-01')
        pending = self.prep.post('op_submit', fund=self.f, data=valid, signature=signature)
        self.approve(pending)
        [saved] = self.records()
        fields = saved['payload']['data']
        self.assertEqual((fields['clearance'], fields['evidenceHash']), ('passed', fingerprint))
        self.call_allowed('2026-02-01')

    def test_a01_only_approved_contract_can_enter_kyc(self):
        pending = self.prep.post('interest', fund=self.f, name='虚构乙', code='LP-B', kind='LP',
                                 commit='500', rate='0', clause='测试合同 B', effective='2026-01-01')
        data = self.kyc('A01-B', interest=pending['id'], category='person', owners='')
        self.prep.post('op_preview', 404, fund=self.f, data=data)
        self.rev.post('decision', **self.decision(pending))
        self.signature(data)

    def test_a01_call_requires_approved_kyc(self):
        self.call_blocked('2026-02-01')
        pending = self.submit(self.kyc('A01-C'))
        self.call_blocked('2026-02-01')
        self.approve(pending)
        self.call_blocked('2026-01-31')
        self.call_allowed('2026-02-01')

    def test_a01_kyc_is_specific_to_each_contract(self):
        self.approve(self.submit(self.kyc('A01-LP-A')))
        self.call_allowed('2026-03-31')
        second = self.approved('interest', name='虚构机构乙', code='LP-B', kind='LP',
                               commit='10000', rate='0', clause='测试合同 B', effective='2026-01-01')
        self.call_blocked('2026-03-31')
        other = self.kyc('A01-LP-B', interest=second, owners='B-UBO', identity='B-ID')
        self.approve(self.submit(other))
        result = self.prep.post('preview', **self.call_input('2026-03-31'))
        self.assertEqual(result['total'], 12345)
        self.assertCountEqual([(r['interest'], r['due']) for r in result['rows']],
                              [(self.interest, 6173), (second, 6172)])

    def test_a02_changed_data_and_repeated_submission(self):
        data = self.kyc('A02-SIGN')
        signature = self.signature(data)
        self.prep.post('op_submit', 409, fund=self.f, signature=signature,
                       data=dict(data, identity='A-ID-CHANGED'))
        self.assertEqual(self.records(), [])
        item = self.prep.post('op_submit', fund=self.f, signature=signature, data=data)
        self.prep.post('op_submit', 409, fund=self.f, signature=signature, data=data)
        self.rev.post('decision', 403, **self.decision(item))
        self.approve(item)
        [saved] = self.records()
        self.assertEqual(saved['payload']['data']['identity'], data['identity'])

    def test_a02_review_requires_integer_version_and_boolean_decision(self):
        item = self.submit(self.kyc('A02-TYPE'))
        correct = self.decision(item)
        # Use the same integer version contract as the existing decision API.
        for value in ({'accept': 1}, {'version': '1'}, {'version': 0}, {'version': True}):
            with self.subTest(change=value):
                self.reject(self.rev, 'op_review', **dict(correct, **value))
        [saved] = self.records()
        self.assertEqual((saved['status'], saved['version']), ('pending', item['version']))
        self.approve(item)

    def test_a02_return_reason_correction_and_expiry(self):
        pending = self.submit(self.kyc('A02-1'))
        self.prep.post('op_review', 403, **self.decision(pending))
        for note in ('', '   '):
            with self.subTest(note=note):
                self.rev.post('op_review', 422, **self.decision(pending, False, note))
        reason = '请补正签署人资料'
        returned = self.rev.post('op_review', **self.decision(pending, False, reason))
        self.assertEqual((returned['status'], returned['reviewer'], returned['note']),
                         ('returned', self.rev.uid, reason))
        self.rev.post('op_review', 409, **self.decision(returned))
        self.call_blocked('2026-03-31')
        fixed = self.submit(self.kyc('A02-2', signer='虚构签署人乙'))
        self.assertNotEqual(fixed['id'], returned['id'])
        self.call_blocked('2026-03-31')
        self.approve(fixed)
        self.call_allowed('2026-03-31')
        self.call_blocked('2026-04-01')
        self.assertCountEqual([(r['number'], r['status']) for r in self.records()],
                              [('A02-1', 'returned'), ('A02-2', 'approved')])

    def test_a02_renewal_preserves_history_and_gap(self):
        first = self.approve(self.submit(self.kyc('A02-OLD')))
        for day in ('2026-01-31', '2026-02-01'):
            with self.subTest(renewal_day=day):
                self.prep.post('op_preview', 409, fund=self.f,
                               data=self.kyc('A02-EARLY', day=day, expires='2026-06-30'))
        renewal = self.submit(self.kyc('A02-NEW', day='2026-04-02', signed='2026-04-01',
                                      expires='2026-06-30', identity='A-ID-RENEWED'))
        self.call_allowed('2026-03-31')
        self.call_blocked('2026-04-02')
        second = self.approve(renewal)
        self.call_allowed('2026-03-31')
        self.call_blocked('2026-04-01')
        self.call_allowed('2026-04-02')
        self.call_allowed('2026-06-30')
        self.call_blocked('2026-07-01')
        self.assertCountEqual(
            [(r['id'], r['number'], r['status'], r['payload']['day'], r['payload']['data']['expires'],
              r['payload']['data']['identity']) for r in self.records()],
            [(first['id'], 'A02-OLD', 'approved', '2026-02-01', '2026-03-31', 'A-ID-64QH'),
             (second['id'], 'A02-NEW', 'approved', '2026-04-02', '2026-06-30', 'A-ID-RENEWED')])

    def test_a02_two_reviewers_one_commit(self):
        other = self.make('虚构复核乙', 'review')
        pending = self.submit(self.kyc('A02-RACE'))
        gate = Barrier(2, timeout=10)

        def review(client):
            gate.wait()
            try:
                result = client.post('op_review', **self.decision(pending))
            except AssertionError as exc:
                if exc.args[0][:3] != ('op_review', 200, 409):
                    raise
                return 409, client.uid
            self.assertEqual(result['reviewer'], client.uid)
            return 200, client.uid

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(review, [self.rev, other]))
        self.assertCountEqual([status for status, _ in outcomes], [200, 409])
        winner = dict(outcomes)[200]
        [saved] = self.records()
        self.assertEqual((saved['id'], saved['reviewer'], saved['status'], saved['version']),
                         (pending['id'], winner, 'approved', pending['version'] + 1))
        self.rev.post('op_review', 409, **self.decision(saved))
        self.call_allowed('2026-03-31')

    def test_a03_role_matrix(self):
        read = self.make('虚构只读', 'read')
        ir = self.make('虚构分发', 'ir')
        data = self.kyc('A03-ROLE')
        signature = self.signature(data)
        restricted = [('read', read), ('ir', ir), ('admin', self.admin)]
        for role, client in restricted + [('review', self.rev)]:
            with self.subTest(role=role, operation='preview'):
                client.post('op_preview', 403, fund=self.f, data=data)
            with self.subTest(role=role, operation='submit'):
                client.post('op_submit', 403, fund=self.f, data=data, signature=signature)
        self.assertEqual(self.records(), [])
        pending = self.prep.post('op_submit', fund=self.f, data=data, signature=signature)
        for role, client in restricted:
            with self.subTest(role=role, operation='review'):
                client.post('op_review', 403, **self.decision(pending))
            with self.subTest(role=role, operation='report'):
                client.post('op_report', 403, fund=self.f, asof='2026-03-31')
        ir.post('ops', 403, fund=self.f, asof='2026-03-31')
        self.approve(pending)

    def test_a03_confidential_fields_in_ops_and_state(self):
        read = self.make('虚构查阅', 'read')
        ir = self.make('虚构分发', 'ir')
        data = self.kyc('A03-MASK')
        pending = self.submit(data)
        for phase in ('pending', 'approved'):
            if phase == 'approved':
                self.approve(pending)
            [source] = self.records()
            self.assertEqual(source['status'], phase)
            for field in ('identity', 'owners', 'screening'):
                self.assertEqual(source['payload']['data'][field], data[field])
            # Scan the complete decoded responses, including people and audit history.
            for role, client, endpoint in [('read', read, 'ops'), ('read', read, 'state'),
                                           ('ir', ir, 'state')]:
                with self.subTest(phase=phase, role=role, endpoint=endpoint):
                    params = {'asof': '2026-06-30'} if endpoint == 'ops' else {}
                    view = client.post(endpoint, fund=self.f, **params)
                    if endpoint == 'ops':
                        self.assertIsInstance(view['records'], list)
                    body = json.dumps(view, ensure_ascii=False)
                    for field in ('identity', 'owners', 'screening'):
                        self.assertNotIn(data[field], body, f'{phase} {role} {endpoint} leaked {field}')

    def test_a03_unauthorized_fund(self):
        data = self.kyc('A03-SCOPE')
        signature = self.signature(data)
        for path, params in [('ops', dict(asof='2026-03-31')), ('op_preview', dict(data=data)),
                             ('op_submit', dict(data=data, signature=signature)),
                             ('op_report', dict(asof='2026-03-31'))]:
            with self.subTest(operation=path):
                self.prep.post(path, 403, fund=self.other, **params)
        pending = self.prep.post('op_submit', fund=self.f, data=data, signature=signature)
        self.rev.post('op_review', 403, **dict(self.decision(pending), fund=self.other))
        self.approve(pending)

    def new_account(self, name, fund, role):
        password = secrets.token_urlsafe(24)
        uid = self.admin.post('user', user=name, password=password)['id']
        self.admin.post('grant', fund=fund, uid=uid, role=role)
        client = test_http.Client(self.url)
        client.uid = uid
        client.post('login', user=name, password=password)
        return client, password

    def test_a03_other_fund_cannot_use_contract_or_decide_record(self):
        maker, _ = self.new_account('虚构乙经办', self.other, 'prepare')
        checker, _ = self.new_account('虚构乙复核', self.other, 'review')
        data = self.kyc('A03-FOREIGN')
        pending = self.submit(data)
        self.assertEqual(self.records(checker, self.other), [])
        maker.post('op_preview', 404, fund=self.other, data=data)
        checker.post('op_review', 404, **dict(self.decision(pending), fund=self.other))
        self.approve(pending)
        self.assertEqual(self.records(checker, self.other), [])

    def test_a03_role_change_keeps_creator_identity(self):
        name = '虚构转岗经办'
        maker, password = self.new_account(name, self.f, 'prepare')
        pending = self.submit(self.kyc('A03-SWITCH'), maker)
        self.admin.post('grant', fund=self.f, uid=maker.uid, role='review')
        maker.post('op_review', 401, **self.decision(pending))
        maker.post('login', user=name, password=password)
        state = maker.post('state', fund=self.f)
        self.assertEqual((state['id'], state['role']), (pending['creator'], 'review'))
        maker.post('op_review', 403, **self.decision(pending))
        self.rev.post('op_review', 409, asUser=maker.uid, **self.decision(pending))
        [current] = self.records()
        self.assertEqual((current['status'], current['version']), ('pending', pending['version']))
        self.approve(pending)
        self.call_allowed('2026-03-31')
