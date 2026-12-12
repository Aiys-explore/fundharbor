"""Confirm the draft-only interface against an in-memory Office double, never a mailbox."""
from unittest import TestCase
from unittest.mock import patch,MagicMock
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import office,office_worker

class TestDraft(TestCase):
    def exercise(self,variant):
        payload=b'approved synthetic attachment'
        meta=dict(subject='示例基金 01',address='test@example.invalid',body='核对稿\n请查收')
        app=MagicMock()
        mail=app.CreateItem.return_value
        mail.Sent=False
        mail.EntryID='mock-id'
        mail.CC=''
        mail.BCC=''
        mail.Recipients.Count=1
        mail.Attachments.Count=1
        mail.Attachments.Item.return_value.SaveAsFile.side_effect=lambda f:Path(f).write_bytes(b'wrong' if variant=='wrong' else payload)
        app.Session.GetItemFromID.return_value=mail
        if variant=='unknown':mail.Save.side_effect=OSError()
        if variant=='invalid':mail.BCC='hidden@example.invalid'
        def local_worker(mode,folder):
            self.assertEqual(mode,'draft')
            with patch.object(office_worker.com,'Dispatch',return_value=app):
                try:office_worker.save(folder)
                except (ValueError,OSError):return MagicMock(returncode=1)
            return MagicMock(returncode=0)
        with patch.object(office,'execute',side_effect=local_worker):
            result=office.outlook(meta,payload,'Test')
        self.assertFalse(mail.Send.called)
        self.assertEqual(mail.Save.call_count,0 if variant=='invalid' else 1)
        self.assertEqual(mail.InternetCodepage,65001)
        return result

    def test_job_folder_and_attachment_fail_before_any_mailbox_access(self):
        for target in ('office.job_folder','pathlib.Path.write_bytes','pathlib.Path.write_text'):
            with self.subTest(stage=target),patch(target,side_effect=PermissionError()),patch.object(office,'execute') as execute:
                self.assertEqual(office.outlook(dict(address='test@example.invalid',subject='test',body='test'),
                                                b'example','Test'),'failed')
                execute.assert_not_called()

    def test_storage_cannot_prove_absence_after_worker_starts(self):
        def interrupted(*args):
            raise PermissionError()
        normal=Path.stat
        def deny_marker(path,*args,**kwargs):
            if path.name=='intent':raise PermissionError()
            return normal(path,*args,**kwargs)
        with patch.object(office,'execute',side_effect=interrupted) as execute, patch.object(Path,'stat',deny_marker):
            self.assertEqual(office.outlook(dict(address='test@example.invalid',subject='test',body='test'),
                                            b'example','Test'),'unknown')
            execute.assert_called_once()

    def test_draft_readback(self):
        self.assertEqual(self.exercise('valid'),'saved')
        self.assertEqual(self.exercise('wrong'),'unknown')
    def test_draft_interrupted(self):
        self.assertEqual(self.exercise('unknown'),'unknown')
        self.assertEqual(self.exercise('invalid'),'failed')

