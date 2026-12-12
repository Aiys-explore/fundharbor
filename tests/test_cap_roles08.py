"""Keel synthetic HTTP acceptance. Run from chengxu with runtime/python.exe -B."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
from threading import Barrier
import unittest
from unittest.mock import patch
from urllib.request import build_opener, ProxyHandler
from xml.etree import ElementTree
from zipfile import ZipFile

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / ".qa" / "cap-roles08"
sys.path.insert(0, str(ROOT / "tests"))
import test_hold_roles08 as hold
from test_hold_roles08 import D, JAN, A, B, FEB, SH, by, fen

HOLD, LP, GP, BANK = "应付业绩报酬留存", "应付投资人分配", "应付业绩报酬", "银行存款"
FIELDS = ("whole", "declared", "residual", "projected", "refunded", "excess", "paid",
          "paidRisk", "held", "heldRisk")
COLUMNS = ("Whole-fund scenario", "Declared", "Remaining target", "Deal scenario net",
           "Returned or redirected", "Declared excess", "GP paid net", "Paid above scenario",
           "Held", "Held within excess")
CODES = ("L1", "L2")
WHOLE = (54_000, 27_000)
DECLARED = (180_000, 67_500)
ZERO = (0, 0)
HELD = (90_000, 13_500)
REDIRECTED = (60_000, 13_500)
ALLOWED = frozenset("""
    state ops ledger op_preview op_submit op_review op_report post op_return
    team_limit team_queue team_endorse duty_grant duty_revoke switch_duty
    manual reverse close book sheet assemble artifact convert sign financials financial_preview
    interest decision
""".split())


def expected(*, declared=DECLARED, residual=ZERO, refunded=ZERO, paid=ZERO, held=ZERO, whole=WHOLE):
    """Independent fixed-input expectations in yuan. No application calculations imported."""
    result = {}
    for code, cap, gross, future, back, cash, reserve in zip(
            CODES, whole, declared, residual, refunded, paid, held, strict=True):
        net = gross - back
        excess = max(0, net - cap)
        risk = None if cash is None else max(0, cash - cap)
        result[code] = (cap, gross, future, net + future, back, excess, cash, risk, reserve, min(reserve, excess))
    result["Total"] = tuple(None if None in pair else sum(pair)
                            for pair in zip(result["L1"], result["L2"], strict=True))
    return result


def values(row, keys):
    return tuple(row[k] for k in keys)


def cents(row):
    return tuple(None if x is None else fen(x) for x in row)


def lines(entry):
    return [values(x, ("account", "dr_cr", "amount_cents")) for x in entry["lines"]]


class CapHTTP(unittest.TestCase):
    # Explicitly share the existing five-session HTTP fixture only. Do not inherit
    # HoldHTTP's test methods, case data, output directory, or balance assertions.
    setUp = hold.HoldHTTP.setUp
    log = hold.HoldHTTP.log
    save = hold.HoldHTTP.save
    ops = hold.HoldHTTP.ops
    submit = hold.HoldHTTP.submit
    review = hold.HoldHTTP.review
    post = hold.HoldHTTP.post
    event = hold.HoldHTTP.event
    transfer = hold.HoldHTTP.transfer
    duty = hold.HoldHTTP.duty
    task = hold.HoldHTTP.task
    reject = hold.HoldHTTP.reject

    @classmethod
    def setUpClass(cls):
        if ROOT != Path.cwd().resolve() or QA.resolve() != QA:
            raise RuntimeError("Run in chengxu with a local, unlinked QA directory")
        QA.mkdir(parents=True, exist_ok=True)
        cls.run_dir = Path(tempfile.mkdtemp(prefix="http-", dir=QA))
        cls.trace = cls.enterClassContext((cls.run_dir / "events.jsonl").open("x", encoding="utf-8"))
        cls.enterClassContext(patch.object(tempfile, "tempdir", str(cls.run_dir)))
        opener = build_opener(ProxyHandler({}), hold.NoRedirect())
        cls.enterClassContext(patch.object(hold.test_http, "urlopen", opener.open))
        print("Synthetic evidence:", cls.run_dir.relative_to(ROOT).as_posix(), flush=True)

    def api(self, role, path, expected=200, /, **params):
        self.assertIn(path, ALLOWED)
        if path == "convert":
            self.assertEqual(params.get("engine"), "local")
        if path == "artifact":
            self.assertIn(params.get("format"), {"workbook", "word", "pdf"})
        return hold.HoldHTTP.api(self, role, path, expected, **params)

    def data(self, kind, day=D, **kw):
        self.n += 1
        number = f"CAP-{self.n:03}"
        return dict(type=kind, number=number, day=day, ref="Keel synthetic resolution " + number, **kw)

    def distribute(self, amount="2500000", day=D, project=None):
        v = self.event("distribution", day, amount=amount, project=project or self.cobalt)
        self.batch = v["id"]
        self.number = v["data"]["number"]
        if amount == "2500000" and project is None:
            r = by(v["rows"])
            self.assertEqual(v["carry"], 24_750_000)
            self.assertEqual([values(r[k], ("gross", "carry", "carryIn", "due")) for k in (*CODES, "G")],
                             [(150_000_000, 18_000_000, 0, 132_000_000),
                              (75_000_000, 6_750_000, 0, 68_250_000),
                              (25_000_000, 0, 24_750_000, 49_750_000)])
        return v

    def with_hold(self, amount="2500000"):
        # Preserve the original project waterfall, including the marginal L1 bands.
        self.terms_ids = {}
        for lp, rate, start, hold_pct in (("L1", "10", A, "50"), ("L2", "15", B, "20")):
            tiers = {} if lp == "L2" else dict(tierMetric="moic", tiers=json.dumps(
                [dict(at="1.5", rate="20"), dict(at="2", rate="30")]))
            v = self.event("deal_terms", project=self.cobalt, interest=self.ids[lp], gp=self.ids["G"],
                           hurdle="0", carry=rate, catchup="0", dayCount="ACT365", interestMode="simple",
                           holdPct=hold_pct, releaseAfter=start, **tiers)
            self.terms_ids[lp] = v["id"]
        d = self.distribute(amount)
        if amount == "2500000":
            self.assertEqual((d["carryHeld"], d["distributable"]), (10_350_000, 239_650_000))
            self.assertEqual(tuple(by(d["rows"])[k]["heldFrom"] for k in CODES), cents(HELD))
        return d

    def payment(self, code, amount, bank, day=D, *, refund=False):
        op = "clawback" if refund else "payout"
        v = self.event(op, day, **self.transfer(code, str(amount), bank=bank))
        self.assertEqual([x for x in lines(v) if x[0] == BANK], [(BANK, "D" if refund else "C", fen(amount))])
        return v

    def check(self, state, want, *, missing=False):
        self.assertIn("carryReview", state)
        r = state["carryReview"]
        self.assertEqual(r["asof"], state["asof"])
        self.assertEqual(bool(r["issues"]), missing, r["issues"])
        self.assertCountEqual([p["code"] for p in r["rows"]], CODES)
        rows = by(r["rows"])
        rows["Total"] = r["totals"]
        for code, amounts in want.items():
            row = rows[code]
            if code != "Total":
                self.assertEqual(row["id"], self.ids[code])
                self.assertEqual(row["fundGP"], "G")
            actual = values(row, FIELDS)
            self.assertTrue(all(x is None or type(x) is int for x in actual), (code, actual))
            self.assertEqual(actual, cents(amounts), (code, FIELDS, actual, cents(amounts)))
        self.assertEqual(state["navBridge"]["estimatedCarry"], r["totals"]["residual"])
        self.assertEqual(state["navBridge"]["payableDiff"], {})
        self.log(asof=state["asof"], totalsFen=r["totals"], byLPFen={k: dict(zip(FIELDS, values(rows[k], FIELDS)))
                                                                  for k in CODES}, issues=r["issues"])
        return r

    def report(self, name, day, want, *, actor="review", missing=False):
        raw = self.api(actor, "op_report", asof=day, columns=["paid", "nav"])
        self.save(name + ".xlsx", raw)
        with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
            sheets = {sh.title: list(sh.values) for sh in wb}
        header, *rows = sheets["Carry review"]
        self.assertEqual(header, ("LP", "Fund GP", "Deal GP", *COLUMNS))
        self.assertCountEqual([r[0] for r in rows], list(want))
        for row in rows:
            self.assertEqual(row[3:], want[row[0]], row[0])
            self.assertTrue(all(n is None or type(n) in (int, float) for n in row[3:]))
        note = dict(sheets["Review basis"])
        self.assertEqual(note["As of"], day)
        self.assertIn("No automatic claim or posting", note["Case"])
        self.assertEqual(bool(note.get("Review")), missing)
        self.assertIn("Whole fund replay", sheets)
        return sheets

    def gl(self, month="2026-02"):
        return self.api("review", "ledger", month=month)

    def batch_rows(self, s, batch=None):
        return by(by(s["distributions"], "id")[batch or self.batch]["rows"])

    def test_c01_scenario_cutoff_and_no_automatic_action(self):
        ledger = self.gl("2026-01")
        before = self.ops(D)
        initial = expected(declared=ZERO, residual=DECLARED)
        self.check(before, initial)
        self.assertEqual(values(before["navBridge"], ("gross", "net")), (290_000_000, 265_250_000))
        self.assertEqual((before["carryBalance"], before["reserved"]), (0, 0))
        self.report("before", D, initial, actor="prepare")
        self.assertEqual(self.ops(D), before)
        self.assertEqual(self.gl("2026-01"), ledger)
        item = self.submit(self.data("distribution", project=self.cobalt, amount="2500000"))
        self.check(self.ops(D), initial)
        self.review(item)
        self.check(self.ops(D), initial)
        self.post(item)
        declared = self.ops(D)
        after = self.gl("2026-01")
        self.assertEqual(after["postedCount"], ledger["postedCount"] + 1)
        self.assertEqual(len(declared["records"]), len(before["records"]) + 1)
        self.assertEqual((declared["cash"], declared["reserved"], declared["carryBalance"]),
                         (250_000_000, 250_000_000, 0))
        r = self.check(declared, expected())
        self.assertEqual((r["totals"]["excess"], r["totals"]["paidRisk"]), (16_650_000, 0))
        book = self.report("declared", D, expected())
        self.assertCountEqual(book["Whole fund replay"][1:], [
            ("L1", "G", D, item["data"]["number"], 1200000, 1500000, 1200000, 0, 0, 300000, 30000),
            ("L2", "G", D, item["data"]["number"], 600000, 750000, 600000, 0, 0, 150000, 15000),
            ("L1", "G", D, "Residual", 1200000, 240000, 0, 0, 0, 240000, 24000),
            ("L2", "G", D, "Residual", 600000, 120000, 0, 0, 0, 120000, 12000)])
        self.assertEqual(self.ops(D), declared)
        self.assertEqual(self.gl("2026-01"), after)

    def test_c02_cash_missing_evidence_and_resolution(self):
        self.distribute()
        self.reject(422, "clawback", D, "G", "0.01", bank="NO-CASH")
        own = self.payment("G", 250000, "CAP-OWN")
        self.assertEqual(own["carryPaid"], 0)
        self.check(self.ops(D), expected())
        self.reject(422, "clawback", D, "G", "0.01", bank="OWN-ONLY")
        partial = self.payment("G", 10000, "CAP-PARTIAL", "2026-01-02")
        self.assertEqual(partial["carryPaid"], 1_000_000)
        self.assertFalse(partial.get("carrySources"))
        unknown = expected(paid=(None, None))
        r = self.check(self.ops("2026-01-02"), unknown, missing=True)
        self.assertIn("部分付款", "".join(r["issues"]))
        self.report("unattributed", "2026-01-02", unknown, missing=True)
        self.payment("G", 237500, "CAP-REST", "2026-01-03")
        paid = expected(paid=DECLARED)
        self.check(self.ops(JAN), paid)
        self.report("paid", JAN, paid)
        self.check(self.ops("2026-01-02", "read"), unknown, missing=True)
        self.check(self.ops(D), expected())
        self.reject(422, "payout", JAN, "G", "0.01", bank="NO-MORE")


    def test_c03_two_batches_recovery_and_refund_pool(self):
        first = self.distribute("1500000")
        self.check(self.ops(D), expected(declared=(30000, 22500), residual=(150000, 45000)))
        second = self.distribute("1000000", "2026-01-02")
        self.assertEqual([first["carry"], second["carry"]], [5_250_000, 19_500_000])
        self.check(self.ops(JAN), expected())
        self.payment("G", 295000, "SECOND-P", JAN)
        self.batch = first["id"]
        self.reject(422, "clawback", JAN, "G", "1", bank="WRONG-BATCH")
        self.payment("G", 202500, "FIRST-P", JAN)
        self.check(self.ops(JAN), expected(paid=DECLARED))
        self.reject(422, "clawback", A, "G", "52500.01", bank="OVER-FIRST")
        first_back = self.payment("G", 52500, "FIRST-R", A, refund=True)
        self.assertEqual({x["code"]: x["amount"] for x in first_back["refunds"]},
                         {"L1": 3_000_000, "L2": 2_250_000})
        self.reject(422, "clawback", A, "G", "0.01", bank="AGAIN")
        self.check(self.ops(A), expected(refunded=(30000, 22500), paid=(150000, 45000)))
        self.batch = second["id"]
        self.reject(409, "clawback", B, "G", "19500", bank="first-r")
        second_back = self.payment("G", 19500, "SECOND-R", B, refund=True)
        self.assertEqual({x["code"]: x["amount"] for x in second_back["refunds"]},
                         {"L1": 1_500_000, "L2": 450_000})
        settled = self.ops(B)
        want = expected(refunded=(45000, 27000), paid=(135000, 40500))
        original = self.check(settled, want)
        self.assertEqual(original["totals"]["excess"], 9_450_000)
        self.assertEqual([self.batch_rows(settled, v["id"])["G"]["recoverable"] for v in (first, second)],
                         [0, 17_550_000])
        self.assertEqual(by(settled["pools"], "id")["@refund"]["gross"], 7_200_000)
        refund = self.distribute("72000", B, "@refund")
        self.assertEqual({r["code"]: r["due"] for r in refund["rows"]}, {"L1": 4_500_000, "L2": 2_700_000})
        self.assertEqual(refund["carry"], 0)
        self.assertEqual(self.check(self.ops(B), want), original)
        for lp, amount in zip(CODES, (45000, 27000)):
            self.payment(lp, amount, "POOL-" + lp, B)
        final = self.ops(B)
        self.assertEqual(self.check(final, want), original)
        self.assertEqual(by(final["pools"], "id")["@refund"]["gross"], 0)
        self.assertEqual((final["cash"], final["reserved"], final["available"]), (200_250_000, 200_250_000, 0))
        report = self.report("two-batches", B, want)
        self.assertCountEqual([x[3] for x in report["Whole fund replay"][1:]],
                              [first["data"]["number"], second["data"]["number"], "Residual"] * 2)
        self.check(self.ops(JAN), expected(paid=DECLARED))

    def test_c04_scope_fund_role_and_missing_valuation(self):
        harbor = by(self.api("admin", "state", fund="")["funds"], "name")["Harbor I"]["id"]
        self.assertNotIn("carryReview", self.api("review", "ops", fund=harbor, asof=D))
        raw = self.api("prepare", "op_report", fund=harbor, asof=D)
        with closing(load_workbook(BytesIO(raw), read_only=True)) as wb:
            self.assertTrue({"Carry review", "Whole fund replay", "Review basis"}.isdisjoint(wb.sheetnames))
        missing = self.ops("2025-12-01")["carryReview"]
        self.assertEqual((missing["totals"], missing["rows"], missing["trace"]), (None, [], []))
        self.assertTrue(missing["issues"])
        self.distribute()
        self.payment("G", 497500, "PRIVATE-REFERENCE")
        for actor in ("prepare", "review", "read"):
            s = self.ops(D, actor)
            self.check(s, expected(paid=DECLARED))
            if actor == "read":
                self.assertNotIn("PRIVATE-REFERENCE", json.dumps(s))
                self.assertTrue(all({"data", "bank", "signature"}.isdisjoint(x["payload"]) for x in s["records"]))
        for actor in ("ir", "admin"):
            self.api(actor, "ops", 403, asof=D)
        for actor in ("ir", "admin", "read"):
            self.api(actor, "op_report", 403, asof=D)
        for scope in ("investor", "ledger", "reporting", "delivery", "operations"):
            duty = self.duty("read", scope=scope)
            if scope in ("investor", "ledger"):
                s = self.ops(D, "read")
                self.assertNotIn("carryReview", s)
                self.assertEqual(s["distributions"], [])
            elif scope == "operations":
                self.check(self.ops(D, "read"), expected(paid=DECLARED))
                self.report("delegated", D, expected(paid=DECLARED), actor="read")
                self.api("admin", "duty_revoke", id=duty, reason="QA scope closed")
                self.api("read", "op_report", 403, asDuty=duty, asof=D)
                self.assertEqual(self.api("read", "state")["role"], "read")
            else:
                self.api("read", "ops", 403, asof=D)
            self.api("read", "op_report", 403, asof=D)

    def test_c05_lp_shortfall_cannot_offset_another_lp(self):
        self.event("terms", interest=self.ids["L2"], gp=self.ids["G"], carry="50", hurdle="0", catchup="0")
        self.distribute()
        self.payment("G", 497500, "CAP-NET")
        want = expected(paid=DECLARED, whole=(54000, 135000))
        r = self.check(self.ops(D), want)
        self.assertEqual(values(r["totals"], ("whole", "declared", "excess", "paidRisk")),
                         (18_900_000, 24_750_000, 12_600_000, 12_600_000))
        self.report("separate-lps", D, want)

    def test_c06_different_gp_only_affected_lp_is_unknown(self):
        gp = self.api("prepare", "interest", name="Keel Second GP", code="G2", kind="GP",
                      commit="1", effective=D, rate="0", clause="Keel synthetic L2")
        self.api("review", "decision", id=gp["id"], version=1, accept=True)
        self.ids["G2"] = gp["id"]
        self.admit("G2", D, "2029-12-31")
        self.event("deal_terms", interest=self.ids["L2"], project=self.cobalt, gp=self.ids["G2"],
                   hurdle="0", carry="15", catchup="0", dayCount="ACT365", interestMode="simple")
        v = self.event("distribution", project=self.cobalt, amount="2500000")
        self.batch = v["id"]
        self.payment("G", 350000, "G-PART")
        self.payment("G2", 67500, "G2-ALL")
        want = expected(paid=(100000, None))
        r = self.check(self.ops(D), want, missing=True)
        rows = by(r["rows"])
        self.assertEqual([values(rows[k], ("fundGP", "gp", "mixed")) for k in CODES],
                         [("G", ["G"], False), ("G", ["G2"], True)])
        self.report("two-gps", D, want, missing=True)

    def admit(self, code, day, expires):
        return self.event("kyc", day, interest=self.ids[code], category="entity", owners="Test",
                          identity="Synthetic", signer="QA", screening="Verified", clearance="passed",
                          suitability="Checked", signed=day, expires=expires)


    def redirect(self, lp, day, amount, remaining):
        before = self.ops(day)
        v = self.event("hold_return", day, **self.transfer(lp, str(amount)))
        self.assertEqual(values(v, ("beneficiary", "code", "charged", "fromGP", "batch", "terms", "releaseAfter",
                                    "project", "remaining", "amount")),
                         (self.ids[lp], lp, lp, "G", self.number, self.terms_ids[lp], A if lp == "L1" else B,
                          self.cobalt, fen(remaining), fen(amount)))
        self.assertEqual(lines(v), [(HOLD, "D", fen(amount)), (LP, "C", fen(amount))])
        self.assertNotIn("bank", v)
        after = self.ops(day)
        for field in ("cash", "reserved", "available", "carryBalance"):
            self.assertEqual(after[field], before[field], field)
        for field in ("cash", "gross", "net", "bookNet", "liabilities", "assets", "complete", "diff"):
            self.assertEqual(after["navBridge"][field], before["navBridge"][field], field)
        self.assertTrue(after["navBridge"]["complete"])
        self.assertEqual(after["navBridge"]["payableDiff"], {})
        for code in (*CODES, "G"):
            old = self.batch_rows(before)[code]
            new = self.batch_rows(after)[code]
            self.assertEqual(new["due"], old["due"])
            delta = fen(amount) if code == lp else 0
            self.assertEqual(new["remaining"] - old["remaining"], -fen(amount) if code == "G" else delta)
            self.assertEqual(new["payableNow"] - old["payableNow"], delta)
            self.assertEqual(by(after["people"])[code]["unpaid"] - by(before["people"])[code]["unpaid"], delta)
        accounts = by(after["navBridge"]["accounts"], "name")
        prior = by(before["navBridge"]["accounts"], "name")
        self.assertEqual([accounts[k]["balance"] - prior[k]["balance"] for k in (HOLD, LP, GP, BANK)],
                         [fen(amount), -fen(amount), 0, 0])
        self.log(transferLP=lp, transferredFen=fen(amount), cashFen=after["cash"],
                 reservedFen=after["reserved"], netFen=after["navBridge"]["net"],
                 remainingFen={k: v["remaining"] for k, v in self.batch_rows(after).items()})
        return v

    def test_r01_return_release_and_exact_payment_caps(self):
        self.with_hold()
        self.check(self.ops(JAN), expected(held=HELD))
        self.reject(422, "payout", D, "G", "394000.01", bank="TOO-SOON")
        one = self.redirect("L1", A, 60000, 30000)
        a = self.ops(A)
        self.check(a, expected(held=(30000, 13500), refunded=(60000, 0)))
        self.assertEqual(values(self.batch_rows(a)["G"], ("remaining", "payableNow", "carryRemaining", "redirected")),
                         (43_750_000, 39_400_000, 18_750_000, 6_000_000))
        self.reject(409, "hold_release", A, "L1", "30000.01")
        self.reject(409, "hold_return", A, "L1", "30000.01")
        release = self.event("hold_release", A, **self.transfer("L1", "30000"))
        self.assertEqual(lines(release), [(HOLD, "D", 3_000_000), (GP, "C", 3_000_000)])
        two = self.redirect("L2", B, 13500, 0)
        for lp in CODES:
            for op in ("hold_return", "hold_release"):
                self.reject(409, op, B, lp, "0.01")
        before = self.ops(B)
        self.assertNotIn("@refund", by(before["pools"], "id"))
        self.check(before, expected(refunded=REDIRECTED))
        self.assertEqual(values(before, ("cash", "reserved", "available")), (250_000_000, 250_000_000, 0))
        self.assertEqual(values(before["navBridge"], ("gross", "net")), (40_000_000, 40_000_000))
        self.assertEqual([self.batch_rows(before)[k]["remaining"] for k in ("G", "L1", "L2")],
                         [42_400_000, 138_000_000, 69_600_000])
        ledger = self.gl()
        self.assertEqual((ledger["debit"], ledger["credit"]), (10_350_000, 10_350_000))
        self.assertEqual([e["item"] for e in ledger["entries"]], [one["id"], release["id"], two["id"]])
        for e, v in zip(ledger["entries"], (one, release, two)):
            self.assertEqual(lines(e), lines(v))
            self.assertEqual(values(e, ("maker", "reviewer", "operator")), ("经办01", "复核02", "复核02"))
        for code, amount in (("G", 424000), ("L1", 1380000), ("L2", 696000)):
            self.reject(422, "payout", B, code, f"{amount}.01", bank="OVER-" + code)
            v = self.payment(code, amount, "PAY-" + code, B)
            self.assertEqual(v["carryPaid"], 17_400_000 if code == "G" else 0)
            if code == "G":
                self.assertEqual({x["code"]: x["amount"] for x in v["carrySources"]},
                                 {"L1": 12_000_000, "L2": 5_400_000})
            self.reject(422, "payout", B, code, "0.01", bank="AGAIN-" + code)
        paid = self.ops(B)
        self.check(paid, expected(refunded=REDIRECTED, paid=(120000, 54000)))
        self.assertEqual(values(paid, ("cash", "available", "reserved")), (0, 0, 0))
        self.assertEqual([self.batch_rows(paid)[k]["remaining"] for k in (*CODES, "G")], [0, 0, 0])
        self.assertEqual(self.batch_rows(paid)["G"]["recoverable"], 17_400_000)
        self.reject(422, "clawback", B, "G", "174000.01", bank="RETURNED-NOT-PAID")
        self.reject(422, "clawback", B, "L1", "0.01", bank="LP-NOT-GP")
        back = self.payment("G", 174000, "ACTUAL-RECOVERY", FEB, refund=True)
        self.assertEqual({r["code"]: r["amount"] for r in back["refunds"]}, {"L1": 12_000_000, "L2": 5_400_000})
        self.reject(422, "clawback", FEB, "G", "0.01", bank="REPEAT")
        final = self.ops(FEB)
        self.check(final, expected(refunded=DECLARED))
        self.assertEqual((final["cash"], by(final["pools"], "id")["@refund"]["gross"]), (17_400_000,) * 2)
        self.assertEqual([self.batch_rows(final)[k]["refundPaid"] for k in CODES], [12_000_000, 5_400_000])
        self.assertEqual(tuple(self.batch_rows(final)[k]["transferred"] for k in CODES), cents(REDIRECTED))
        self.api("prepare", "op_preview", 409, data=self.data("distribution", FEB, amount="174000.01",
                                                             project="@refund"))
        self.distribute("174000", FEB, "@refund")
        self.check(self.ops(FEB), expected(refunded=DECLARED))
        self.check(self.ops(JAN), expected(held=HELD))
        self.report("recovered", FEB, expected(refunded=DECLARED))

    def test_r02_partial_attributed_payment_and_lp_already_paid(self):
        self.with_hold()
        self.payment("L1", 1320000, "ORIGINAL-LP")
        part = self.payment("G", 346000, "FIRST-GP")
        # Available sources 90,000 : 54,000 = 5 : 3. A 96,000 payment funds 60,000 / 36,000.
        self.assertEqual({p["code"]: p["amount"] for p in part["carrySources"]},
                         {"L1": 6_000_000, "L2": 3_600_000})
        self.check(self.ops(D), expected(held=HELD, paid=(60000, 36000)))
        self.redirect("L1", A, 90000, 0)
        self.reject(422, "payout", A, "L1", "90000.01", bank="LP-EXTRA")
        self.payment("L1", 90000, "TOP-UP", A)
        self.reject(422, "payout", A, "G", "48000.01", bank="GP-EXTRA")
        self.payment("G", 48000, "REST-GP", A)
        self.redirect("L2", B, 13500, 0)
        self.reject(422, "payout", B, "G", "0.01", bank="AGAIN")
        self.reject(422, "clawback", B, "G", "144000.01", bank="OVER")
        self.payment("L2", 696000, "L2-ALL", B)
        s = self.ops(B)
        self.check(s, expected(refunded=HELD, paid=(90000, 54000)))
        self.assertEqual(values(s, ("cash", "reserved", "available")), (0, 0, 0))
        self.assertEqual([by(s["people"])[k]["unpaid"] for k in (*CODES, "G")], [0, 0, 0])
        self.assertEqual(self.batch_rows(s)["G"]["recoverable"], 14_400_000)


    def test_r03_invalid_fields_wrong_source_and_ordering(self):
        self.with_hold()
        baseline = self.gl()
        data = self.data("hold_return", A, **self.transfer("L1", "1"))
        for status, changed in (
            (409, dict(day=JAN)), (409, dict(day="2026-02-09", interest=self.ids["L2"])),
            (422, dict(day="2026-02-29")), (422, dict(day="2026-2-1")), (422, dict(day="2100-01-01")),
            (409, dict(interest=self.ids["G"])), (409, dict(interest="unknown")),
            (404, dict(distribution=self.cobalt)), (404, dict(distribution="")),
            (409, dict(bank="NOT-A-CASH-ENTRY")), (409, dict(amount="90000.01")),
            (409, dict(interest=self.ids["L2"], day=B, amount="13500.01")),
            (422, dict(ref="  ")), (422, dict(ref="R" * 501)),
        ):
            with self.subTest(status=status, field=next(iter(changed))):
                self.api("prepare", "op_preview", status, data=dict(data, **changed))
        for key in ("ref", "amount"):
            self.api("prepare", "op_preview", 422, data={k: v for k, v in data.items() if k != key})
        for amt in ("0", "-1", "1e3", "0.001", "", "1,000", "NaN", 1, True):
            with self.subTest(amount=amt):
                self.api("prepare", "op_preview", 422, data=dict(data, amount=amt))
        self.api("prepare", "manual", 409, number="CAP-MANUAL", day=A, memo="QA linked payable",
                 lines=[dict(side="D", account=HOLD, amount="1"), dict(side="C", account=LP, amount="1")])
        self.assertEqual(self.gl(), baseline)
        self.check(self.ops(B), expected(held=HELD))
        self.redirect("L2", B, "0.01", "13499.99")
        self.reject(409, "hold_return", A, "L1", "1")
        self.reject(409, "hold_release", A, "L1", "1")
        self.reject(409, "payout", A, "G", "1", bank="BACKDATED")
        self.check(self.ops(A), expected(held=HELD))
        self.check(self.ops(B), expected(held=(90000, Decimal("13499.99")), refunded=(0, Decimal("0.01"))))

    def test_r04_kyc_expiry_freeze_and_revalidation(self):
        self.with_hold()
        self.admit("L1", "2026-01-03", JAN)
        self.reject(409, "hold_return", A, "L1", "1")
        self.admit("L1", A, B)
        self.redirect("L1", A, 1000, 89000)
        self.redirect("L1", B, 1000, 88000)
        self.reject(409, "hold_return", "2026-02-11", "L1", "1")
        pending = self.submit(self.data("hold_return", B, **self.transfer("L2", "1000")))
        approved = self.submit(self.data("hold_return", B, **self.transfer("L2", "2000")))
        self.review(approved)
        self.event("freeze", B, interest=self.ids["L2"])
        self.reject(409, "hold_return", B, "L2", "1")
        self.review(pending, "review", 409)
        self.post(approved, "review", 409)
        self.check(self.ops(B), expected(held=(88000, 13500), refunded=(2000, 0)))
        self.assertEqual(len(self.gl()["entries"]), 2)
        self.admit("L2", "2026-02-11", FEB)
        self.redirect("L2", FEB, 13500, 0)
        self.check(self.ops(FEB), expected(held=(88000, 0), refunded=(2000, 13500)))

    def test_r05_independence_fund_and_role_guards(self):
        self.with_hold()
        data = self.data("hold_return", A, **self.transfer("L1", "9900"))
        sig = self.api("prepare", "op_preview", data=data)["signature"]
        for actor in ("review", "read", "admin", "ir"):
            self.api(actor, "op_preview", 403, data=data)
            self.api(actor, "op_submit", 403, data=data, signature=sig)
        harbor = by(self.api("admin", "state", fund="")["funds"], "name")["Harbor I"]["id"]
        self.api("prepare", "op_preview", 404, data=data, fund=harbor)
        self.api("prepare", "op_submit", 404, data=data, fund=harbor, signature=sig)
        item = self.submit(data)
        self.api("review", "op_review", 404, id=item["id"], version=1, accept=True, fund=harbor)
        for actor in ("prepare", "read", "admin", "ir"):
            self.review(item, actor, 403)
        self.assertNotIn(item["id"], by(self.ops(A, "read")["records"], "id"))
        self.duty("prepare", "9900")
        self.review(item, "prepare", 403)
        self.duty("read", "9900", scope="ledger")
        self.review(item, "read", 403)
        self.review(item)
        self.api("review", "post", 404, id=item["id"], version=2, fund=harbor)
        for actor in ("prepare", "read", "admin", "ir"):
            self.post(item, actor, 403)
        self.api("read", "switch_duty", id="")
        self.check(self.ops(A, "read"), expected(held=HELD))
        self.assertNotIn(item["id"], by(self.ops(A, "read")["records"], "id"))
        self.post(item)
        view = self.ops(A, "read")
        self.assertIn(item["id"], by(view["records"], "id"))
        self.assertNotIn(data["ref"], json.dumps(view))
        self.check(view, expected(held=(80100, 13500), refunded=(9900, 0)))
        self.assertEqual([entry["item"] for entry in self.gl()["entries"]], [item["id"]])


    def test_r06_limit_first_review_revocation_and_post(self):
        self.with_hold()
        self.api("admin", "team_limit", threshold="13500", reason="Keel dual review")
        low = self.duty("read", "13499.99")
        below = self.submit(self.data("hold_return", A, **self.transfer("L1", "13499.99")))
        q = self.task(below)
        self.assertEqual((q["required"], q["amount"]), (False, 1_349_999))
        self.review(below, "read", asDuty=low)
        self.post(below, "read", asDuty=low)
        item = self.submit(self.data("hold_return", B, **self.transfer("L2", "13500")))
        q = self.task(item)
        self.assertEqual(values(q, ("amount", "scope", "required", "endorsedBy")), (1_350_000, "operations", True, ""))
        stamp = dict(key=q["key"], stamp=q["stamp"])
        self.review(item, "review", 409)
        self.api("read", "team_endorse", 403, asDuty=low, **stamp)
        exact = self.duty("read", "13500")
        self.api("read", "team_endorse", 409, asDuty=low, **stamp)
        self.api("read", "team_endorse", asDuty=exact, **stamp)
        self.review(item, "read", 403)
        self.api("admin", "duty_revoke", id=exact, reason="Synthetic transfer revoked")
        self.api("read", "team_queue", 403, asDuty=exact)
        self.assertEqual(self.api("read", "state")["role"], "read")
        self.assertEqual(self.task(item)["endorsedBy"], "")
        self.review(item, "review", 409)
        q = self.task(item)
        self.api("review", "team_endorse", key=q["key"], stamp=q["stamp"])
        self.review(item, "review", 403)
        self.api("read", "switch_duty", id=low)
        self.review(item, "read", 403, asDuty=low)
        high = self.duty("ir", "13500")
        self.review(item, "ir", asDuty=high)
        self.post(item, "read", 403, asDuty=low)
        self.assertEqual(self.ops(B)["retention"]["total"], 9_000_001)
        self.post(item, "ir", asDuty=high)
        self.assertNotIn(q["key"], by(self.api("review", "team_queue")["rows"], "key"))
        self.assertEqual(self.ops(B)["retention"]["total"], 7_650_001)
        self.assertEqual([values(e, ("source", "maker", "reviewer", "operator", "amount")) for e in self.gl()["entries"]],
                         [(below["data"]["number"], "经办01", "只读04", "只读04", 1_349_999),
                          (item["data"]["number"], "经办01", "分发03", "分发03", 1_350_000)])

    def test_r07_signature_replay_and_concurrent_source_change(self):
        self.with_hold()
        data = self.data("hold_return", B, **self.transfer("L1", "1500"))
        sig = self.api("prepare", "op_preview", data=data)["signature"]
        for change in (dict(ref="Changed basis"), dict(amount="1500.01"), dict(interest=self.ids["L2"]),
                       dict(type="hold_release"), dict(day=FEB)):
            self.api("prepare", "op_submit", 409, data=dict(data, **change), signature=sig)
        pending = self.submit(self.data("hold_return", B, **self.transfer("L1", "300")))
        approved = self.submit(self.data("hold_release", B, **self.transfer("L1", "400")))
        self.review(approved)
        item = self.submit(self.data("hold_return", B, **self.transfer("L1", "10000")))
        self.api("prepare", "op_submit", 409, data=item["data"], signature=item["signature"])
        self.api("review", "post", 409, id=item["id"], version=1)
        self.review(item)
        self.review(item, "review", 409)
        self.post(item)
        self.post(item, "review", 409)
        self.api("prepare", "op_submit", 409, data=data, signature=sig)
        self.review(pending, "review", 409)
        self.post(approved, "review", 409)
        self.api("prepare", "reverse", 409, number="CAP-REV", original=item["id"], day=B, memo="Synthetic reversal")
        self.check(self.ops(B), expected(held=(80000, 13500), refunded=(10000, 0)))
        gl = self.gl()
        self.assertEqual([r["item"] for r in gl["entries"]], [item["id"]])
        self.assertCountEqual(gl["blocked"], [v["data"]["number"] for v in (approved, pending)])

    def compete(self, other):
        self.with_hold()
        self.duty("read", "90000")
        actions = [self.submit(self.data(kind, A, **self.transfer("L1", amount)))
                   for kind, amount in (("hold_return", "45000"), (other, "45000.01"))]
        for item in actions:
            self.review(item)
        start = Barrier(2)

        def post_one(role, item):
            start.wait(timeout=10)
            try:
                self.clients[role].post("post", fund=self.f, id=item["id"], version=2)
                return 200
            except AssertionError as err:
                self.assertEqual(err.args[0][:3], ("post", 200, 409))
                return 409

        roles = ("review", "read")
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(post_one, roles, actions))
        for role, v, status in zip(roles, actions, statuses):
            self.log(path="post", role=role, op=v["type"], number=v["data"]["number"],
                     amount=v["amount"], competing=True, status=status)
        self.assertCountEqual(statuses, [200, 409])
        win, lose = (actions[statuses.index(s)] for s in (200, 409))
        redirected = win["amount"] if win["type"] == "hold_return" else 0
        released = win["amount"] - redirected
        s = self.ops(A)
        self.check(s, expected(held=(Decimal(9_000_000 - win["amount"]) / 100, 13500),
                               refunded=(Decimal(redirected) / 100, 0)))
        rows = self.batch_rows(s)
        self.assertEqual((rows["G"]["payableNow"], rows["L1"]["payableNow"]),
                         (39_400_000 + released, 132_000_000 + redirected))
        lp = by(s["retention"]["rows"], "lp")["L1"]
        self.assertEqual(values(lp, ("released", "transferred", "outstanding")),
                         (released, redirected, 9_000_000 - win["amount"]))
        gl = self.gl()
        self.assertEqual([r["item"] for r in gl["entries"]], [win["id"]])
        self.assertEqual(gl["blocked"], [lose["data"]["number"]])
        self.assertEqual(lines(gl["entries"][0]), lines(win))
        self.post(lose, "review", 409)

    def test_r08_parallel_two_returns(self):
        self.compete("hold_return")

    def test_r09_parallel_return_and_release(self):
        self.compete("hold_release")


    def test_r10_excel_retention_journal_and_locked_cutoff(self):
        self.with_hold()
        one = self.redirect("L1", A, 60000, 30000)
        rel = self.event("hold_release", A, **self.transfer("L1", "10000"))
        two = self.redirect("L2", B, 3500, 10000)
        want = expected(held=(20000, 10000), refunded=(60000, 3500))
        self.check(self.ops(FEB), want)
        jan = self.report("january", JAN, expected(held=HELD))
        feb = self.report("february", FEB, want)
        header = ("Batch", "Declared", "LP", "GP", "Retained", "Released", "Outstanding",
                  "Earliest release", "Project", "To LP")
        original = [(self.number, D, "L1", "G", 90000, 0, 90000, A, "Cobalt", 0),
                    (self.number, D, "L2", "G", 13500, 0, 13500, B, "Cobalt", 0)]
        final = [(self.number, D, "L1", "G", 90000, 10000, 20000, A, "Cobalt", 60000),
                 (self.number, D, "L2", "G", 13500, 0, 10000, B, "Cobalt", 3500)]
        self.assertCountEqual(jan["Carry retention"][1:], original)
        self.assertEqual(feb["Carry retention"][0], header)
        self.assertCountEqual(feb["Carry retention"][1:], final)
        self.assertEqual({r[2]: r[12:15] for r in feb["Waterfall"][1:]},
                         {"L1": (1320000, 1380000, 0), "L2": (682500, 686000, 0), "G": (497500, 434000, 184000)})
        events = [row for row in feb["Events"][1:] if row[2] == "hold_return"]
        self.assertEqual(len(events), 2)
        for item in (one, two):
            r = next(row for row in events if row[0] == item["data"]["number"])
            self.assertEqual(r[1:8], (item["day"], "hold_return", item["amount"] // 100,
                                      item["data"]["ref"], None, "经办01", "复核02"))
            self.assertEqual(r[9], item["signature"])
        self.assertFalse(any(r[2] == "hold_return" for r in jan["Events"][1:]))
        entries = [(v["data"]["number"], account, amount if side == "D" else 0, amount if side == "C" else 0)
                   for v, amount, credit in ((one, 60000, LP), (rel, 10000, GP), (two, 3500, LP))
                   for account, side in ((HOLD, "D"), (credit, "C"))]
        gl = self.api("review", "book", month="2026-02")
        self.save("ledger-february.xlsx", gl)
        with closing(load_workbook(BytesIO(gl), read_only=True, data_only=True)) as wb:
            self.assertCountEqual([(r[2], *r[4:7]) for r in list(wb["凭证明细"].values)[1:]], entries)
            tb = {r[0]: r[-1] for r in wb["科目试算"].values}
            self.assertEqual(values(tb, (HOLD, GP, LP, BANK)), (-30000, -154000, -2316000, 2500000))
        for lang in ("zh", "en"):
            params = dict(month="2026-02", language=lang)
            report = self.api("prepare", "financials", **params)
            self.assertEqual(report["cash"]["details"], [])
            raw = self.api("prepare", "financial_preview", signature=report["signature"], format="xlsx", **params)
            self.save("financial-" + lang + ".xlsx", raw)
            with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
                hdr, *rows = wb["Carry retention"].values
                self.assertEqual(hdr[-1], "转付 LP" if lang == "zh" else "To LP")
                self.assertCountEqual(rows, final)
                self.assertCountEqual([(r[2], *r[4:7]) for r in list(wb["Journal"].values)[1:]], entries)
        for month in ("2026-01", "2026-02"):
            pre = self.api("review", "ledger", month=month, precheck=True)
            self.assertEqual((pre["hardStops"], pre["warnings"], pre["blocked"]), ([], [], []))
            self.api("review", "close", month=month, signature=pre["signature"], precheck=pre["precheck"])
        self.assertIn("锁", self.reject(409, "hold_return", FEB, "L1", "1"))
        self.redirect("L1", "2026-03-01", 20000, 0)
        self.check(self.ops(FEB), want)
        self.assertCountEqual(self.report("february-after-march", FEB, want)["Carry retention"][1:], final)

    def test_r11_preserve_approved_gp_lp_notices(self):
        import pymupdf

        d = self.with_hold()
        docs = {}
        for code, expected_fields in (
            ("G", dict(GROSS=250000, CARRY_IN=247500, ENTITLEMENT=497500, CARRY_HELD=103500, TOTAL=394000)),
            ("L1", dict(GROSS=1500000, CARRY=180000, TOTAL=1320000)),
            ("L2", dict(GROSS=750000, CARRY=67500, TOTAL=682500)),
        ):
            args = dict(capital=self.batch, interest=self.ids[code])
            raw = self.api("prepare", "sheet", **args)
            fields = hold.HoldHTTP.sheet_values(raw)
            self.assertEqual(values(fields, ("NUMBER", "CODE", "DUE")), (self.number, code, D))
            self.assertEqual({k: fields[k] for k in expected_fields}, expected_fields)
            self.save("original-" + code + ".xlsx", raw)
            # The required example.invalid field exists only in the isolated workbook.
            packet = self.api("prepare", "assemble", excel=hold.HoldHTTP.upload(raw), **args)
            pid = packet["id"]
            word = self.api("review", "artifact", id=pid, format="word")
            self.save("original-" + code + ".docx", word)
            with ZipFile(BytesIO(word)) as doc:
                root = ElementTree.fromstring(doc.read("word/document.xml"))
                text = "".join(t.text or "" for t in root.findall(".//{*}t"))
            draft = self.api("prepare", "convert", id=pid, engine="local")
            self.api("ir", "artifact", 403, id=pid, format="pdf")
            approved = self.api("review", "sign", id=pid, hash=draft["hash"], accept=True)
            self.assertEqual(approved["status"], "approved")
            pdf = self.api("ir", "artifact", id=pid, format="pdf")
            self.assertEqual(sha256(pdf).hexdigest(), draft["hash"])
            self.save("approved-" + code + ".pdf", pdf)
            with pymupdf.open(stream=pdf, filetype="pdf") as pages:
                body = "".join("".join(p.get_text() for p in pages).split())
            for value in [self.number, D, *[f"{n:,.2f}" for n in expected_fields.values()]]:
                self.assertIn(value, text)
                self.assertIn(value, body)
            docs[code] = (args, fields, pid, word, pdf)
        self.redirect("L1", A, 60000, 30000)
        self.event("hold_release", A, **self.transfer("L1", "30000"))
        self.redirect("L2", B, 13500, 0)
        for code, amount in (("L1", 1380000), ("L2", 696000), ("G", 424000)):
            self.payment(code, amount, "FINAL-" + code, B)
        self.payment("G", 174000, "GP-CASH-BACK", FEB, refund=True)
        s = self.ops(FEB)
        self.assertEqual(by(s["records"], "id")[self.batch]["payload"]["rows"], d["rows"])
        for code, (args, fields, pid, word, pdf) in docs.items():
            after = self.api("prepare", "sheet", **args)
            self.assertEqual(hold.HoldHTTP.sheet_values(after), fields)
            self.save("after-" + code + ".xlsx", after)
            for fmt, role, original in (("word", "review", word), ("pdf", "ir", pdf)):
                current = self.api(role, "artifact", id=pid, format=fmt)
                self.assertEqual(sha256(current).digest(), sha256(original).digest())
                self.log(notice=code, originalFormat=fmt, unchangedSHA256=sha256(current).hexdigest())


    def test_r12_same_lp_two_batches_no_cross_use(self):
        first = self.with_hold("1500000")
        second = self.distribute("1000000")
        self.assertEqual([v["carryHeld"] for v in (first, second)], [1_950_000, 8_400_000])
        self.batch = first["id"]
        self.reject(409, "hold_return", A, "L1", "15000.01")
        self.reject(409, "hold_return", B, "L2", "4500.01")
        self.batch = second["id"]
        self.redirect("L1", A, 15000, 60000)
        self.reject(409, "hold_return", A, "L1", "60000.01")
        self.batch = first["id"]
        self.event("hold_release", A, **self.transfer("L1", "15000"))
        self.reject(409, "hold_return", A, "L1", "0.01")
        self.reject(422, "payout", A, "L1", "870000.01", bank="FIRST-EXTRA")
        s = self.ops(A)
        self.check(s, expected(held=(60000, 13500), refunded=(15000, 0)))
        self.assertEqual([values(self.batch_rows(s, d["id"])["G"], ("remaining", "retained", "payableNow"))
                          for d in (first, second)],
                         [(20_250_000, 450_000, 19_800_000), (28_000_000, 6_900_000, 21_100_000)])
        self.assertEqual([self.batch_rows(s, d["id"])["L1"]["remaining"] for d in (first, second)],
                         [87_000_000, 46_500_000])
        self.payment("G", 198000, "BATCH1-G", A)
        self.reject(422, "clawback", A, "G", "48000.01", bank="BATCH1-EXTRA")
        self.batch = second["id"]
        self.reject(422, "clawback", A, "G", "0.01", bank="BATCH2-NONE")
        self.payment("G", 211000, "BATCH2-G", A)
        self.reject(422, "clawback", A, "G", "111000.01", bank="BATCH2-EXTRA")
        self.check(self.ops(A), expected(held=(60000, 13500), refunded=(15000, 0), paid=(105000, 54000)))

    def test_r13_cent_rounding_and_zero_hold_batch(self):
        first = self.with_hold("1000000.17")
        middle = self.distribute("0.17")
        last = self.distribute("0.17")
        self.assertEqual([by(v["rows"])["L1"]["carry"] for v in (first, middle, last)], [1, 1, 1])
        self.assertEqual([by(v["rows"])["L1"].get("heldFrom", 0) for v in (first, middle, last)], [1, 0, 1])
        self.batch = middle["id"]
        self.reject(409, "hold_return", A, "L1", "0.01")
        self.batch = last["id"]
        self.reject(409, "hold_return", A, "L1", "0.02")
        self.redirect("L1", A, "0.01", 0)
        self.reject(409, "hold_return", A, "L1", "0.01")
        self.reject(409, "hold_release", A, "L1", "0.01")
        s = self.ops(A)
        rows = [row for row in s["retention"]["rows"] if row["lp"] == "L1"]
        self.assertEqual({r["number"]: (r["outstanding"], r["transferred"]) for r in rows},
                         {first["data"]["number"]: (1, 0), last["data"]["number"]: (0, 1)})
        self.assertEqual(values(by(s["carryReview"]["rows"])["L1"], ("declared", "refunded", "held")), (3, 1, 1))
        self.assertEqual(lines(self.gl()["entries"][0]), [(HOLD, "D", 1), (LP, "C", 1)])

    def test_c07_revaluation_changes_scenario_without_creating_claim(self):
        initial = self.ops(D)
        juniper = by(initial["projects"], "name")["Juniper"]["id"]
        self.assertEqual(self.event("carry_accrual")["delta"], 24_750_000)
        self.check(self.ops(D), expected(declared=ZERO, residual=DECLARED))
        self.assertEqual(self.distribute()["releaseCarry"], 24_750_000)
        self.payment("G", 497500, "FULL-DAY1")
        old = self.ops(D)
        self.check(old, expected(paid=DECLARED))
        self.event("mark", A, project=juniper, amount="1500000")
        new = self.ops(A)
        want = expected(whole=(180000, 90000), paid=DECLARED, residual=(30000, 15000))
        self.check(new, want)
        self.assertEqual(values(new["carryReview"]["totals"], ("whole", "projected", "excess", "paidRisk")),
                         (27_000_000, 29_250_000, 0, 0))
        self.assertEqual(values(new, ("cash", "reserved", "carryBalance")), (200_250_000, 200_250_000, 0))
        self.assertEqual(self.batch_rows(old), self.batch_rows(new))
        self.assertEqual(self.gl()["entries"], [])
        self.event("mark", B, project=juniper, amount="400000")
        self.check(self.ops(B), expected(paid=DECLARED))
        self.check(self.ops(A), want)
        self.check(self.ops(D), expected(paid=DECLARED))
        self.assertEqual(self.gl()["entries"], [])



def sha(path):
    return sha256(path.read_bytes()).hexdigest()


def fingerprint():
    sources = """app/carry_review.py app/retention.py app/operations.py app/deal_example.py app/deals.py
        app/performance.py app/tiers.py app/flow.py app/ledger.py app/close_control.py app/team.py
        app/accounts.py app/packets.py app/reporting.py app/financials.py app/statement_files.py
        app/print_local.py app/launch.py app/server.py tests/test_http.py tests/test_hold_roles08.py
        tests/test_cap_roles08.py"""
    return {name: sha(ROOT / name) for name in sources.split()}


def main():
    start = datetime.now(SH)
    before = fingerprint()
    result = unittest.main(exit=False).result
    if not hasattr(CapHTTP, "run_dir"):
        return 1
    path = CapHTTP.run_dir
    end = datetime.now(SH)
    after = fingerprint()
    events = [json.loads(s) for s in (path / "events.jsonl").read_text(encoding="utf-8").splitlines()]
    requests = [e for e in events if "path" in e]
    files = {e["case"] + "/" + e["file"]: e["sha256"] for e in events if "file" in e}
    actual = {p.relative_to(path).as_posix(): sha(p) for p in path.rglob("*") if p.is_file()
              and p != path / "events.jsonl"}
    mismatch = sorted(k for k in set(files) | set(actual) if files.get(k) != actual.get(k))
    changed = sorted(k for k in before if before[k] != after[k])
    summary = dict(start=start.isoformat(), end=end.isoformat(), seconds=round((end - start).total_seconds(), 2),
                   tests=result.testsRun, failures=[t.id() for t, _ in result.failures],
                   errors=[t.id() for t, _ in result.errors], skipped=[t.id() for t, _ in result.skipped],
                   cases=sorted({e["case"] for e in events}), requests=len(requests),
                   statuses=Counter(e["status"] for e in requests), roles=Counter(e["role"] for e in requests),
                   concurrent=[e for e in events if e.get("competing")], sourceSHA256=before,
                   changedDuringRun=changed, eventsSHA256=sha(path / "events.jsonl"),
                   files=Counter(Path(k).suffix for k in files), fileSHA256=files, evidenceMismatch=mismatch)
    with (path / "summary.json").open("x", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    print(f"{len(requests)} HTTP, {len(files)} files, {len(mismatch)} evidence discrepancies, "
          f"{len(changed)} source changes", flush=True)
    return int(not result.wasSuccessful() or bool(result.skipped or changed or mismatch))


if __name__ == "__main__":
    sys.exit(main())
