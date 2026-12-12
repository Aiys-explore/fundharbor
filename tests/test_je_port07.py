"""Original 0092 proof: no personal seed, server-side guards and the signed replay."""
from pathlib import Path
import sys, unittest, hashlib
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'app'),str(ROOT/'app'/'engines')]

class Original(unittest.TestCase):
    def test_engine_bytes_and_authoritative_replay(self):
        import je_guard as je
        self.assertEqual(hashlib.sha256(je.replay_program().encode()).hexdigest(),
                         'a796e99d53fa7879de4a04204cb3a3f34f6cfde3cd9efc3ae7fc95f6510ea9d2')
        self.assertFalse(hasattr(je,'github_request'))
        self.assertFalse(hasattr(je,'user_write'))
        empty=je.migrate_database(dict(_ver=4,_rev=0,stores={}))
        self.assertEqual(empty['stores']['vouchers'],[])
        result=je.replay_accounting(empty,{},dict(type='posting',scope=None,books=[]))
        self.assertEqual([result[k] for k in ('bank','invest','flows')],[[],[],[]])
        self.assertNotIn(b'window.SEED_DATA =',b''.join(f.read_bytes() for f in (ROOT/'app/engines/je92').glob('*.js')))
    def test_base_and_native_ties(self):
        from je_guard import close_balanced
        lines=[dict(currency='HKD',amount_cents=7800,usd_cents=1000,dr_cr='D'),dict(currency='USD',amount_cents=1000,usd_cents=1000,dr_cr='C')]
        self.assertTrue(close_balanced(dict(lines=lines)))
        lines[1]['usd_cents']-=1
        self.assertFalse(close_balanced(dict(lines=lines)))
