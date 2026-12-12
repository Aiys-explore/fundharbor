"""Statement period and rounding, without a live book."""
from pathlib import Path
import unittest,sys
sys.path[:0]=[str(Path(__file__).resolve().parents[1]/'app'),str(Path(__file__).resolve().parents[1]/'app'/'engines')]
class TestLayout(unittest.TestCase):
    def test_quarter_to_selected_month(self):
        from financials import boundaries
        self.assertEqual(boundaries('2024-02','quarter'),('2024-01-01','2024-02-29'))
        self.assertEqual(boundaries('2026-11','year'),('2026-01-01','2026-11-30'))
    def test_report_sections_are_ordered_and_unique(self):
        from financials import settings
        from core import Error
        self.assertEqual(settings({'month':'2026-11','sections':['cash','income']})['sections'],['cash','income'])
        for keys in ([],['cash','cash'],['__dict__']):
            with self.assertRaises(Error):settings({'month':'2026-11','sections':keys})
