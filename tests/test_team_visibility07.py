r"""A07 临时岗位读取权限。仅空白合成库、回环 HTTP 和本地 PDF 排版。

从仓库根执行 runtime\python.exe -B -m unittest discover -s tests -p test_team_visibility07.py -v
每次在 .qa/team-visibility7/run-* 留下 HTTP 状态和预期/观察，不记录回复原文。
"""
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import test_http
import test_team07 as team


QA = test_http.ROOT / '.qa' / 'team-visibility7'
KYC = {key: 'QA07-KYC-' + key.upper() + '-DOC' for key in
       ('ref', 'bank', 'account', 'identity', 'signer', 'owners', 'suitability', 'screening')}
OUTSIDE_DELIVERY = ('reporting', 'ledger', 'operations', 'investor')


class TestTeamVisibility07(team.TeamCase):
    qa_root = QA
    op = team.TestTeam07.op

    def setUp(self):
        self.qa_root.mkdir(parents=True, exist_ok=True)
        prefix = datetime.now(team.SHANGHAI).strftime('run-%Y%m%d-%H%M%S-')
        run = Path(tempfile.mkdtemp(dir=self.qa_root, prefix=prefix))
        print('A07', run.relative_to(test_http.ROOT), flush=True)
        # TeamCase places both its temporary database and its HTTP trace under evidence.
        with patch.object(team, 'evidence', run, create=True):
            super().setUp()
        self.observations = run / 'observations.jsonl'
        self.seed()

    def check(self, name, observed, expected):
        # Keep collecting the other endpoints even after an unexpected 200.
        with self.subTest(case=self.case, check=name):
            row = dict(case=self.case, check=name, expected=expected, observed=observed,
                       passed=observed == expected)
            with self.observations.open('a', encoding='utf-8') as out:
                print(json.dumps(row, ensure_ascii=False), file=out)
            self.assertEqual(observed, expected)

    def seed(self):
        self.holders = []
        self.kyc_ids = set()
        for index in range(2):
            holder = self.api(self.prep, 'interest', **team.interest(f'VIS-LP{index}'))
            self.approve(self.rev, holder)
            self.holders.append(holder['id'])
            # Bank and account references belong to the KYC input, not a payment.
            data = dict(type='kyc', number=f'VIS-KYC{index}', day='2026-01-01',
                        category='entity', interest=holder['id'], signed='2026-01-01',
                        expires='2029-12-31', clearance='passed', **KYC)
            sig = self.api(self.prep, 'op_preview', data=data)['signature']
            item = self.api(self.prep, 'op_submit', data=data, signature=sig)
            self.approve(self.rev, item)
            self.kyc_ids.add(item['id'])

        args = dict(number='VIS-CC', investment='100', fee=False, quarter='2026-Q1', due=team.END)
        sig = self.api(self.prep, 'preview', **args)['signature']
        call = self.api(self.prep, 'capital', **args, signature=sig)
        self.approve(self.rev, call)
        self.capital = call['id']

        manual = self.api(self.prep, 'manual', **team.manual('VIS-MANUAL'))
        self.manual_id = manual['id']
        self.post(self.rev, self.approve(self.rev, manual))
        plan = self.op('plan', 'VIS-PLAN', '2026-01-01', settle=True, name='合成服务费',
                       vendor='合成公司', start='2026-01-01', end=team.END,
                       frequency='month', method='fixed', amount='240')
        accrual = self.op('accrue', 'VIS-ACCRUE', settle=True, plan=plan['id'], period=team.END)
        self.linked_id = accrual['id']

        self.mail = {}
        old = self.packet(0, 'superseded', approve=True)
        pending = self.packet(0, 'pending', previous=old)
        approved = self.packet(1, 'approved', approve=True)
        self.packets = {'superseded': old, 'pending': pending, 'approved': approved}

    def packet(self, index, label, *, approve=False, previous=None):
        fields = dict(address=f'to-{label}@example.invalid', cc=f'cc-{label}@example.invalid',
                      bcc=f'bcc-{label}@example.invalid', body='QA07-BODY-' + label)
        self.mail[label] = fields
        contact = dict(interest=self.holders[index], previous=previous, address=fields['address'],
                       cc=[fields['cc']], bcc=[fields['bcc']])
        params = dict(capital=self.capital, engine='local', contacts=[contact], body=fields['body'])
        sig = self.api(self.prep, 'batch_plan', **params)['signature']
        job = self.api(self.prep, 'batch_start', **params, signature=sig)
        row = self.api(self.prep, 'batch_step', job=job['id'], index=0)
        self.assertEqual(row['status'], 'pending')
        if approve:
            signed = self.api(self.rev, 'sign', id=row['packet'], hash=row['hash'], accept=True)
            self.assertEqual(signed['status'], 'approved')
        return row['packet']

    def state_checks(self, state, scope):
        # Scan the entire response too, including audit history and nested mail merge values.
        text = json.dumps(state, ensure_ascii=False)
        packets = state.get('packets', [])
        shown = [status for status, key in self.packets.items()
                 if any(p['id'] == key and p['status'] == status for p in packets)]
        mail = [f'{status}.{name}' for status, fields in self.mail.items()
                for name, marker in fields.items() if marker in text]
        if scope in OUTSIDE_DELIVERY:
            hidden = [s for s in ('pending', 'superseded')
                      if self.packets[s] in text or any(p.get('status') == s for p in packets)]
            self.check('state 未核准及历史文件', hidden, [])
            self.check('state 收件、抄送、密送和正文', mail, [])
        elif scope == 'delivery':
            self.check('state 当前分发', [s for s in shown if s != 'superseded'], ['pending', 'approved'])
        elif scope == 'all':
            self.check('state 分发版本', shown, list(self.packets))
            self.check('state 邮件字段数', len(mail), sum(map(len, self.mail.values())))

        if scope in ('reporting', 'delivery'):
            self.check('state 手工凭证', any(r['kind'] == 'manual' for r in state.get('items', []))
                       or self.manual_id in text, False)
            self.check('state linkedJournals', bool(state.get('linkedJournals')) or self.linked_id in text, False)
        if scope == 'all':
            self.check('state 手工凭证', self.manual_id in [r['id'] for r in state['items']], True)
            self.check('state linkedJournals', self.linked_id in [r['id'] for r in state['linkedJournals']], True)
        if scope == 'operations':
            self.check('state KYC 原始字段', [k for k, v in KYC.items() if v in text], [])

    def endpoint(self, client, path, expected, **params):
        result = self.api(client, path, allowed=range(100, 600), **params)
        status = result if isinstance(result, int) else 200
        self.check(path + ' HTTP', status, expected)
        return result if status == expected == 200 else None

    def access_checks(self, client, scope):
        denied = scope in ('reporting', 'delivery')
        if denied or scope in ('ledger', 'all'):
            ledger = self.endpoint(client, 'ledger', 403 if denied else 200, month=team.MONTH)
            if ledger is not None:
                self.check('ledger 已过账手工凭证', self.manual_id in [r['item'] for r in ledger['entries']], True)
        if denied or scope in ('operations', 'investor', 'all'):
            ops = self.endpoint(client, 'ops', 403 if denied else 200, asof=team.END)
            if ops is None:
                return
            self.check('ops 投资人', sorted(r['id'] for r in ops['people']) == sorted(self.holders), True)
            if scope in ('operations', 'all'):
                self.check('ops 费用计提', self.linked_id in [r['id'] for r in ops['records']], True)
                kyc_count = sum(r['id'] in self.kyc_ids or r['payload'].get('type') == 'kyc'
                                for r in ops['records'])
                self.check('ops KYC 记录数', kyc_count, 0 if scope == 'operations' else len(self.kyc_ids))
                text = json.dumps(ops, ensure_ascii=False)
                self.check('ops KYC 原始字段', [k for k, v in KYC.items() if v in text],
                           [] if scope == 'operations' else list(KYC))

    def test_temporary_role_visibility_and_restore(self):
        for base, role in [('review', 'prepare'), ('prepare', 'review')]:
            user = self.make('合成代岗-' + role, base)
            self.labels[user] = base + '→' + role
            duties = {scope: self.grant(user, role=role, scope=scope)
                      for scope in (*OUTSIDE_DELIVERY, 'delivery', 'all')}
            # End on a restricted scope so restoring base really exercises the switch.
            for scope in ('基础', 'all', 'ledger', 'investor', 'operations', 'reporting', 'delivery', '切回'):
                self.case = f'{base}→{role} / {scope}'
                with self.subTest(case=self.case):
                    duty = duties.get(scope, '')
                    if scope != '基础':
                        self.switch(user, duty)
                    active, domain = (role, scope) if duty else (base, 'all')
                    state = self.capacity(user, base, active, duty, domain)
                    self.state_checks(state, domain)
                    self.access_checks(user, domain)


if __name__ == '__main__':
    unittest.main(verbosity=2)
