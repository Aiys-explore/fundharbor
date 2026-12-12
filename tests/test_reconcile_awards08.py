"""合成双 GP 分户验收。金额底稿为元，应用返回分。运行 runtime/python.exe -B tests/test_reconcile_awards08.py。"""
import json
import math
import secrets
import sys
import tempfile
import unittest
from collections import defaultdict
from contextlib import closing
from datetime import date, datetime
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "app"), str(ROOT / "app/engines")]
import business
import core
from openpyxl import load_workbook

START, FIRST, EXIT = "2024-01-02", "2025-01-01", "2026-01-01"
JAN, FEB, MAR, APR = "2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"
RELEASE, CASH, BACK, RESTORE = "2026-02-02", "2026-02-18", "2026-03-15", "2026-04-10"
CAPITAL = {"L1": 800000, "L2": 800000, "G1": 200000, "G2": 200000}
BANK, OWN, FEE, HELD = "银行存款", "应付投资人分配", "应付业绩报酬", "应付业绩报酬留存"
ACCRUED, COST = "预提业绩报酬", "业绩报酬费用"
REVIEW = "whole declared residual projected refunded excess paid paidRisk held heldRisk".split()


def cents(*amounts):
    return tuple(x * 100 for x in amounts)


def fields(row, names):
    return tuple(row[k] for k in names)


def keyed(rows, key="code"):
    return {r[key]: r for r in rows}


def npv_rate(flows):
    """One initial investment, positive recoveries. Independent bisection in rate space."""
    assert flows[0][1] < 0 and all(n > 0 for _, n in flows[1:])
    dates = [((date.fromisoformat(d) - date.fromisoformat(START)).days / 365, n) for d, n in flows]
    low, high = -.99, 10.
    for _ in range(90):
        mid = (low + high) / 2
        if math.fsum(n / (1 + mid) ** t for t, n in dates) > 0:
            low = mid
        else:
            high = mid
    return (low + high) / 2


def schedule(metric, breaks, rates):
    return dict(tierMetric=metric, tiers=json.dumps([dict(at=str(x), rate=str(y))
                                                    for x, y in zip(breaks, rates)]))


class Awards(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        qa = ROOT / ".qa" / "awards-08"
        qa.mkdir(parents=True, exist_ok=True)
        cls.run_dir = Path(tempfile.mkdtemp(prefix=datetime.now().strftime("%Y%m%d-%H%M%S-"), dir=qa))
        tmp = patch.object(tempfile, "tempdir", str(cls.run_dir))
        tmp.start()
        cls.addClassCleanup(tmp.stop)
        print("Evidence", cls.run_dir.relative_to(ROOT), flush=True)

    def setUp(self):
        self.db = db = core.connect(":memory:")
        self.addCleanup(db.close)
        core.init(db)
        db.execute("insert into organization values('AW08 synthetic')")
        self.actors = {}
        for role in ("admin", "prepare", "review"):
            core.account(db, role, secrets.token_hex(20), int(role == "admin"))
            self.actors[role] = dict(core.one(db, "select id,name,name as user,admin from users where name=?", role))
        self.fund = business.admin(db, self.actors["admin"], dict(name="Awards 08"), "fund")["id"]
        for role in ("prepare", "review"):
            self.call("admin", "grant", uid=self.actors[role]["id"], role=role)
        self.ids, self.lots, self.batch = {}, {}, {}

    def call(self, actor, path, **params):
        with self.db:
            self.db.execute("begin")
            return business.dispatch(self.db, self.actors[actor], path, dict(fund=self.fund, **params))

    def ops(self, day):
        return self.call("review", "ops", asof=day)

    def reject(self, status, role, path, **params):
        before = self.db.execute("select count(*) from postings").fetchone()[0]
        with self.assertRaises(core.Error) as error:
            self.call(role, path, **params)
        self.assertEqual(error.exception.status, status, str(error.exception))
        self.assertEqual(self.db.execute("select count(*) from postings").fetchone()[0], before)

    def data(self, kind, no, day, **params):
        if kind in ("buy", "collect", "dividend", "payout", "clawback"):
            params["bank"] = "SYN-" + no
        return dict(type=kind, number=no, day=day, ref="AW08", **{k: str(v) for k, v in params.items()})

    def submit(self, data):
        v = self.call("prepare", "op_preview", data=data)
        return self.call("prepare", "op_submit", data=data, signature=v["signature"])

    def event(self, kind, no, day, **params):
        item = self.submit(self.data(kind, no, day, **params))
        self.call("review", "op_review", id=item["id"], version=1, accept=True)
        if item["payload"]["lines"]:
            self.call("review", "post", id=item["id"], version=2)
        if kind == "distribution":
            self.batch[no] = item["id"]
        return dict(item["payload"], id=item["id"])

    def settle(self, kind, no, day, batch, code, amount):
        return self.event(kind, no, day, distribution=self.batch[batch], interest=self.ids[code], amount=amount)

    def seed(self, mixed=False, paid_first=FIRST):
        for code, amount in CAPITAL.items():
            i = self.call("prepare", "interest", code=code, name=code, commit=str(amount), rate="0",
                          kind=code[0]+"P", effective=START, clause="AW08")["id"]
            self.call("review", "decision", id=i, version=1, accept=True)
            self.ids[code] = i
            self.event("kyc", "K-"+code, START, interest=i, category="entity", owners="Synthetic",
                       identity="Test", signer="Test", clearance="passed", screening="Test",
                       suitability="Test", signed=START, expires="2029-12-31")
        self.event("terms", "F1", START, interest=self.ids["L1"], gp=self.ids["G1"],
                   hurdle=0, carry=10, catchup=0, **schedule("moic", (1.25, 1.5), (20, 30)))
        self.event("terms", "F2", START, interest=self.ids["L2"], gp=self.ids["G1" if mixed else "G2"],
                   hurdle=0, carry=10, catchup=0, **schedule("irr", (.5, 1), (20, 30)))
        args = dict(number="IN", quarter="2024-Q1", investment="2000000", fee=False, due=START)
        sig = self.call("prepare", "preview", **args)["signature"]
        cap = self.call("prepare", "capital", signature=sig, **args)["id"]
        self.call("review", "decision", id=cap, version=1, accept=True)
        for code, amount in CAPITAL.items():
            j = self.call("prepare", "journal", capital=cap, interest=self.ids[code], day=START,
                          source="CAP-"+code, amount=str(amount))["id"]
            self.call("review", "decision", id=j, version=1, accept=True)
            self.call("review", "post", id=j, version=2)
        self.event("deal_policy", "POL", START, expenseMode="net")
        for name, invest in (("A", (500000, 300000, 100000, 100000)), ("B", (300000, 500000, 100000, 100000))):
            p = self.ids[name] = self.event("project", "IC-"+name, START, name=name, instrument="Equity",
                                            approval="IC", contract="SPA", conditions="Test", limit=1000000)["id"]
            lot = self.lots[name] = self.event("buy", "BUY-"+name, START, project=p, trade=START,
                                               units=100, amount=1000000)["id"]
            shares = [dict(interest=self.ids[k], amount=str(n)) for k, n in zip(CAPITAL, invest)]
            self.event("deal_basis", "BASIS-"+name, START, lot=lot, basisMode="manual", shares=json.dumps(shares))
        for suffix, pct, tiers in (("1", 40, schedule("moic", (1.5, 2), (20, 30))),
                                   ("2", 60, schedule("irr", (20, 50), (25, 40)))):
            self.event("deal_terms", "A-L"+suffix, START, project=self.ids["A"], interest=self.ids["L"+suffix],
                       gp=self.ids["G"+suffix], dayCount="ACT365", interestMode="simple", hurdle=0, carry=10,
                       catchup=0, holdPct=pct, releaseAfter=RELEASE, **tiers)
        for name, dividend, price in (("A", 1300000, 0), ("B", 100000, 200000)):
            self.event("dividend", "DIV-"+name, FIRST, project=self.ids[name], amount=dividend)
            self.event("mark", "FV-"+name, FIRST, project=self.ids[name], amount=price)
        first = self.event("distribution", "A1", FIRST, project=self.ids["A"], amount=1300000)
        for code, n in zip(CAPITAL, (635000, 376500, 139000, 135400)):
            self.settle("payout", "A1-"+code, paid_first, "A1", code, n)
        return first

    def exit_projects(self):
        for name, proceeds in (("A", 900000), ("B", 200000)):
            sale = self.event("sell", "OUT-"+name, EXIT, project=self.ids[name], lot=self.lots[name],
                              trade=EXIT, units=100, amount=proceeds)
            if name == "A":
                data = self.data("distribution", "NO-CASH", EXIT, project=self.ids[name], amount="0.01")
                self.reject(409, "prepare", "op_preview", data=data)
            self.event("collect", "REC-"+name, EXIT, sale=sale["id"], amount=proceeds)
        return self.event("carry_accrual", "PROV", EXIT)

    def declare(self):
        a = self.event("distribution", "A2", EXIT, project=self.ids["A"], amount=900000)
        b = self.event("distribution", "B1", EXIT, project=self.ids["B"], amount=300000)
        return a, b

    def test_split_awards_and_dated_replay(self):
        first = self.seed()
        provision = self.exit_projects()
        self.assertEqual(provision["delta"], 18450000)
        second, other = self.declare()
        self.assertEqual([x["carry"] for x in (first, second, other)], list(cents(28500, 184500, 0)))
        self.assertEqual(second["releaseCarry"], 18450000)
        self.assertEqual(self.ops(JAN)["carryReview"]["totals"]["whole"], 5939300)

        self.assertEqual([x.get("carryHeld", 0) for x in (first, second, other)], list(cents(14100, 92700, 0)))
        # Second IRR threshold: 300,000 * 1.5² - 390,000 * 1.5 = 90,000.
        # Each tuple is a band number (zero-based), prior base, current base and current fee.
        bands = {
            ("A1", "L1"): [(0, 0, 150000, 15000)],
            ("A1", "L2"): [(0, 0, 60000, 6000), (1, 0, 30000, 7500)],
            ("A2", "L1"): [(0, 150000, 100000, 10000), (1, 0, 250000, 50000), (2, 0, 100000, 30000)],
            ("A2", "L2"): [(1, 30000, 90000, 22500), (2, 0, 180000, 72000)],
        }
        for batch in (first, second):
            rows = keyed(batch["rows"])
            for lp, gp, metric in (("L1", "G1", "moic"), ("L2", "G2", "irr")):
                r = rows[lp]
                want = bands[batch["data"]["number"], lp]
                self.assertEqual((r["tierMetric"], r["gp"]), (metric, self.ids[gp]))
                self.assertEqual([fields(x, ("index", "prior", "base", "carry")) for x in r["bands"]],
                                 [(i, *cents(old, base, fee)) for i, old, base, fee in want])
                self.assertEqual(rows[gp]["carryIn"], sum(x[-1] for x in want) * 100)
        self.assertEqual([keyed(other["rows"])[c]["principal"] for c in CAPITAL], list(cents(90000, 150000, 30000, 30000)))
        state = self.ops(JAN)
        self.assertEqual({p["name"]: p["realized"] for p in state["projects"]}, {"A": 120000000, "B": -70000000})
        # Whole LP2 0.5%: 800,000 * 1.005² - 390,000 * 1.005 - 270,000 = 146,070.
        # Of B's 150,000, first 140,000 is capital. 6,070 * 10% + 3,930 * 20% = 1,393.
        replay = [("L1", "A1", 650000, 650000, 0), ("L1", "A2", 450000, 150000, 40000),
                  ("L1", "B1", 90000, 0, 18000), ("L2", "A1", 390000, 390000, 0),
                  ("L2", "A2", 270000, 270000, 0), ("L2", "B1", 150000, 140000, 1393)]
        self.assertCountEqual([fields(x, ("code", "batch", "day", "gross", "principal", "carry"))
                               for x in state["carryReview"]["trace"]],
                              [(k, no, FIRST if no == "A1" else EXIT, *cents(g, p, c)) for k, no, g, p, c in replay])
        self.check_review(state, (0, 0), (9000, 5400), (42000, 64800))
        self.assertEqual(fields(self.ops(FIRST)["navBridge"], ("cash", "unrealized", "bookNet", "net")),
                         cents(114100, -1800000, 300000, 300000))

    def check_review(self, state, returned, paid, held):
        review = state["carryReview"]
        self.assertFalse(review["issues"])
        expected = {}
        for i, (lp, gp, whole, declared) in enumerate((("L1", "G1", 58000, 105000), ("L2", "G2", 1393, 108000))):
            row = keyed(review["rows"])[lp]
            self.assertEqual(fields(row, ("fundGP", "gp", "mixed")), (gp, [gp], False))
            net = declared - returned[i]
            excess = max(net - whole, 0)
            expected[lp] = cents(whole, declared, 0, net, returned[i], excess, paid[i],
                                 max(0, paid[i]-whole), held[i], min(held[i], excess))
            self.assertEqual(fields(row, REVIEW), expected[lp], lp)
        self.assertEqual(fields(review["totals"], REVIEW), tuple(map(sum, zip(*expected.values()))))

    def test_liquidation_receivable_to_provision_to_payable(self):
        self.seed()
        self.exit_projects()
        s = self.ops(EXIT)
        self.assertEqual(fields(s["navBridge"], ("gross", "carryBalance", "bookNet", "net", "adjustment")),
                         cents(1200000, 184500, 1015500, 1015500, 0))
        self.assertEqual(fields(s["carryReview"]["totals"], REVIEW[:5]), cents(59393, 28500, 184500, 213000, 0))
        report = self.call("review", "financials", month=JAN[:7])
        # As of Jan 31, before declaration, the 50% IRR breakpoint has rolled on by 30 days.
        room = 90000 * Decimal("1.5") ** (Decimal(30) / 365)
        fee = round(room * 25) + round((270000 - room) * 40)  # fen, rounded per band
        self.assertEqual(fee, 9404252)
        self.assertEqual(report["balance"]["adjustment"], -45748)
        pre = self.call("review", "ledger", month=JAN[:7], precheck=True)
        self.assertTrue(any("Rebook by deal" in x for x in pre["hardStops"]))
        self.reject(409, "review", "close", month=JAN[:7], signature=pre["signature"],
                    precheck=pre["precheck"], acceptWarnings=True)
        self.assertEqual({k: fields(r, ("gross", "carryAccrued", "carry", "net", "carryIn"))
                          for k, r in keyed(report["capital"]).items()},
                         {"L1": cents(540000, 90000, 90000, 450000, 0), "L2": (42000000, 9450000, fee, 42000000-fee, 0),
                          "G1": cents(120000, 0, 0, 120000, 90000), "G2": (12000000, 0, 0, 12000000, fee)})
        self.assertEqual({(r["code"], r["bookedGP"]): r["booked"] for r in report["carryDetail"]["positions"]
                          if r["booked"]}, {("L1", "G1"): 9000000, ("L2", "G2"): 9450000})
        before = self.call("review", "ledger", month=JAN[:7])
        self.assertEqual(keyed(before["accounts"], "name")[ACCRUED]["closing"], -18450000)
        self.declare()
        after = self.call("review", "ledger", month=JAN[:7])
        for acct in (ACCRUED, COST):
            self.assertEqual(fields(keyed(after["accounts"], "name")[acct], ("debit", "credit", "closing")),
                             cents(184500, 184500, 0))
        end = self.ops(EXIT)
        self.assertEqual(fields(end["navBridge"], ("gross", "carryBalance", "net")), (0, 0, 0))
        self.assertEqual(s["cash"], end["cash"])
        self.assertEqual(keyed(s["metrics"], "scope")["fund"]["nav"], keyed(end["metrics"], "scope")["fund"]["nav"])

    def test_gp_mismatch_keeps_known_amounts(self):
        self.seed(mixed=True)
        self.exit_projects()
        self.declare()
        r = self.ops(JAN)["carryReview"]
        self.assertTrue(r["issues"])
        rows = keyed(r["rows"])
        self.assertEqual(fields(rows["L2"], ("fundGP", "gp", "mixed", "paid", "paidRisk")),
                         ("G1", ["G2"], True, None, None))
        self.assertEqual(fields(rows["L1"], ("paid", "paidRisk")), cents(9000, 0))
        self.assertEqual(fields(r["totals"], ("paid", "paidRisk", "whole", "declared", "held")),
                         (None, None, *cents(59393, 213000, 106800)))
        raw, _ = self.call("review", "op_report", asof=JAN)
        with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
            rows = {x[0]: x[9:11] for x in list(wb["Carry review"].values)[1:]}
            self.assertEqual(rows, {"L1": (9000, 0), "L2": (None, None), "Total": (None, None)})

    def test_conflicting_approved_release_and_transfer(self):
        self.seed()
        self.exit_projects()
        self.declare()
        data = self.data("hold_return", "MOVE", RELEASE, distribution=self.batch["A2"],
                         interest=self.ids["L1"], amount=22000)
        self.reject(403, "review", "op_preview", data=data)
        item = self.submit(data)
        self.reject(403, "prepare", "op_review", id=item["id"], version=1, accept=True)
        self.call("review", "op_review", id=item["id"], version=1, accept=True)
        self.reject(403, "prepare", "post", id=item["id"], version=2)
        self.settle("hold_release", "CONSUME", RELEASE, "A2", "L1", 15000)
        self.reject(409, "review", "post", id=item["id"], version=2)
        self.call("review", "op_return", id=item["id"], version=2, note="recompute")
        self.settle("hold_return", "NEW", RELEASE, "A2", "L1", 21000)
        self.check_review(self.ops(FEB), (21000, 0), (9000, 5400), (6000, 64800))
        self.assertEqual(self.call("review", "ledger", month=FEB[:7])["blocked"], [])


    def february(self):
        for batch, lp, release, transfer in (("A1", "L1", 2000, 4000), ("A2", "L1", 16000, 10000),
                                             ("A2", "L2", 10000, 30000)):
            key = batch + lp
            self.settle("hold_release", "REL-"+key, RELEASE, batch, lp, release)
            self.settle("hold_return", "TO-"+key, RELEASE, batch, lp, transfer)
        after = self.ops(RELEASE)
        self.assertEqual(fields(after, ("cash", "reserved")), cents(1214100, 1214100))
        self.assertEqual(after["navBridge"]["net"], 0)
        self.check_review(after, (14000, 30000), (9000, 5400), (10000, 24800))
        for batch, code, n in (("A1", "G1", 2000), ("A2", "G1", 160000), ("A2", "G2", 137800),
                               ("A1", "L1", 4000), ("A2", "L1", 370000), ("A2", "L2", 200000)):
            self.settle("payout", "PAY-"+batch+code, CASH, batch, code, n)

    def march(self):
        for gp, lp, maximum, n in (("G1", "L1", 70000, 26000), ("G2", "L2", 47800, 15000)):
            args = dict(distribution=self.batch["A2"], interest=self.ids[gp], amount=f"{maximum}.01")
            self.reject(422, "prepare", "op_preview", data=self.data("clawback", "OVER-"+gp, BACK, **args))
            v = self.settle("clawback", "BACK-"+gp, BACK, "A2", gp, n)
            self.assertEqual(v["refunds"], [dict(interest=self.ids[lp], code=lp, amount=n*100)])
        self.assertEqual(keyed(self.ops(MAR)["pools"], "id")["@refund"]["available"], 4100000)

    def april(self):
        for name in ("HALF", "REST"):
            item = self.event("distribution", name, RESTORE, project="@refund", amount=20500)
            self.assertEqual({r["code"]: (r["due"], r["principal"], r["carry"]) for r in item["rows"]},
                             {"L1": cents(13000, 0, 0), "L2": cents(7500, 0, 0)})
            for lp, n in (("L1", 13000), ("L2", 7500)):
                self.settle("payout", name+lp, RESTORE, name, lp, n)
        for batch, lp, n in (("A1", "L2", 8100), ("A2", "L2", 16700), ("A2", "L1", 10000)):
            target = "G2" if lp == "L2" else "L1"
            self.settle("hold_release" if lp == "L2" else "hold_return", "FINAL-"+batch+lp, RESTORE, batch, lp, n)
            self.settle("payout", "CLEAR-"+batch+lp, RESTORE, batch, target, n)
        self.settle("payout", "BAL-L2", RESTORE, "A2", "L2", 5500)
        for code, amount in zip(CAPITAL, (90000, 150000, 30000, 30000)):
            self.settle("payout", "PAY-B1"+code, RESTORE, "B1", code, amount)

    def check_payables(self, s, gl, unpaid, payable, held, cash, net):
        # Rebuild all three creditor accounts from outstanding awards and verify posted balances.
        people = keyed(s["people"])
        self.assertEqual(tuple(people[k]["unpaid"] for k in CAPITAL), cents(*unpaid))
        own, gp, reserve = defaultdict(int), defaultdict(int), defaultdict(int)
        for batch in s["distributions"]:
            self.assertEqual(sum(r["remaining"] for r in batch["rows"]), batch["remaining"])
            for r in batch["rows"]:
                k = r["code"]
                hold = r.get("retained", 0)
                self.assertLessEqual(0, hold)
                self.assertLessEqual(hold, r["carryRemaining"])
                self.assertLessEqual(r["carryRemaining"], r["remaining"])
                if "payableNow" in r:
                    self.assertEqual(r["payableNow"], r["remaining"]-hold)
                own[k] += r["remaining"]-r["carryRemaining"]
                gp[k] += r["carryRemaining"]-hold
                reserve[k] += hold
        self.assertEqual(tuple(own[k] for k in CAPITAL), cents(*unpaid))
        self.assertEqual(tuple(gp[k] for k in CAPITAL), cents(0, 0, *payable))
        self.assertEqual(tuple(reserve[k] for k in CAPITAL), cents(0, 0, *held))
        self.assertEqual(s["retention"]["total"], sum(held)*100)
        self.assertEqual(sum(unpaid)+sum(payable)+sum(held), cash-net)
        self.assertEqual(fields(s, ("cash", "available", "reserved")), cents(cash, net, cash-net))
        b = s["navBridge"]
        self.assertTrue(b["complete"])
        self.assertEqual(b["payableDiff"], {})
        self.assertEqual(fields(b, ("assets", "liabilities", "gross", "bookNet", "net", "diff",
                                    "provisionDiff", "estimatedCarry", "adjustment")),
                         cents(cash, cash-net, net, net, net, 0, 0, 0, 0))
        trial = {x["name"]: x["closing"] for x in gl["accounts"]}
        self.assertEqual(fields(trial, (BANK, OWN, FEE, HELD, ACCRUED, COST)),
                         cents(cash, -sum(unpaid), -sum(payable), -sum(held), 0, 0))
        self.assertEqual(gl["debit"], gl["credit"])
        for je in gl["entries"]:
            self.assertEqual(fields(je, ("maker", "reviewer", "operator")), ("prepare", "review", "review"))
            self.assertEqual(sum(l["amount_cents"] * (1 if l["dr_cr"] == "D" else -1) for l in je["lines"]), 0)
        if s["asof"] == FEB:
            ledger = keyed(gl["accounts"], "name")
            for k, amounts in ((HELD, (-106800, 72000, 0, -34800)), (FEE, (-91800, 119800, 28000, 0)),
                               (OWN, (-1015500, 754000, 44000, -305500)), (BANK, (1214100, 0, 873800, 340300))):
                self.assertEqual(fields(ledger[k], ("opening", "debit", "credit", "closing")), cents(*amounts))

    def check_metrics(self, day, report, state, nav, unpaid):
        # Dated, own-capital cash only. GP payments on Carry and their cash returns are excluded.
        receipts = [(FIRST, (635000, 376500, 130000, 130000)), (CASH, (374000, 200000, 90000, 90000)),
                    (RESTORE, (126000, 170500, 30000, 30000))]
        expected = {"A": [(START, -1000000), (FIRST, 1300000), (EXIT, 900000)],
                    "B": [(START, -1000000), (FIRST, 100000), (EXIT, 200000)]}
        expected["Awards 08"] = [(START, -2000000)] + [(d, sum(n)) for d, n in receipts if d <= day]
        if sum(nav)+sum(unpaid):
            expected["Awards 08"].append((day, sum(nav)+sum(unpaid)))
        for i, (code, amount) in enumerate(CAPITAL.items()):
            flows = [(START, -amount)] + [(d, n[i]) for d, n in receipts if d <= day]
            if nav[i]+unpaid[i]:
                flows.append((day, nav[i]+unpaid[i]))
            expected[code] = flows
        rates = {k: npv_rate(f) for k, f in expected.items()}
        for data in (report["performance"], state["metrics"]):
            self.assertEqual(len(data), len(expected))
            for m in data:
                name = m["name"]
                amounts = defaultdict(int)
                for dt, n, _ in m["flows"]:
                    amounts[dt] += n
                self.assertEqual(dict(amounts), {d: n*100 for d, n in expected[name]}, name)
                self.assertEqual(m["irr"]["status"], "ok")
                self.assertAlmostEqual(m["irr"]["rate"], rates[name], places=11, msg=name)
        return rates

    def month_end(self, day, unpaid, paid_out, payable, held, returned, paid, cash, nav, movement, groups):
        month = day[:7]
        state = self.ops(day)
        pre = self.call("review", "ledger", month=month, precheck=True)
        self.assertEqual(fields(pre, ("blocked", "hardStops", "warnings")), ([], [], []))
        self.check_review(state, returned, paid, held)
        self.check_payables(state, pre, unpaid, payable, held, cash, sum(nav))
        self.call("review", "close", month=month, signature=pre["signature"], precheck=pre["precheck"])
        report = self.call("prepare", "financials", month=month)
        self.assertFalse(report["blockers"])
        self.assertEqual(fields(report["income"], ("opening", "net", "capitalMovement", "closing", "diff")),
                         cents(*movement, sum(nav), 0))
        self.assertEqual(report["cash"]["groups"], {k: n*100 for k, n in groups.items()})
        self.assertEqual(fields(report["cash"], ("closing", "diff")), cents(cash, 0))
        cap = keyed(report["capital"])
        rates = self.check_metrics(day, report, state, nav, unpaid)
        item = self.call("prepare", "financial_submit", month=month, signature=report["signature"])
        decision = dict(id=item["id"], version=1, accept=True)
        self.reject(403, "prepare", "financial_review", **decision)
        self.reject(409, "review", "financial_file", id=item["id"], format="xlsx")
        approved = self.call("review", "financial_review", **decision)
        self.assertEqual(approved["status"], "approved")
        raw, _ = self.call("prepare", "financial_file", id=item["id"], format="xlsx")
        self.documents[month] = item["id"]
        with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
            rows = {x[0]: x[3:] for x in list(wb["Capital"].values)[1:]}
            self.assertEqual(set(rows), set(CAPITAL))
            names = "paid paidInvestment paidFees returned preferred gross carryAccrued carry net carryIn unpaid paidOut carryPaid".split()
            for i, (k, funding) in enumerate(CAPITAL.items()):
                part = (590000, 450000, 130000, 130000)[i]
                want = (funding, funding, 0, part, 0, nav[i], 0, 0, nav[i], 0, unpaid[i], paid_out[i], (0, 0, *paid)[i])
                self.assertEqual(fields(cap[k], names), cents(*want), k)
                self.assertEqual(rows[k], want, k)
            perf = list(wb["Performance"].values)[1:]
            self.assertCountEqual([x[1] for x in perf], rates.keys())
            for r in perf:
                self.assertAlmostEqual(r[9], rates[r[1]], places=11)
        (self.run_dir / (month+".xlsx")).write_bytes(raw)
        return dict(month=month, postings=pre["postedCount"], cash=cash, own=sum(unpaid), gp=sum(payable),
                    held=sum(held), nav=sum(nav), reviewFen=state["carryReview"]["totals"], irr=rates,
                    sha256=sha256(raw).hexdigest())

    def test_monthly_close_refund_capital_and_xirr(self):
        self.seed()
        self.exit_projects()
        self.declare()
        self.documents = {}
        jan = self.month_end(JAN, (450000, 325500, 120000, 120000), (635000, 376500, 130000, 130000),
                             (54000, 37800), (42000, 64800), (0, 0), (9000, 5400), 1214100, (0, 0, 0, 0),
                             (300000, 900000, -1200000), {"collect": 1100000})
        self.february()
        feb = self.month_end(FEB, (90000, 155500, 30000, 30000), (1009000, 576500, 220000, 220000),
                             (0, 0), (10000, 24800), (14000, 30000), (81000, 53200), 340300, (0, 0, 0, 0),
                             (0, 0, 0), {"payout": -873800})
        self.march()
        mar = self.month_end(MAR, (90000, 155500, 30000, 30000), (1009000, 576500, 220000, 220000),
                             (0, 0), (10000, 24800), (40000, 45000), (55000, 38200), 381300, (26000, 15000, 0, 0),
                             (0, 0, 41000), {"clawback": 41000})
        self.april()
        apr = self.month_end(APR, (0, 0, 0, 0), (1135000, 747000, 250000, 250000),
                             (0, 0), (0, 0), (50000, 45000), (55000, 63000), 0, (0, 0, 0, 0),
                             (41000, 0, -41000), {"payout": -381300})
        for day, doc in zip((JAN, FEB, MAR, APR), (jan, feb, mar, apr)):
            self.assertEqual(self.ops(day)["carryReview"]["totals"], doc["reviewFen"])
            saved, _ = self.call("review", "financial_file", id=self.documents[day[:7]], format="xlsx")
            self.assertEqual(sha256(saved).hexdigest(), doc["sha256"])
            self.assertEqual(saved, (self.run_dir / (day[:7]+".xlsx")).read_bytes())
            self.assertEqual(self.call("review", "financials", month=day[:7])["balance"]["net"], doc["nav"]*100)
        (self.run_dir / "months.json").write_text(json.dumps([jan, feb, mar, apr], indent=2), encoding="utf8")


    def test_one_cent_on_each_side_of_two_hurdles(self):
        self.seed()
        self.exit_projects()
        # A1 already used gross of L1 650,000 and L2 390,000. The next boundaries
        # are L1 100,000 more for 1.5x and L2 90,000 more for the dated 50% hurdle.
        parts = ["199999.98", "0.02", "99999.98", "0.02", "0.02", "599999.98"]
        rows = []
        for i, amount in enumerate(parts):
            batch = self.event("distribution", "S"+str(i), EXIT, project=self.ids["A"], amount=amount)
            rows.append(keyed(batch["rows"]))
            self.assertEqual(sum(r["due"] for r in batch["rows"]), int(Decimal(amount)*100))
        for lp, idx, band, limit in (("L1", 1, 0, 10000000), ("L2", 3, 1, 9000000)):
            self.assertEqual(sum(b[lp]["gross"] for b in rows[:idx]), limit-1)
            self.assertEqual((rows[idx][lp]["gross"], rows[idx][lp]["bands"][0]["index"]), (1, band))
            self.assertEqual(rows[idx+1][lp]["bands"][0]["index"], band+1)
            self.assertEqual(rows[idx][lp]["carry"], 0)
        self.assertEqual((rows[4]["L2"]["gross"], rows[4]["L2"]["carry"]), (1, 0))
        for lp, gross, fee, hold in (("L1", 450000, 90000, 36000), ("L2", 270000, 94500, 56700)):
            self.assertEqual(tuple(sum(b[lp].get(k, 0) for b in rows) for k in ("gross", "carry", "heldFrom")),
                             cents(gross, fee, hold))
        self.event("distribution", "B1", EXIT, project=self.ids["B"], amount=300000)
        state = self.ops(JAN)
        self.assertEqual(state["carryBalance"], 0)
        self.check_review(state, (0, 0), (9000, 5400), (42000, 64800))
        self.check_payables(state, self.call("review", "ledger", month=JAN[:7]), (450000, 325500, 120000, 120000),
                            (54000, 37800), (42000, 64800), 1214100, 0)

    def test_deferred_cash_does_not_move_irr_threshold(self):
        late = "2025-10-01"
        self.seed(paid_first=late)
        before = self.ops("2025-09-30")
        self.assertEqual(fields(before, ("cash", "reserved")), cents(1400000, 1300000))
        self.assertEqual(before["carryReview"]["totals"]["paid"], 0)
        self.exit_projects()
        second, _ = self.declare()
        self.assertEqual([x["base"] for x in keyed(second["rows"])["L2"]["bands"]], list(cents(90000, 180000)))
        state = self.ops(JAN)
        self.check_review(state, (0, 0), (9000, 5400), (42000, 64800))
        report = self.call("review", "financials", month=JAN[:7])
        evidence = {}
        for code, cost, receipt, unpaid in (("L2", 800000, 376500, 325500), ("G2", 200000, 130000, 120000),
                                            ("Awards 08", 2000000, 1271500, 1015500)):
            rates = [npv_rate([(START, -cost), (d, receipt), (JAN, unpaid)]) for d in (FIRST, late)]
            self.assertGreater(abs(rates[1]-rates[0]), .001)
            for src in (state["metrics"], report["performance"]):
                metric = keyed(src, "name")[code]
                self.assertAlmostEqual(metric["irr"]["rate"], rates[1], places=11)
                self.assertEqual({d for d, n, ref in metric["flows"] if n > 0 and ref != "NAV"}, {late})
            evidence[code] = dict(sameDay=rates[0], deferred=rates[1])
        (self.run_dir/"timing.json").write_text(json.dumps(evidence, indent=2), encoding="utf8")


    def test_gp_own_payment_and_first_cent_of_recoverable_carry(self):
        self.seed()
        self.exit_projects()
        self.declare()
        for gp, amount, expected in (("G1", "89999.99", 0), ("G2", "90000.01", 1)):
            entry = self.settle("payout", "EDGE-"+gp, CASH, "A2", gp, amount)
            self.assertEqual(entry["carryPaid"], expected)
        self.reject(422, "prepare", "op_preview", data=self.data(
            "clawback", "WRONG-GP", BACK, distribution=self.batch["A2"], interest=self.ids["G1"], amount="0.01"))
        self.reject(422, "prepare", "op_preview", data=self.data(
            "clawback", "TWO-CENTS", BACK, distribution=self.batch["A2"], interest=self.ids["G2"], amount="0.02"))
        back = self.settle("clawback", "CENT", BACK, "A2", "G2", "0.01")
        self.assertEqual(back["refunds"], [dict(interest=self.ids["L2"], code="L2", amount=1)])
        state = self.ops(MAR)
        self.assertEqual(fields(state["navBridge"], ("net", "gross", "payableDiff")), (1, 1, {}))
        self.assertEqual(fields(state["carryReview"]["totals"], ("whole", "declared", "refunded", "paid")),
                         (5939300, 21300000, 1, 1440000))
        ret = self.event("distribution", "ONE-CENT", RESTORE, project="@refund", amount="0.01")
        self.assertEqual([fields(x, ("code", "due", "carry")) for x in ret["rows"]], [("L2", 1, 0)])
        self.assertEqual(self.ops(APR)["navBridge"]["net"], 0)


def fingerprint():
    files = ("core business flow team contracts operations deals tiers performance carry carry_review "
             "carry_note retention accounts ledger close_control financials statement_files print_local").split()
    paths = [ROOT / "app" / (name+".py") for name in files] + [ROOT / "app/schema.sql", Path(__file__).resolve()]
    return {p.relative_to(ROOT).as_posix(): sha256(p.read_bytes()).hexdigest() for p in paths}


def main():
    start = datetime.now().astimezone()
    before = fingerprint()
    result = unittest.main(exit=False).result
    if not hasattr(Awards, "run_dir"):
        return 1
    folder = Awards.run_dir
    after = fingerprint()
    changed = [p for p in before if after[p] != before[p]]
    summary = dict(start=start.isoformat(), end=datetime.now().astimezone().isoformat(),
                   tests=result.testsRun, failures=[t.id() for t, _ in result.failures],
                   errors=[t.id() for t, _ in result.errors], skipped=[t.id() for t, _ in result.skipped],
                   sourceSHA256=before, changedDuringRun=changed,
                   evidenceSHA256={p.name: sha256(p.read_bytes()).hexdigest() for p in folder.iterdir() if p.is_file()})
    (folder / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf8")
    return int(not result.wasSuccessful() or bool(result.skipped or changed))


if __name__ == "__main__":
    sys.exit(main())
