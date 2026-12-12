"""Compare the actual 0.8 functions to the synthetic Decimal oracle. No HTTP or disk data."""
from decimal import Decimal, ROUND_HALF_UP, localcontext
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/"tests"), str(ROOT/"app"), str(ROOT/"app"/"engines")]
import carry_oracle08 as oracle
import contracts
import core
import deals
import performance


def fixtures():
    with localcontext() as ctx:
        ctx.prec = 60
        ctx.rounding = ROUND_HALF_UP
        return json.loads(json.dumps(oracle.golden(), default=oracle.fen))


GOLD = fixtures()
DAY = "2026-01-01"


def rates(spec):
    bands = spec["bands"]
    def pct(i):
        return "0" if spec["waived"] else bands[i][1]
    payload = dict(hurdle=spec["hurdle"], catchup=spec["catch"], carry=pct(0),
                   gp=spec["gp"], dayCount=spec["days"],
                   interestMode="compound" if spec["compound"] else "simple")
    if len(bands) > 1:
        payload.update(tierMetric="moic", tiers=json.dumps([
            {"at": bands[i][0], "rate": pct(i+1)} for i in range(len(bands)-1)]))
    return deals.terms(payload)


def owner(key, terms=None):
    return deals.person(dict(id=key, name=key, code=key, kind="LP" if terms else "GP",
                             terms=terms, termsId="T-"+key))


def display(value):
    return int(value.to_integral_value(rounding=ROUND_HALF_UP))


def pair(t, paid=10000, start="2025-01-01"):
    lp = owner("L", t)
    deals.receive(lp, start, paid)
    return [lp, owner("G")]


def apply(people, n, day=DAY):
    rows = performance.waterfall(people, n, day)
    for row in rows:
        deals.distribute(next(a for a in people if a["id"] == row["interest"]), row, day)
    return next(r for r in rows if r["interest"] == "L")


class DecimalReplay(unittest.TestCase):
    """Each gold case is an independently selectable unittest."""

    def check_bands(self, actual, expected, spec, label):
        bands = actual.get("bands", [])
        if spec["self_investment"] or len(spec["bands"]) == 1:
            self.assertEqual(bands, [], label)
            return
        want = [(i, b) for i, b in enumerate(expected["bands"]) if Decimal(b["basis"]) > 0]
        self.assertEqual([b["index"] for b in bands], [i for i, b in want], label)
        cursor = Decimal(expected["priorGross"] + expected["principal"]
                         + expected["preferred"] + expected["layer"])
        for line, (i, b) in zip(bands, want, strict=True):
            amount = Decimal(b["basis"])
            prior = Decimal(b["basisPrior"])
            end = cursor + amount
            rate = 0 if spec["waived"] else int(Decimal(spec["bands"][i][1])*100)
            self.assertIsInstance(line["exactBase"], str)
            self.assertIsInstance(line["exactPrior"], str)
            self.assertEqual((Decimal(line["exactBase"]), Decimal(line["exactPrior"])),
                             (amount, prior), label)
            self.assertEqual([line[k] for k in ("rate", "from", "through", "base", "prior", "carry")],
                             [rate, display(cursor), display(end), display(end)-display(cursor),
                              display(prior), b["carry"]], label)
            cursor = end
        self.assertEqual(cursor, expected["cumulativeGross"], label)
        self.assertEqual(actual["priorGross"], expected["priorGross"], label)
        self.assertEqual(sum(b["base"] for b in bands), actual["residual"], label)

    def replay(self, name):
        case = GOLD[name]
        terms = case["terms"]
        pools = {}
        for step in case["steps"]:
            pid, dt, pool = step["deal"], step["day"], step["pool"]
            if pid not in pools:
                people = {k: owner(k, None if t["self_investment"] else rates(t)) for k, t in terms.items()}
                for t in terms.values():
                    people.setdefault(t["gp"], owner(t["gp"]))
                for lot in case["lots"]:
                    if pid == "*" or lot["deal"] == pid:
                        self.assertLessEqual(lot["day"], dt)
                        deals.receive(people[lot["owner"]], lot["day"], lot["invested"])
                pools[pid] = dict(id=pid, name=pid, people=list(people.values()), ready=True,
                                  provision=0, gross=pool, expense=0)
            p = pools[pid]
            members = {a["id"]: a for a in p["people"]}
            expected = step["expected"]
            mark = step["event"] == "mark"
            rows = performance.waterfall(p["people"], pool, dt)
            actual = {r["interest"]: r for r in rows}
            self.assertEqual(len(actual), len(rows))
            self.assertEqual(sum(r["due"] for r in rows), pool)
            self.assertEqual(sum(r["carry"] for r in rows), expected["carry"])
            due = expected["hypotheticalDue" if mark else "due"]
            self.assertEqual({k: r["due"] for k, r in actual.items() if r["due"]},
                             {k: n for k, n in due.items() if n})
            for key, want in expected["rows"].items():
                label = f"{name} {pid} {key} {dt} {pool}"
                a = members[key]
                self.assertEqual((a["paid"], a["returned"], a["pref"], a["catchLayer"]),
                                 tuple(want[k] for k in ("invested", "priorPrincipal", "priorPref", "priorLayer")), label)
                if a["kind"] != "GP":
                    self.assertEqual(contracts.preferred(a, a["terms"], dt), want["earned"], label)
                if not want["gross"]:
                    self.assertEqual(actual.get(key, {}).get("carry", 0), 0, label)
                    continue
                got = actual[key]
                for field in ("gross", "principal", "preferred", "layer", "carry", "net", "gp"):
                    self.assertEqual(got[field], want[field], label+" "+field)
                self.assertEqual(got["catchup"], want["catchGP"], label)
                self.assertEqual(got["accrued"], want["earned"], label)
                self.assertEqual(got["carryIn"], due[key]-want["net"], label)
                self.check_bands(got, want, terms[key], label)
            if pid != "*":
                self.provision(p, pools, rows, step)
            if not mark:
                for r in rows:
                    deals.distribute(members[r["interest"]], r, dt)
                for key, want in expected["rows"].items():
                    a = members[key]
                    self.assertEqual(a["paid"]-a["returned"], want["outstanding"])
                    self.assertEqual(sum(n for _, n in a.get("grossHistory", [])), want["cumulativeGross"])
            self.assertEqual(sum(q["provision"] for q in pools.values()), expected["balance"])

    def provision(self, p, pools, rows, step):
        want = step["expected"]
        kind, pool = step["event"], step["pool"]
        if kind in ("mark", "final"):
            p["gross"] = pool
        state = dict(asof=step["day"], pools=list(pools.values()), dealPolicy={"id": "D"},
                     navBridge=dict(unmapped=[], missing=[], complete=True, signature="S",
                                    gross=sum(q["gross"] for q in pools.values())))
        v = dict(data={"project": p["id"]}, project=p["id"], amount=pool, rows=rows, lines=[])
        def debit(account, amount):
            v["lines"].append(dict(account=account, signed=amount))
        if kind == "mark":
            if not want["delta"]:
                with self.assertRaises(core.Error) as e:
                    deals.accrue(state, v, debit, False)
                self.assertEqual(e.exception.status, 409)
                self.assertIn("No adjustment", str(e.exception))
                return
            deals.accrue(state, v, debit, False)
            self.assertEqual(v["delta"], want["delta"])
            motions = v["rows"]
        else:
            deals.crystal(state, v, debit)
            motions = v.get("carryMovement", [])
            self.assertEqual(v.get("releaseCarry", 0), -want["delta"])
        self.assertEqual(sum(line["signed"] for line in v["lines"]), 0)
        for motion in motions:
            key = motion["interest"]
            self.assertEqual(motion["project"], p["id"])
            self.assertEqual([motion[k] for k in ("prior","delta","target")],
                             [want["rows"][key][k] for k in ("prior","delta","target")])
            a = next(a for a in p["people"] if a["id"] == key)
            a.update(carryAccrued=motion["target"], accruedGP=motion["gp"] if motion["target"] else "")
        p["provision"] = sum(a["carryAccrued"] for a in p["people"])


def make_test(case):
    def test(self):
        self.replay(case)
    return test


for fixture in GOLD:
    setattr(DecimalReplay, "test_"+fixture.replace("-", "_").replace(".", "_"), make_test(fixture))

class AdditionalControls(unittest.TestCase):
    def test_legacy_and_tiered_split_parity(self):
        for ranked in (False, True):
            for a, b, h, k, first in ((10002,1,0,0,0), (10003,3,0,0,1), (10801,1,800,5000,1)):
                with self.subTest(ranked=ranked, first_gross=a):
                    t = dict(gp="G", hurdle=h, carry=2000, catchup=k)
                    if ranked:
                        t.update(tierMetric="moic", tiers=[dict(at=15000, rate=2500), dict(at=20000, rate=3000)])
                    people = pair(t)
                    x, y = apply(people, a), apply(people, b)
                    self.assertEqual((x["carry"], y["carry"]), (first, 1-first))
                    self.assertEqual(apply(pair(t), a+b)["carry"], 1)

    def test_half_fen_changes_fee_and_history(self):
        people = pair(dict(gp="G", hurdle=0, carry=2500, catchup=0, tierMetric="moic",
                           tiers=[dict(at=15000, rate=2500), dict(at=20000, rate=3000)]), 10003)
        first = apply(people, 15005)
        self.assertEqual(first["carry"], 1250)  # 5001.5 x 25% + 0.5 x 25%, rounded separately
        self.assertEqual([(b["exactBase"], b["base"], b["carry"]) for b in first["bands"]],
                         [("5001.5", 5002, 1250), ("0.5", 0, 0)])
        second = apply(people, 2)
        b, = second["bands"]
        self.assertEqual((b["index"], b["exactPrior"], b["exactBase"], b["carry"]), (1, "0.5", "2", 1))

    def test_irr_gross_history_with_preference(self):
        people = pair(deals.terms(dict(gp="G", hurdle="8", carry="10", catchup="0", tierMetric="irr",
                         tiers='[{"at":"10","rate":"20"},{"at":"20","rate":"30"}]')))
        self.assertEqual(apply(people, 6000)["principal"], 6000)
        row = apply(people, 9000, "2027-01-01")
        # Current limits: 100 x 1.10^2 - 60 x 1.10 = 55 and 100 x 1.20^2 - 60 x 1.20 = 72.
        self.assertEqual([row[k] for k in ("principal","preferred","carry","net")], [4000,1120,918,8082])
        self.assertEqual([(b["from"], b["through"], b["carry"]) for b in row["bands"]],
                         [(11120,11500,38),(11500,13200,340),(13200,15000,540)])

    def test_exact_annual_irr_and_moic_are_equivalent(self):
        # Single funding, exactly 365 days: 100.03 * (1+50%) = 100.03 * 1.5 = 150.045.
        # First 5001.5 fen x 25% = 1250.375 fen. Next 0.5 fen x 30% = 0.15 fen.
        for metric, at in (("moic","1.5"), ("irr","50")):
            with self.subTest(metric=metric):
                spec = deals.terms(dict(gp="G",hurdle="0",carry="25",catchup="0",
                                        tierMetric=metric,tiers=json.dumps([dict(at=at,rate="30")])))
                row = apply(pair(spec,10003),15005)
                self.assertEqual((row["carry"],[b["exactBase"] for b in row["bands"]]),
                                 (1250,["5001.5","0.5"]))

    def test_six_thresholds_and_exact_precision(self):
        tiers = [{"at": value, "rate": str(i*10)} for i, value in enumerate(
            ("1.0001","1.1","1.2","1.3","1.4","1.5"), 1)]
        d = dict(gp="G", hurdle="0", carry="5", catchup="0", tierMetric="moic", tiers=json.dumps(tiers))
        row = apply(pair(deals.terms(d)), 16000)
        self.assertEqual([b["base"] for b in row["bands"]], [1,999,1000,1000,1000,1000,1000])
        self.assertEqual([b["carry"] for b in row["bands"]], [0,100,200,300,400,500,600])
        for wrong in (tiers+[{"at":"1.6","rate":"31"}], [{"at":"1.00001","rate":"1"}]):
            with self.assertRaises(core.Error):
                deals.terms(dict(d, tiers=json.dumps(wrong)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
