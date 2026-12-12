"""D07: operator reconciliation cannot perform another Office call or resend a document."""
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Event
import test_outlook_controls as controls

class Reconcile(unittest.TestCase):
    approve=controls.TestOutlookControls.approve
    submit=controls.TestOutlookControls.submit
    def enterContext(self,cm):
        if isinstance(cm,controls.ThreadingHTTPServer):self.http=cm
        return super().enterContext(cm)
    def setUp(self):
        controls.TestOutlookControls.setUp(self)
        self.approve()
        self.evidence=dict(self.cmd,hash=self.sha,conclusion='absent',ref='Q-101 synthetic folder check',confirmed=True)
    def unknown(self):
        self.outlook.side_effect=['unknown']
        self.assertEqual(self.ir.post('outlook',**self.request),dict(draft='unknown'))
    def confirm(self,cid,accept=True,who=None,status=200):
        return (who or self.rev).post('draft_decision',status,**self.cmd,hash=self.sha,confirmed=True,check=cid,
                              accept=accept,reason='Q-102 synthetic second check')
    def test_recover_by_new_revision_only(self):
        self.unknown()
        self.prep.post('draft_check',403,**self.evidence)
        self.rev.post('draft_check',403,**self.evidence)
        self.ir.post('draft_check',409,**dict(self.evidence,hash='0'*64))
        for fields in ({'ref':' '},{'confirmed':1},{'conclusion':'failed'}):
            self.ir.post('draft_check',422,**dict(self.evidence,**fields))
        proposed=self.ir.post('draft_check',**self.evidence)
        self.ir.post('draft_check',409,**self.evidence)
        self.confirm(proposed['id'],who=self.ir,status=403)
        self.assertEqual(self.confirm(proposed['id'])['draft'],'manual_absent')
        self.confirm(proposed['id'],status=409)
        self.ir.post('outlook',409,**self.request)
        self.ir.post('mail_plan',409,fund=self.fixture.f,ids=[self.cmd['id']])
        self.ir.post('artifact',409,**self.cmd,format='eml')
        self.assertEqual(self.outlook.call_count,1)
        v=self.prep.post('assemble',**dict(self.inputs,previous=self.cmd['id']))
        self.assertEqual(v['rev'],2)
        self.assertEqual(v['status'],'prepared')
    def test_pending_found_rejected_and_rechecked(self):
        self.unknown()
        old=self.ir.post('draft_check',**self.evidence)
        self.assertEqual(self.confirm(old['id'],False)['draft'],'unknown')
        self.ir.post('outlook',409,**self.request)
        current=self.ir.post('draft_check',**dict(self.evidence,conclusion='found'))
        self.confirm(old['id'],status=409)
        self.assertEqual(self.confirm(current['id'])['draft'],'manual_saved')
        self.ir.post('outlook',409,**self.request)
        self.ir.post('draft_check',409,**self.evidence)
        self.assertEqual(self.outlook.call_count,1)
    def test_regrant_no_one_person_signoff(self):
        self.unknown()
        item=self.ir.post('draft_check',**self.evidence)
        from team import today
        duty=self.fixture.admin.post('duty_grant',uid=self.ir.uid,fund=self.fixture.f,role='review',
                     scope='delivery',start=today(),end=today(),reason='temporary reviewer')
        self.ir.post('switch_duty',fund=self.fixture.f,id=duty['id'])
        self.confirm(item['id'],who=self.ir,status=403)
        self.confirm(item['id'])
        self.assertEqual(self.outlook.call_count,1)
    def test_inflight_blocks_confirmation(self):
        entered,release=Event(),Event()
        def hold(*args):
            entered.set()
            self.assertTrue(release.wait(12))
            return 'saved'
        self.outlook.side_effect=hold
        with ThreadPoolExecutor(1) as pool:
            creating=pool.submit(self.ir.post,'outlook',**self.request)
            try:
                self.assertTrue(entered.wait(5))
                self.ir.post('draft_check',409,**self.evidence)
            finally:release.set()
            self.assertEqual(creating.result(timeout=12)['draft'],'saved')
        self.ir.post('draft_check',409,**self.evidence)
        self.assertEqual(self.outlook.call_count,1)
