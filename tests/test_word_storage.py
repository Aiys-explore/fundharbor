"""No desktop applications or existing documents in this suite."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch, MagicMock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import office, office_worker, pythoncom
from core import Error

class StorageTests(unittest.TestCase):
    def test_storage_failure_stops_before_com(self):
        with patch.object(pythoncom,'StgCreateDocfile',side_effect=PermissionError()), \
             patch.object(office_worker.com,'DispatchEx') as dispatch:
            with self.assertRaises(SystemExit) as failure:
                office_worker.word(Path.cwd())
            self.assertEqual(failure.exception.code,73)
            dispatch.assert_not_called()

    def test_clear_error_on_unavailable_storage(self):
        with patch.object(office,'execute',return_value=MagicMock(returncode=73)):
            with self.assertRaisesRegex(Error,'临时存储'):
                office.convert(b'fixture')

    def test_never_close_another_document(self):
        word=MagicMock(Visible=False)
        word.Documents.Count=0
        def unexpected(*a,**k):
            word.Documents.Count=1
            raise RuntimeError('external')
        word.Documents.Open.side_effect=unexpected
        with patch.object(pythoncom,'StgCreateDocfile'),patch.object(office_worker.com,'DispatchEx',return_value=word):
            with self.assertRaisesRegex(RuntimeError,'external'):
                office_worker.word(Path.cwd())
        word.Quit.assert_not_called()

    def test_nonempty_or_visible_word_is_not_controlled(self):
        for n,visible in [(2,False),(0,True)]:
            word=MagicMock(Visible=visible)
            word.Documents.Count=n
            with patch.object(pythoncom,'StgCreateDocfile'),patch.object(office_worker.com,'DispatchEx',return_value=word):
                with self.assertRaises(RuntimeError):
                    office_worker.word(Path.cwd())
            word.Documents.Open.assert_not_called()
            word.Quit.assert_not_called()
