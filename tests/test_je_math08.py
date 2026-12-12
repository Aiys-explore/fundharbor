r"""0092 成本和生成顺序。仓库根目录运行 .\runtime\python.exe -B tests\test_je_math08.py -v。"""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import zlib
from decimal import Decimal, ROUND_HALF_UP, localcontext
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / '.qa' / 'je-math08'
BASELINE = __name__ == '__main__' and '--baseline' in sys.argv
if BASELINE:
    sys.argv.remove('--baseline')
sys.path.insert(0, str(ROOT / 'tools'))
try:
    import je_math08
finally:
    sys.path.pop(0)

# 持仓量、减持量、原币成本分、美元成本分。半分上下界、极小数量和大额乘积。
RATIOS = [
    (10, 7, 10245, 20485), (1, .7, 10245, 10244), (.1, .07, 10246, 10245),
    (1e-7, 7e-8, 5, 15), (.12345678, .06172839, 1, 3),
    (1000000000000, 700000000000, 10245, 0),
    (10, 6.99999999, 10245, 15), (10, 7.00000001, 10245, 15),
    (999999999999, 699999999999.3, 10245, 20485),
    (1000000000.1, 700000000.07, 5, 10245), (1.2e-7, 3e-8, 2, 6),
    (3.7, 3.7, 0, 10245), (100000000, .00000001, 5123456789012345, 1),
] + [(n/10**places, k/10**places, 10245, 78001)
     for places in (0, 3, 8) for n in (3, 10, 16, 30) for k in range(1, n+1)]


def expected(item):
    qty, sold, c, u = map(lambda x: Decimal(str(x)), item)
    with localcontext() as ctx:
        ctx.prec = 70
        a, b = [(v*sold/qty).quantize(1, rounding=ROUND_HALF_UP) for v in (c, u)]
        return list(map(int, (a, b, c-a, u-b)))


def save(name, text):
    with (RUN / name).open('x', encoding='utf-8', newline='\n') as f:
        f.write(text)


def setUpModule():
    global RUN, INPUTS, FIGURES
    if Path.cwd().resolve() != ROOT or QA.resolve() != QA:
        raise RuntimeError('请从 fundharbor 根目录执行，测试目录不得重定向')
    QA.mkdir(parents=True, exist_ok=True)
    RUN = Path(tempfile.mkdtemp(dir=QA, prefix='baseline-' if BASELINE else 'candidate-'))
    print(RUN.relative_to(ROOT), flush=True)
    engines = ROOT / 'app/engines'
    guard = (engines / 'je_guard.py').read_text(encoding='utf-8')
    code, = re.findall(r"""^REPLAY_CODE_B64\s*=\s*['"]([a-zA-Z0-9+/=]+)['"]""", guard, re.M)
    INPUTS = {'desk': (engines / 'je92/desk.js').read_text(encoding='utf-8'),
              'replay': zlib.decompress(base64.b64decode(code, validate=True)).decode('utf-8')}
    save('engine.js', (engines / 'je92/engine.js').read_text(encoding='utf-8'))
    save('je_math08.cjs', (ROOT / 'tests/je_math08.cjs').read_text(encoding='utf-8'))
    save('ratios.json', json.dumps(RATIOS))
    FIGURES = {}
    fingerprints = {}
    for name, source in INPUTS.items():
        original = source
        # 接入后只在副本中还原，复验不依赖主线的整文件指纹。
        integrated = 'FH-JE-MATH08' in source
        if integrated:
            for before, after in reversed(je_math08.PATCHES):
                if original.count(after) != 1:
                    raise AssertionError('已接入文件与补丁不符')
                original = original.replace(after, before)
            if je_math08.apply(original) != source:
                raise AssertionError('无法还原接入结果')
        INPUTS[name] = original
        if BASELINE:
            source = original
        elif not integrated:
            source = je_math08.apply(original)
        save(name+'.js', source)
        fingerprints[name] = [hashlib.sha256(s.encode()).hexdigest() for s in (original, source)]
        proc = subprocess.run([ROOT / 'runtime/je-node.exe', '--permission', '--no-warnings',
                               '--allow-fs-read='+str(RUN), RUN / 'je_math08.cjs', name],
                              cwd=RUN, env={**{k:os.environ[k] for k in ('SystemRoot','WINDIR') if k in os.environ},
                                            'TEMP':str(RUN),'TMP':str(RUN)},
                              capture_output=True, timeout=30)
        if proc.returncode:
            raise RuntimeError(proc.stderr.decode('utf-8', errors='replace')[-1800:])
        FIGURES[name] = json.loads(proc.stdout)
        save(name+'.json', json.dumps(FIGURES[name], indent=2, ensure_ascii=False))
    save('sha256.json', json.dumps(fingerprints,indent=2))


class Math08(unittest.TestCase):
    def test_01_partial_and_final(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                self.assertEqual([7172, 3073, 1228, 3073], x['wac'])
                self.assertEqual([0, 0, 21, 2055, 2034], x['exit'])

    def test_03_prior_dependency(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                case = x['cases']['noPrior']
                self.assertEqual([], case['direct'])
                self.assertEqual([], case['posted'])
                self.assertRegex(str(case['issues']), '前序|未制证|买入')
                self.assertEqual([], x['dayOnly']['ready'])
                self.assertTrue(x['dayOnly']['issues'])
                self.assertEqual([], x['locked']['ready'])
                self.assertIn('BUY08', str(x['locked']['issues']))

    def test_05_scoped_journals(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                rows = x['cases']['batch']['posted']
                self.assertEqual([['BUY08','2026-12-21',2],['SELL08','2026-12-31',3]], [r[:3] for r in rows])
                self.assertEqual([7172,7172], [rows[1][3][k] for k in ('cost_cents','usd_cents')])
                self.assertIn(['cost','C',7172,7172], rows[1][4])
                self.assertIn(['realized','C',1228,1228], rows[1][4])
                # 固定汇率 7 的独立核算期望。此处不调用基金过账。
                totals = {}
                for *_, lines in rows:
                    self.assertEqual(0, sum(u if side=='D' else -u for _,side,_,u in lines))
                    for role, side, c, u in lines:
                        self.assertEqual(c,u)
                        totals[role] = totals.get(role,0) + (7 if side=='D' else -7)*u
                self.assertEqual([21511,-8596,126], [totals[k] for k in ('cost','realized','fee')])

    def test_06_no_start_then_generate_in_order(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                cases = x['cases']
                self.assertEqual([], cases['noStart']['posted'])
                self.assertRegex(cases['noStart']['reason'], '前序|未制证|买入|成本')
                self.assertEqual(['BUY08'], cases['november']['direct'])
                self.assertEqual(['SELL08'], cases['restored']['direct'])
                self.assertEqual(7172, cases['restored']['posted'][0][3]['usd_cents'])

    def test_decimal_ratios(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                self.assertEqual(len(RATIOS),len(x['ratios']))
                for values, actual in zip(RATIOS,x['ratios']):
                    self.assertEqual(expected(values),actual,values)

    def test_cost_chain_by_asset(self):
        for name, x in FIGURES.items():
            for case, wanted in [('otherAsset',['SB']),('moreCost',[]),('missingSale',[])]:
                with self.subTest(name=name,case=case):
                    self.assertEqual(wanted,x['cases'][case]['direct'])

    def test_0092_history_and_order(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                for case in ['opening','history','ignored','split','restored']:
                    self.assertEqual(['SELL08'],x['cases'][case]['direct'],case)
                for case in ['batch','primary']:
                    self.assertEqual(['BUY08','SELL08'],x['cases'][case]['direct'],case)
                self.assertEqual(['Z-BUY','A-SELL'],x['cases']['sameDay']['direct'])
                self.assertEqual([],x['cases']['mark']['direct'])
                self.assertIn('前序',str(x['cases']['mark']['issues']))
                self.assertEqual([[0,0,-10100,0,0,100,10],[54600,7000,7950,1225,-175,100,3],
                                  [23400,3000,2970,75,-75,30,0]], x['fx'])
                self.assertEqual([[2000,0,-800],3000,1200,[-2000,2000,1200,-1200]], x['fv'])
                self.assertEqual([['ready','review','review'],10245,10,True,'review','review'],x['holds'])

    def test_verified_opening_and_archive(self):
        for name, x in FIGURES.items():
            with self.subTest(name=name):
                cases = x['cases']
                self.assertEqual(['SELL08'],cases['archive']['direct'])
                self.assertEqual([],cases['unconfirmed']['direct'])
                self.assertEqual([],cases['brokenAnchor']['direct'])
                self.assertTrue(cases['brokenAnchor']['issues'])
                self.assertEqual(['SELL08'],cases['anchor']['direct'])
                wac = cases['anchor']['posted'][0][3]
                self.assertEqual([10,9000,6300],[wac[k] for k in ('before_qty','before_usd_cents','usd_cents')])

    def test_paths_agree(self):
        for key, case in FIGURES['desk']['cases'].items():
            other = FIGURES['replay']['cases'][key]
            with self.subTest(case=key):
                self.assertEqual(case['posted'], other['posted'])
                self.assertEqual(case['direct'], [r[0] for r in case['posted']])
                self.assertEqual(case['direct'], other['direct'])
                self.assertEqual(case['issues'], other['issues'])

    @unittest.skipIf(BASELINE, '原版只验证业务行为')
    def test_patch_fails_closed(self):
        for name, original in INPUTS.items():
            with self.subTest(name=name):
                patched = je_math08.apply(original)
                self.assertNotEqual(original,patched)
                with self.assertRaises(ValueError):
                    je_math08.apply(patched)
                for before, after in reversed(je_math08.PATCHES):
                    self.assertEqual(1,patched.count(after))
                    patched = patched.replace(after,before)
                    for drift in [original.replace(before,''),original+before]:
                        with self.assertRaises(ValueError):
                            je_math08.apply(drift)
                self.assertEqual(original,patched)


if __name__ == '__main__':
    unittest.main()
