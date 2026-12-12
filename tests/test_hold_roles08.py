"""Keel Opportunities contractual Carry. Only isolated demo HTTP; no Office or mail."""
import base64
from collections import Counter
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler, HTTPRedirectHandler
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / ".qa" / "hold-roles08"
sys.path.insert(0, str(ROOT / "tests"))
import test_http

NAMES = {"admin": "管理05", "prepare": "经办01", "review": "复核02", "read": "只读04", "ir": "分发03"}
D, JAN, A, B, FEB = "2026-01-01", "2026-01-31", "2026-02-01", "2026-02-10", "2026-02-28"
HOLD, CARRY, CASH = "应付业绩报酬留存", "应付业绩报酬", "银行存款"
SH = timezone(timedelta(hours=8))


def by(rows, key="code"):
    return {r[key]: r for r in rows}


def fen(yuan):
    n = Decimal(str(yuan)) * 100
    if n != int(n):
        raise ValueError("sub-cent input")
    return int(n)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise AssertionError("Unexpected redirect from demo")


class HoldHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if QA.resolve() != QA:
            raise RuntimeError("Expected a local, unlinked QA directory")
        QA.mkdir(parents=True, exist_ok=True)
        cls.run_dir = Path(tempfile.mkdtemp(prefix="http-", dir=QA))
        print("Synthetic evidence:", cls.run_dir.relative_to(ROOT).as_posix(), flush=True)
        cls.trace = (cls.run_dir / "events.jsonl").open("x", encoding="utf-8")
        cls.addClassCleanup(cls.trace.close)
        # Use the existing HTTP protocol client, without system proxies or redirects.
        local = build_opener(ProxyHandler({}), NoRedirect())
        cls.enterClassContext(patch.object(test_http, "urlopen", local.open))

    def log(self, **fields):
        print(json.dumps(dict(case=self._testMethodName, **fields), ensure_ascii=False),
              file=self.trace, flush=True)

    def save(self, name, raw):
        with (self.folder / name).open("xb") as f:
            f.write(raw)
        self.log(file=name, bytes=len(raw), sha256=sha256(raw).hexdigest())

    def setUp(self):
        self.folder = self.run_dir / self._testMethodName
        self.folder.mkdir()
        temp = self.enterContext(tempfile.TemporaryDirectory(dir=self.folder, prefix="demo-"))
        proc = subprocess.Popen(
            [str(ROOT / "runtime/python.exe"), "-I", "-S", "-B", str(ROOT / "app/launch.py"),
             "--demo", "--headless", "--data", temp], cwd=ROOT, stdout=subprocess.PIPE,
            env=dict(os.environ, TEMP=temp, TMP=temp, TMPDIR=temp), encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

        def stop():
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=15)
            proc.stdout.close()

        self.addCleanup(stop)
        addr = urlsplit(proc.stdout.readline().strip())
        if not (addr.scheme == "http" and addr.hostname == "127.0.0.1" and addr.port and addr.fragment):
            self.fail("No loopback demo endpoint")
        self.clients, self.uid, self.n = {}, {}, 0
        self.acting = {r: r for r in NAMES}
        self.actions = {}
        for role, name in NAMES.items():
            client = test_http.Client(f"http://127.0.0.1:{addr.port}")
            try:
                info = client.post("training", user=name, password="", key=addr.fragment)
            except AssertionError:
                self.fail(f"Demo login failed for {role}")
            self.assertEqual((info["user"], info["admin"]), (name, role == "admin"))
            self.clients[role], self.uid[role] = client, info["id"]
            self.log(role=role, path="training", status=200)
        self.assertEqual(len(set(self.uid.values())), 5)
        self.f = ""
        self.f = by(self.api("admin", "state")["funds"], "name")["Keel Opportunities"]["id"]
        for role in ("prepare", "review", "read", "ir"):
            self.assertEqual(self.api(role, "state")["role"], role)
        s = self.ops(D)
        self.ids = {p["code"]: p["id"] for p in s["people"]}
        self.cobalt = by(s["projects"], "name")["Cobalt"]["id"]
        self.assertEqual({p["code"]: p["paid"] for p in by(s["pools"], "id")[self.cobalt]["people"]},
                         {"L1": 60_000_000, "L2": 30_000_000, "G": 10_000_000})
        self.assertEqual((s["distributions"], s["cash"]), ([], 250_000_000))

    def api(self, role, path, expected=200, /, **params):
        self.assertNotIn(path, ("outlook", "draft_check", "draft_decision"))
        if path == "convert":
            self.assertEqual(params.get("engine"), "local")
        if path == "artifact":
            self.assertIn(params["format"], ("pdf", "word", "workbook"))
        params.setdefault("fund", self.f)
        data = params.get("data", {})
        tag = dict(role=role, path=path)
        if self.acting[role] != role:
            tag["acting"] = self.acting[role]
        if params.get("id") in self.actions:
            tag.update(self.actions[params["id"]])
        if path == "duty_grant":
            tag.update(grant=params["role"], limit=params["limit"], scope=params["scope"])
        if data:
            tag.update(op=data["type"], number=data["number"], day=data["day"])
        for k in ("month", "language", "format", "asof"):
            if k in params:
                tag[k] = params[k]
        try:
            out = self.clients[role].post(path, expected, **params)
        except AssertionError as exc:
            detail = exc.args[0]
            status = detail[2] if isinstance(detail, tuple) else None
            message = detail[3] if status and status >= 400 else "unexpected response"
            self.log(**tag, status=status, expected=expected, error=message)
            self.fail(f"{tag} expected HTTP {expected}, got {status} {message}")
        if expected >= 400:
            self.assertTrue(out.get("error"), tag)
            tag["error"] = out["error"]
        elif path in ("switch_duty", "state") and "role" in out:
            self.acting[role] = tag["currentRole"] = out["role"]
        elif path == "op_submit":
            self.actions[out["id"]] = dict(op=data["type"], number=data["number"])
        elif path == "op_preview":
            tag.update({k: out[k] for k in ("amount", "carry", "carryHeld", "distributable",
                                            "charged", "code", "remaining", "carryPaid") if k in out})
            for key in ("carrySources", "refunds"):
                if key in out:
                    tag[key] = [(r["code"], r["amount"]) for r in out[key]]
        elif path == "post":
            tag["seq"] = out["seq"]
        self.log(**tag, status=expected)
        return out

    def ops(self, day=FEB, actor="review"):
        return self.api(actor, "ops", asof=day)

    def data(self, kind, day=D, **kw):
        self.n += 1
        return dict(type=kind, number=f"H{self.n:03}", day=day, ref="Keel synthetic", **kw)

    def submit(self, data, maker="prepare"):
        v = self.api(maker, "op_preview", data=data)
        item = self.api(maker, "op_submit", data=data, signature=v["signature"])
        self.assertEqual((item["status"], item["version"], item["creator"]), ("pending", 1, self.uid[maker]))
        self.assertEqual(item["payload"], v)
        return dict(v, id=item["id"])

    def review(self, v, actor="review", status=200, **params):
        out = self.api(actor, "op_review", status, id=v["id"], version=1, accept=True, **params)
        if status == 200:
            self.assertEqual((out["status"], out["version"], out["reviewer"]), ("approved", 2, self.uid[actor]))
        return out

    def post(self, v, actor="review", status=200, **params):
        return self.api(actor, "post", status, id=v["id"], version=2, **params)

    def event(self, kind, day=D, *, maker="prepare", **kw):
        v = self.submit(self.data(kind, day, **kw), maker)
        self.review(v)
        if v["lines"]:
            self.post(v)
        return v

    def terms(self, lp, gp="G"):
        return dict(project=self.cobalt, interest=self.ids[lp], gp=self.ids[gp], hurdle="0",
                    carry="10" if lp == "L1" else "15", catchup="0", dayCount="ACT365", interestMode="simple")

    def declare(self, second_gp="G"):
        self.versions = {}
        for lp, rate, date, gp in [("L1", "50", A, "G"), ("L2", "20", B, second_gp)]:
            v = self.event("deal_terms", **self.terms(lp, gp), holdPct=rate, releaseAfter=date)
            self.assertEqual((v["terms"]["holdPct"], v["terms"]["releaseAfter"]), (fen(rate), date))
            self.versions[lp] = v["id"]
        d = self.event("distribution", project=self.cobalt, amount="1500000")
        self.batch, self.number = d["id"], d["data"]["number"]
        self.assertEqual((d["carry"], d["carryHeld"], d["distributable"]), (5_250_000, 1_950_000, 148_050_000))
        rows = by(d["rows"])
        for lp, carry, held, due in [("L1", 3_000_000, 1_500_000, 87_000_000),
                                     ("L2", 2_250_000, 450_000, 42_750_000)]:
            r = rows[lp]
            self.assertEqual((r["carry"], r["heldFrom"], r["due"], r["terms"]),
                             (carry, held, due, self.versions[lp]))
        self.assertEqual(sum(r["due"] for r in d["rows"]), 150_000_000)
        return d

    def transfer(self, code, amount, **kw):
        return dict(distribution=self.batch, interest=self.ids[code], amount=amount, **kw)

    def duty(self, actor, limit="", role="review", scope="operations"):
        today = datetime.now(SH).date()
        task = self.api("admin", "duty_grant", uid=self.uid[actor], role=role, scope=scope, limit=limit,
                        start=today.isoformat(), end=(today + timedelta(days=1)).isoformat(), reason="Keel QA")
        ctx = self.api(actor, "switch_duty", id=task["id"])
        self.assertEqual((ctx["role"], ctx["scope"], ctx["limit"]), (role, scope, fen(limit) if limit else None))
        return task["id"]

    def check(self, day, left1, left2, payable, *, paid=0, refunded=0):
        """Independent single-GP expected balances in cents, after a declaration."""
        s = self.ops(day)
        nav = s["navBridge"]
        self.assertEqual((nav["payableDiff"], nav["diff"], nav["complete"]), ({}, 0, True))
        self.assertEqual((s["cash"], s["reserved"], s["available"], nav["gross"]),
                         (250_000_000-paid+refunded, 150_000_000-paid, 100_000_000+refunded, 140_000_000+refunded))
        held = left1 + left2
        b = by(s["distributions"], "id")[self.batch]
        r = by(b["rows"])
        gp = r["G"]
        self.assertEqual((s["retention"]["total"], b["heldBalance"], gp["retained"]), (held,) * 3)
        self.assertEqual((r["L1"]["sourceHeld"], r["L2"]["sourceHeld"]), (left1, left2))
        self.assertEqual((gp["due"], gp["payableNow"], gp["remaining"]), (20_250_000, payable, payable+held))
        carry_paid = max(paid-15_000_000, 0)
        self.assertEqual((gp["recoverable"], gp["carryRemaining"]), (carry_paid-refunded, 5_250_000-carry_paid))
        acc = by(nav["accounts"], "name")
        self.assertEqual((acc[HOLD]["balance"], acc[CARRY]["balance"]), (-held, held+carry_paid-5_250_000))
        self.assertEqual(sum(x["payableNow"] for x in r.values()) + held, s["reserved"])
        self.log(asof=day, held=[left1, left2], payable=payable, cash=s["cash"], reserved=s["reserved"],
                 carryPaid=carry_paid, refunded=refunded, gross=nav["gross"])
        return s

    def test_h01_roles_and_separation(self):
        self.declare()
        other = self.api("admin", "fund", fund="", name="Isolated unrelated fund")["id"]
        data = self.data("hold_release", A, **self.transfer("L1", "100"))
        sig = self.api("prepare", "op_preview", data=data)["signature"]
        for role in ("admin", "review", "read", "ir"):
            self.api(role, "op_preview", 403, data=data)
            self.api(role, "op_submit", 403, data=data, signature=sig)
        for role in ("prepare", "review", "read", "ir"):
            self.api(role, "ops", 403, fund=other, asof=A)
        self.api("prepare", "op_submit", 403, fund=other, data=data, signature=sig)
        for role in ("admin", "ir"):
            self.api(role, "ops", 403, asof=A)
        self.api("read", "op_report", 403, asof=A)
        self.api("read", "team_queue", 403)
        item = self.submit(data)
        for role in ("admin", "prepare", "read", "ir"):
            self.review(item, role, 403)
        self.assertNotIn(item["id"], by(self.ops(A, "read")["records"], "id"))
        self.duty("prepare", "100")
        self.review(item, "prepare", 403)
        self.review(item)
        self.check(A, 1_500_000, 450_000, 18_300_000)
        for role in ("admin", "prepare", "read", "ir"):
            self.post(item, role, 403)
        self.post(item)
        self.check(A, 1_490_000, 450_000, 18_310_000)
        self.api("prepare", "switch_duty", id="")
        self.event("payout", A, **self.transfer("G", "1", bank="CASE-READ-001"))
        view = self.ops(A, "read")
        self.assertIn(item["id"], by(view["records"], "id"))
        self.assertEqual(view["retention"]["total"], 1_940_000)
        for x in view["records"]:
            self.assertNotIn("data", x["payload"])
            self.assertNotIn("bank", x["payload"])
        self.assertNotIn("CASE-READ-001", json.dumps(view))
        self.duty("read", scope="ledger")
        limited = self.ops(A, "read")
        self.assertNotIn("retention", limited)
        self.assertEqual(limited["distributions"], [])

    def task(self, item):
        return by(self.api("review", "team_queue")["rows"], "key")["action/" + item["id"]]

    def test_h02_threshold_limits_and_revocation(self):
        self.declare()
        self.api("prepare", "team_limit", 403, threshold="4500", reason="QA")
        policy = self.api("admin", "team_limit", threshold="4500", reason="Keel QA")
        self.assertEqual(policy["threshold"], 450_000)
        low = self.duty("read", "4499.99")
        below = self.submit(self.data("hold_release", A, **self.transfer("L1", "4499.99")))
        self.assertFalse(self.task(below)["required"])
        self.review(below, "read", asDuty=low)
        self.post(below, "read", asDuty=low)
        v = self.submit(self.data("hold_release", B, **self.transfer("L2", "4500")))
        q = self.task(v)
        self.assertEqual((q["amount"], q["scope"], q["required"], q["endorsedBy"]),
                         (450_000, "operations", True, ""))
        self.review(v, "review", 409)  # first review missing
        stamp = dict(key=q["key"], stamp=q["stamp"])
        self.api("prepare", "team_assign", 403, uid=self.uid["read"], reason="QA", **stamp)
        self.api("read", "team_endorse", 403, **stamp)
        self.review(v, "read", 403)
        self.duty("prepare", "4500")
        self.api("prepare", "team_endorse", 403, **stamp)
        self.api("prepare", "switch_duty", id="")
        high = self.duty("read", "4500")
        self.api("read", "team_endorse", 409, asDuty=low, **stamp)
        first = self.api("read", "team_endorse", asDuty=high, **stamp)
        self.assertEqual(first["endorsedBy"], self.uid["read"])
        self.api("review", "team_endorse", 409, **stamp)
        self.review(v, "read", 403)  # same reviewer cannot countersign
        self.api("admin", "duty_revoke", id=high, reason="QA revoke")
        self.api("read", "team_queue", 403, asDuty=high)
        self.assertEqual(self.api("read", "state")["role"], "read")
        self.assertEqual(self.task(v)["endorsedBy"], "")
        self.review(v, "review", 409)
        q = self.task(v)
        self.api("review", "team_endorse", key=q["key"], stamp=q["stamp"])
        self.review(v, "review", 403)
        self.api("read", "switch_duty", id=low)
        self.review(v, "read", 403)
        exact = self.duty("ir", "4500")
        self.review(v, "ir", asDuty=exact)
        self.post(v, "read", 403)
        self.check(B, 1_050_001, 450_000, 18_749_999)
        self.post(v, "ir", asDuty=exact)
        self.check(B, 1_050_001, 0, 19_199_999)
        self.assertNotIn(q["key"], by(self.api("review", "team_queue")["rows"], "key"))

    def release(self, lp, day, amount, remaining, *, maker="prepare", gp="G"):
        before = self.ops(day)
        v = self.event("hold_release", day, maker=maker, **self.transfer(lp, amount))
        self.assertEqual((v["charged"], v["beneficiary"], v["code"], v["remaining"], v["terms"],
                          v["releaseAfter"], v["project"], v["amount"]),
                         (lp, self.ids[gp], gp, remaining, self.versions[lp], A if lp == "L1" else B,
                          self.cobalt, fen(amount)))
        self.assertEqual([(r["account"], r["dr_cr"], r["amount_cents"]) for r in v["lines"]],
                         [(HOLD, "D", fen(amount)), (CARRY, "C", fen(amount))])
        after = self.ops(day)
        for k in ("cash", "reserved", "available"):
            self.assertEqual(after[k], before[k], k)
        for k in ("gross", "net", "bookNet", "liabilities"):
            self.assertEqual(after["navBridge"][k], before["navBridge"][k], k)
        self.assertFalse(after["navBridge"]["payableDiff"])
        return v

    def reject(self, status, kind, day, code, amount, **kwargs):
        data = self.data(kind, day, **self.transfer(code, amount, **kwargs))
        return self.api("prepare", "op_preview", status, data=data)["error"]

    def test_h03_distinct_dates_and_preparers(self):
        self.declare()
        for day, flags in [(JAN, (False, False)), (A, (True, False)), (B, (True, True))]:
            s = self.check(day, 1_500_000, 450_000, 18_300_000)
            rows = by(s["retention"]["rows"], "lp")
            self.assertEqual(tuple(rows[lp]["ready"] for lp in ("L1", "L2")), flags)
        self.reject(409, "hold_release", JAN, "L1", "1")
        self.reject(409, "hold_release", "2026-02-09", "L2", "1")
        self.release("L1", A, "6000", 900_000)
        self.check(A, 900_000, 450_000, 18_900_000)
        self.duty("read", role="prepare")
        self.release("L1", "2026-02-02", "9000", 0, maker="read")
        self.check("2026-02-02", 0, 450_000, 19_800_000)
        self.reject(409, "hold_release", B, "L1", "0.01")
        self.release("L2", B, "1500", 300_000, maker="read")
        self.release("L2", B, "3000", 0)
        self.api("read", "switch_duty", id="")
        final = self.check(FEB, 0, 0, 20_250_000)
        self.assertFalse(any(r["ready"] for r in final["retention"]["rows"]))
        self.check(JAN, 1_500_000, 450_000, 18_300_000)
        self.check(A, 900_000, 450_000, 18_900_000)
        ledger = self.api("review", "ledger", month="2026-02")
        self.assertEqual((ledger["debit"], ledger["credit"]), (1_950_000, 1_950_000))
        self.assertEqual([x["maker"] for x in ledger["entries"]], ["经办01", "只读04", "只读04", "经办01"])
        for x in ledger["entries"]:
            self.assertEqual((x["reviewer"], x["operator"]), ("复核02", "复核02"))
            self.assertEqual({l["account"] for l in x["lines"]}, {HOLD, CARRY})

    def settle(self, kind, day, amount, bank, pieces, gp="G"):
        v = self.event(kind, day, **self.transfer(gp, amount, bank=bank))
        payout = kind == "payout"
        key = "carrySources" if payout else "refunds"
        self.assertCountEqual([(x["interest"], x["code"], x["amount"]) for x in v.get(key, [])],
                              [(self.ids[lp], lp, fen(n)) for lp, n in pieces.items()])
        total = sum(fen(n) for n in pieces.values())
        if payout:
            self.assertEqual(v["carryPaid"], total)
        else:
            self.assertEqual(total, fen(amount))
            self.assertEqual(v["project"], self.cobalt)
        self.assertEqual([(r["dr_cr"], r["amount_cents"]) for r in v["lines"] if r["account"] == CASH],
                         [("C" if payout else "D", fen(amount))])
        return v

    def test_h04_paid_sources_and_refund_pool(self):
        self.declare()
        self.reject(422, "payout", D, "G", "183000.01", bank="P0")
        self.settle("payout", D, "150000", "P1", {})
        self.reject(422, "clawback", D, "G", "0.01", bank="R0")
        self.settle("payout", D, "11000", "P2", {"L1": 5000, "L2": 6000})
        self.check(D, 1_500_000, 450_000, 2_200_000, paid=16_100_000)
        self.settle("payout", D, "22000", "P3", {"L1": 10000, "L2": 12000})
        self.check(D, 1_500_000, 450_000, 0, paid=18_300_000)
        self.reject(422, "payout", D, "G", "0.01", bank="P4")
        self.release("L1", A, "15000", 0)
        self.reject(422, "clawback", A, "G", "33000.01", bank="R1")
        self.reject(422, "clawback", A, "L1", "0.01", bank="R2")
        self.settle("clawback", A, "11000", "R3", {"L1": 5000, "L2": 6000})
        self.check(A, 0, 450_000, 1_500_000, paid=18_300_000, refunded=1_100_000)
        self.settle("clawback", A, "22000", "R4", {"L1": 10000, "L2": 12000})
        self.reject(422, "clawback", A, "G", "0.01", bank="R5")
        self.check(A, 0, 450_000, 1_500_000, paid=18_300_000, refunded=3_300_000)
        self.settle("payout", A, "15000", "P5", {"L1": 15000})
        self.release("L2", B, "4500", 0)
        self.settle("payout", B, "4500", "P6", {"L2": 4500})
        self.settle("clawback", B, "19500", "R6", {"L1": 15000, "L2": 4500})
        self.reject(422, "clawback", B, "G", "0.01", bank="R7")
        s = self.check(B, 0, 0, 0, paid=20_250_000, refunded=5_250_000)
        batch = by(s["distributions"], "id")[self.batch]
        pool = by(s["pools"], "id")["@refund"]
        self.assertEqual(pool["gross"], 5_250_000)
        for lp, n in (("L1", 3_000_000), ("L2", 2_250_000)):
            row = by(batch["rows"])[lp]
            self.assertEqual((row["fundedCarry"], row["refundPaid"], by(pool["people"])[lp]["paid"]), (n,) * 3)
        self.assertEqual(by(s["people"])["G"]["carryPaid"], 0)
        refund = self.event("distribution", B, project="@refund", amount="52500")
        self.assertEqual({r["code"]: r["due"] for r in refund["rows"]}, {"L1": 3_000_000, "L2": 2_250_000})
        self.assertEqual((refund["carry"], refund.get("carryHeld", 0)), (0, 0))
        self.assertEqual(by(self.ops(B)["pools"], "id")["@refund"]["gross"], 0)

    def test_h02_limits_on_distribution_payout_and_recovery(self):
        for lp, rate, dt in (("L1", "50", A), ("L2", "20", B)):
            self.event("deal_terms", **self.terms(lp), holdPct=rate, releaseAfter=dt)
        self.api("admin", "team_limit", threshold="33000", reason="Keel QA")

        def controlled(data):
            item = self.submit(data)
            q = self.task(item)
            amount = fen(data["amount"])
            self.assertEqual((q["amount"], q["required"]), (amount, True))
            self.duty("read", str(Decimal(amount-1)/100))
            stamp = dict(key=q["key"], stamp=q["stamp"])
            self.review(item, "review", 409)
            self.api("read", "team_endorse", 403, **stamp)
            self.api("review", "team_endorse", **stamp)
            self.review(item, "read", 403)
            self.duty("ir", data["amount"])
            self.review(item, "ir")
            self.post(item, "read", 403)
            self.post(item, "ir")
            self.log(limitChecked=data["type"], exposure=amount, rejectedLimit=amount-1)
            return item

        self.batch = controlled(self.data("distribution", project=self.cobalt, amount="1500000"))["id"]
        self.check(D, 1_500_000, 450_000, 18_300_000)
        controlled(self.data("payout", D, **self.transfer("G", "183000", bank="LIMIT-P")))
        self.check(D, 1_500_000, 450_000, 0, paid=18_300_000)
        controlled(self.data("clawback", D, **self.transfer("G", "33000", bank="LIMIT-C")))
        self.check(D, 1_500_000, 450_000, 0, paid=18_300_000, refunded=3_300_000)

    def test_h04_changed_sources_invalidate_approval(self):
        self.declare()
        self.settle("payout", D, "150000", "OWN", {})
        # Same payment, but releasing L1 changes funding weights from 15:18 to 30:18.
        data = self.data("payout", A, **self.transfer("G", "8800", bank="CHANGED-P"))
        payment = self.submit(data)
        self.assertEqual({x["code"]: x["amount"] for x in payment["carrySources"]},
                         {"L1": 400_000, "L2": 480_000})
        self.review(payment)
        self.release("L1", A, "15000", 0)
        self.post(payment, "review", 409)
        self.check(A, 0, 450_000, 4_800_000, paid=15_000_000)
        self.api("review", "op_return", id=payment["id"], version=2, note="Recompute funded shares")
        self.settle("payout", A, "8800", "CHANGED-P", {"L1": 5500, "L2": 3300})
        # The second payout follows a different ratio after the L2 release.
        claw = self.submit(self.data("clawback", B, **self.transfer("G", "4200", bank="CHANGED-R")))
        self.assertEqual({x["code"]: x["amount"] for x in claw["refunds"]}, {"L1": 262_500, "L2": 157_500})
        self.review(claw)
        self.release("L2", B, "4500", 0)
        self.settle("payout", B, "43700", "REST", {"L1": 24500, "L2": 19200})
        self.post(claw, "review", 409)
        self.api("review", "op_return", id=claw["id"], version=2, note="Recompute refunds")
        self.settle("clawback", B, "4200", "CHANGED-R", {"L1": 2400, "L2": 1800})
        self.check(B, 0, 0, 0, paid=20_250_000, refunded=420_000)
        self.assertEqual(self.api("review", "ledger", month="2026-02")["blocked"], [])

    def test_h05_invalid_terms_and_settlements(self):
        for bad in (dict(holdPct="1"), dict(releaseAfter=A), dict(holdPct="0", releaseAfter=A),
                    dict(holdPct="100.01", releaseAfter=A), dict(holdPct="-1", releaseAfter=A),
                    dict(holdPct="0.001", releaseAfter=A), dict(holdPct="20", releaseAfter="2025-12-31"),
                    dict(holdPct="20", releaseAfter="2026-02-29"), dict(holdPct="20", releaseAfter="2100-01-01")):
            with self.subTest(bad=bad):
                data = self.data("deal_terms", **self.terms("L1"), **bad)
                self.api("prepare", "op_preview", 422, data=data)
        self.declare()
        ledger = self.api("review", "ledger", month="2026-02")
        self.api("prepare", "op_preview", 409, data=self.data("deal_terms", B, **self.terms("L1"),
                                                              holdPct="10", releaseAfter=B))
        self.api("prepare", "manual", 409, number="MAN-HOLD", memo="QA", day=A,
                 lines=[dict(side="D", account=HOLD, amount="1"), dict(side="C", account=CASH, amount="1")])
        for amount in ("0", "-1", "1.001", "1e4", ""):
            self.reject(422, "hold_release", A, "L1", amount)
        self.reject(409, "hold_release", B, "G", "1")
        self.reject(409, "hold_release", B, "L2", "4500.01")
        self.reject(409, "hold_release", A, "L1", "1", bank="NOT-CASH")
        self.api("prepare", "op_preview", 404, data=self.data("hold_release", A, distribution=self.cobalt,
                                                              interest=self.ids["L1"], amount="1"))
        self.api("prepare", "op_preview", 409, data=self.data("hold_release", A, distribution=self.batch,
                                                              interest="unknown", amount="1"))
        self.reject(422, "payout", A, "G", "1")
        self.reject(422, "clawback", A, "G", "1")
        self.check(B, 1_500_000, 450_000, 18_300_000)
        self.assertEqual(self.api("review", "ledger", month="2026-02"), ledger)
        self.event("freeze", A, interest=self.ids["G"])
        self.reject(409, "hold_release", A, "L1", "1")
        self.reject(422, "payout", A, "G", "1", bank="FROZEN")

    def test_h05_replay_stale_and_out_of_order(self):
        self.declare()
        old = self.data("hold_release", B, **self.transfer("L1", "1"))
        sig = self.api("prepare", "op_preview", data=old)["signature"]
        pending = self.submit(self.data("hold_release", B, **self.transfer("L1", "2")))
        approved = self.submit(self.data("hold_release", B, **self.transfer("L1", "3")))
        self.review(approved)
        v = self.submit(self.data("hold_release", B, **self.transfer("L1", "6000")))
        self.api("prepare", "op_submit", 409, data=v["data"], signature=v["signature"])
        self.review(v)
        self.review(v, "review", 409)
        self.post(v)
        self.post(v, "review", 409)
        self.api("prepare", "op_submit", 409, data=old, signature=sig)
        self.review(pending, "review", 409)
        self.post(approved, "review", 409)
        self.reject(409, "hold_release", A, "L1", "1")
        self.reject(409, "payout", A, "L2", "1", bank="EARLY")
        self.check(B, 900_000, 450_000, 18_900_000)
        self.settle("payout", B, "183000", "BANK-X", {"L1": 17769.23, "L2": 15230.77})
        self.reject(409, "payout", B, "G", "1", bank="bank-x")
        self.reject(409, "clawback", B, "G", "1", bank="BANK-X")
        self.reject(409, "clawback", A, "G", "1", bank="BANK-Y")
        self.check(B, 900_000, 450_000, 600_000, paid=18_300_000)
        ledger = self.api("review", "ledger", month="2026-02")
        self.assertEqual(len(ledger["entries"]), 2)
        self.assertEqual(ledger["entries"][0]["item"], v["id"])
        self.assertCountEqual(ledger["blocked"], [x["data"]["number"] for x in (pending, approved)])

    def test_h05_competing_posts(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        self.declare()
        self.duty("read", "15000")
        # Each was individually within the L1 balance when reviewed. Together they exceed it by a cent.
        items = [self.submit(self.data("hold_release", A, **self.transfer("L1", n)))
                 for n in ("7500", "7500.01")]
        for v in items:
            self.review(v)
        start = Barrier(2)

        def attempt(role, item):
            start.wait(timeout=10)
            try:
                self.clients[role].post("post", fund=self.f, id=item["id"], version=2)
            except AssertionError as exc:
                if exc.args[0][:3] != ("post", 200, 409):
                    raise
                return 409
            return 200

        roles = ("review", "read")
        with ThreadPoolExecutor(max_workers=2) as pool:
            status = list(pool.map(attempt, roles, items))
        self.assertCountEqual(status, [200, 409])
        for role, v, code in zip(roles, items, status):
            self.log(role=role, path="post", number=v["data"]["number"], status=code, competing=True)
        winner = items[status.index(200)]
        self.check(A, 1_500_000-winner["amount"], 450_000, 18_300_000+winner["amount"])
        gl = self.api("review", "ledger", month="2026-02")
        self.assertEqual([r["item"] for r in gl["entries"]], [winner["id"]])

    def test_h06_two_gps_no_cross_use(self):
        second = self.api("prepare", "interest", name="Keel Co-GP", code="G2", kind="GP",
                          commit="1", effective=D, rate="0", clause="Keel synthetic GP")
        self.api("review", "decision", id=second["id"], version=1, accept=True)
        self.ids["G2"] = second["id"]
        self.event("kyc", interest=second["id"], category="entity", owners="QA", identity="Synthetic",
                   signer="QA", suitability="Checked", screening="Cleared", clearance="passed",
                   signed=D, expires="2029-12-31")
        self.declare("G2")

        def check_gps(day, expected):
            s = self.ops(day)
            self.assertFalse(s["navBridge"]["payableDiff"])
            rows = by(by(s["distributions"], "id")[self.batch]["rows"])
            self.assertEqual([(rows[g]["retained"], rows[g]["payableNow"], rows[g]["recoverable"])
                              for g in ("G", "G2")], expected)
            self.assertEqual({r["lp"]: r["gp"] for r in s["retention"]["rows"]}, {"L1": "G", "L2": "G2"})
            self.log(asof=day, gpBalances=expected)

        check_gps(D, [(1_500_000, 16_500_000, 0), (450_000, 1_800_000, 0)])
        self.reject(422, "payout", D, "G2", "18000.01", bank="GP-2")
        self.settle("payout", D, "18000", "GP-2", {"L2": 18000}, gp="G2")
        self.release("L1", A, "15000", 0)
        self.reject(422, "payout", A, "G2", "0.01", bank="OTHER-GP")
        self.reject(422, "clawback", A, "G", "0.01", bank="OTHER-LP")
        self.settle("payout", A, "180000", "GP-1", {"L1": 30000})
        self.release("L2", B, "4500", 0, gp="G2")
        check_gps(B, [(0, 0, 3_000_000), (0, 450_000, 1_800_000)])
        self.settle("payout", B, "4500", "GP-3", {"L2": 4500}, gp="G2")
        self.settle("clawback", B, "22500", "GP-R2", {"L2": 22500}, gp="G2")
        self.reject(422, "clawback", B, "G2", "0.01", bank="GP-R3")
        check_gps(B, [(0, 0, 3_000_000), (0, 0, 0)])
        self.settle("clawback", B, "30000", "GP-R1", {"L1": 30000})
        check_gps(B, [(0, 0, 0), (0, 0, 0)])

    def test_h06_no_retention(self):
        v = self.event("distribution", project=self.cobalt, amount="1500000")
        self.batch = v["id"]
        self.assertNotIn("carryHeld", v)
        s = self.ops(D)
        self.assertNotIn("retention", s)
        self.assertNotIn(HOLD, by(s["navBridge"]["accounts"], "name"))
        self.reject(409, "hold_release", A, "L1", "0.01")
        self.assertEqual(self.event("payout", **self.transfer("G", "202500", bank="ALL"))["carryPaid"], 5_250_000)

    def test_h06_fund_default_and_project_override(self):
        for lp in ("L1", "L2"):
            self.event("terms", interest=self.ids[lp], gp=self.ids["G"], hurdle="0", carry="10",
                       catchup="0", holdPct="100", releaseAfter=A)
        # L2 already has a project-specific 15% contract without a holdback.
        d = self.event("distribution", project=self.cobalt, amount="1500000")
        self.batch = d["id"]
        self.assertEqual((d["carryHeld"], d["carry"]), (3_000_000, 5_250_000))
        self.assertEqual([r["lp"] for r in self.ops(A)["retention"]["rows"]], ["L1"])
        self.reject(409, "hold_release", A, "L2", "1")
        self.settle("payout", D, "172500", "DEFAULT", {"L2": 22500})
        self.settle("clawback", D, "22500", "DEFAULT-R", {"L2": 22500})
        self.assertEqual(self.ops(A)["retention"]["total"], 3_000_000)

    def test_h06_rounding_and_batch_isolation(self):
        self.event("deal_terms", **self.terms("L1"), holdPct="50", releaseAfter=A)
        # L1 earns 1 cent in each batch. Cumulative 50% rounds to 1, 1, 2 cents.
        items = [self.event("distribution", project=self.cobalt, amount=n) for n in ("1000000.17", "0.17", "0.17")]
        self.assertEqual([by(v["rows"])["L1"]["carry"] for v in items], [1, 1, 1])
        self.assertEqual([v.get("carryHeld", 0) for v in items], [1, 0, 1])
        self.assertEqual(self.ops(D)["retention"]["total"], 2)
        self.batch = items[1]["id"]
        self.reject(409, "hold_release", A, "L1", "0.01")
        self.batch = items[2]["id"]
        self.reject(409, "hold_release", A, "L1", "0.02")
        self.event("hold_release", A, **self.transfer("L1", "0.01"))
        self.reject(409, "hold_release", A, "L1", "0.01")
        detail = self.ops(A)["retention"]
        self.assertEqual({r["number"]: r["outstanding"] for r in detail["rows"]},
                         {items[0]["data"]["number"]: 1, items[2]["data"]["number"]: 0})
        self.assertEqual(detail["total"], 1)

    @staticmethod
    def sheet_values(raw):
        with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
            ws = wb["AFS_Output"]
            rows = list(ws.iter_rows(min_row=6, max_col=4, values_only=True))
            fields = {r[0]: r[3] for r in rows}
            if len(fields) != len(rows):
                raise AssertionError("Repeated AFS field ID")
            return fields

    @staticmethod
    def upload(raw, **changes):
        with closing(load_workbook(BytesIO(raw))) as wb:
            ws = wb["AFS_Output"]
            cells = {r[0].value: r[3] for r in ws.iter_rows(min_row=6)}
            for key, value in dict(EMAIL="keel@example.invalid", **changes).items():
                cells[key].value = value
            buffer = BytesIO()
            wb.save(buffer)
        return base64.b64encode(buffer.getvalue()).decode("ascii")

    @staticmethod
    def english_template(raw):
        """An uploaded English fixture derived in memory from the downloaded Chinese DOCX."""
        labels = {
            "收益分配通知 · 核对稿": "Distribution notice", "致 {{NAME}}": "To {{NAME}}",
            "{{INTRO}}": "Approved allocation. Payment is subject to bank confirmation.",
            "分配项目": "Item", "金额（人民币元）": "Amount (CNY)", "毛权益": "Gross allocation",
            "其中返还本金": "Capital returned", "其中优先回报": "Preferred return",
            "扣除业绩报酬": "Carry charged", "转入业绩报酬": "Carry received",
            "获配总额": "Entitlement", "其中合同留存": "Holdback", "决议日可付净额": "Available at declaration",
            "分配决议日": "Declaration date", "投资关系": "Interest", "批次版本": "Revision",
            "留存部分达到合同约定日期后，须另行申请并经复核方可解付。可付金额不代表已付款，实际收付以银行回单为准。":
                "A separate review is required for release after maturity.",
            "内部核对稿": "For review", "不作为付款指令": "No payment instruction",
        }
        out = BytesIO()
        with ZipFile(BytesIO(raw)) as src, ZipFile(out, "w") as dst:
            for member in src.infolist():
                part = src.read(member)
                if member.filename.startswith(("word/document.", "word/footer")):
                    for cn, en in labels.items():
                        part = part.replace(cn.encode(), en.encode())
                dst.writestr(member, part)
        return out.getvalue()

    def test_h07_validate_sources_and_reject_edits(self):
        self.declare()
        doc = dict(interest=self.ids["G"], capital=self.batch)
        for actor in ("admin", "review", "read", "ir"):
            self.api(actor, "sheet", 403, **doc)
            self.api(actor, "assemble", 403, **doc)
        raw = self.api("prepare", "sheet", **doc)
        fields = self.sheet_values(raw)
        self.assertEqual([fields[k] for k in ("CODE", "NAME", "NUMBER", "DUE", "GROSS", "CARRY_IN",
                                               "ENTITLEMENT", "CARRY_HELD", "TOTAL")],
                         ["G", "Keel GP", self.number, D, 150000, 52500, 202500, 19500, 183000])
        self.save("source-G.xlsx", raw)
        for lp, due in (("L1", 870000), ("L2", 427500)):
            other = dict(doc, interest=self.ids[lp])
            sheet = self.api("prepare", "sheet", **other)
            detail = self.sheet_values(sheet)
            self.assertEqual((detail["CODE"], detail["TOTAL"]), (lp, due))
            self.assertFalse({"CARRY_HELD", "ENTITLEMENT"}.intersection(detail))
            self.api("prepare", "assemble", 422, excel=self.upload(sheet), **doc)
            self.save(f"source-{lp}.xlsx", sheet)
        for key, bad in [("TOTAL", 202500), ("CARRY_HELD", 19499.99), ("ENTITLEMENT", 202500.01),
                         ("CARRY_IN", 33000)]:
            err = self.api("prepare", "assemble", 422, excel=self.upload(raw, **{key: bad}), **doc)
            self.assertIn(key, err["error"])
        legacy = self.api("prepare", "template", **other)
        err = self.api("prepare", "assemble", 422, excel=self.upload(raw),
                       template=base64.b64encode(legacy).decode(), **doc)
        for key in ("CARRY_HELD", "ENTITLEMENT"):
            self.assertIn(key, err["error"])
        self.assertEqual(self.api("review", "state")["packets"], [])
        self.release("L1", A, "15000", 0)
        self.settle("payout", A, "198000", "PAY-HIST", {"L1": 30000, "L2": 18000})
        self.assertEqual(self.sheet_values(self.api("prepare", "sheet", **doc)), fields)

    def notice(self, lang):
        import pymupdf

        self.declare()
        doc = dict(interest=self.ids["G"], capital=self.batch)
        names = (["转入业绩报酬", "获配总额", "其中合同留存", "决议日可付净额"] if lang == "zh" else
                 ["Carry received", "Entitlement", "Holdback", "Available at declaration"])
        tags = ["CARRY_IN", "ENTITLEMENT", "CARRY_HELD", "TOTAL"]
        amounts = ["52,500.00", "202,500.00", "19,500.00", "183,000.00"]
        raw = self.api("prepare", "sheet", **doc)
        template = self.api("prepare", "template", **doc)
        fields = self.sheet_values(raw)
        self.assertEqual([fields[k] for k in tags], [52500, 202500, 19500, 183000])
        params = dict(doc, excel=self.upload(raw))
        if lang == "en":
            template = self.english_template(template)
            params["template"] = base64.b64encode(template).decode()
        self.save(f"template-{lang}.docx", template)
        params["body"] = "\n".join(label + " {{" + key + "}}" for label, key in zip(names, tags))
        v = self.api("prepare", "assemble", **params)
        self.assertEqual((v["status"], v["rev"]), ("prepared", 1))
        self.api("prepare", "assemble", 409, **params)
        packet = dict(id=v["id"])
        for actor in ("read", "ir"):
            self.assertEqual(self.api(actor, "state")["packets"], [])
            self.api(actor, "artifact", 403, format="pdf", **packet)
        stored = self.api("review", "artifact", format="workbook", **packet)
        self.assertEqual(stored, base64.b64decode(params["excel"]))
        reviewed = self.sheet_values(stored)
        self.assertEqual([reviewed[k] for k in tags], [52500, 202500, 19500, 183000])
        self.save(f"review-{lang}.xlsx", stored)
        word = self.api("review", "artifact", format="word", **packet)
        self.save(f"notice-{lang}.docx", word)
        with ZipFile(BytesIO(word)) as z:
            tree = ET.fromstring(z.read("word/document.xml"))
            table = [["".join(x.text or "" for x in c.findall(".//{*}t")) for c in row.findall("{*}tc")]
                     for row in tree.findall(".//{*}tr")]
        self.assertEqual(table[-4:], [list(pair) for pair in zip(names, amounts)])
        pending = self.api("prepare", "convert", engine="local", **packet)
        self.assertEqual(pending["status"], "pending")
        self.api("ir", "artifact", 403, format="pdf", **packet)
        self.assertEqual(self.api("ir", "state")["packets"], [])
        pdf = self.api("review", "artifact", format="pdf", **packet)
        self.assertEqual(sha256(pdf).hexdigest(), pending["hash"])
        with pymupdf.open(stream=pdf, filetype="pdf") as pages:
            text = "".join("".join(page.get_text() for page in pages).split())
        for label, amount in zip(names, amounts):
            self.assertIn("".join(label.split()) + amount, text)
        for field in ("KeelGP", "KeelOpportunities", D, self.number):
            self.assertIn(field, text)
        self.assertNotIn("{{", text)
        decision = dict(packet, hash=pending["hash"], accept=True)
        for actor in ("admin", "prepare", "ir", "read"):
            self.api(actor, "sign", 403, **decision)
        self.api("review", "sign", 409, **dict(decision, hash="0"*64))
        self.assertEqual(self.api("review", "sign", **decision)["status"], "approved")
        self.api("review", "sign", 409, **decision)
        for fmt in ("word", "workbook"):
            self.api("ir", "artifact", 403, format=fmt, **packet)
        self.api("read", "artifact", 403, format="pdf", **packet)
        delivered = self.api("ir", "artifact", format="pdf", **packet)
        self.assertEqual(sha256(delivered).hexdigest(), pending["hash"])
        self.save(f"approved-{lang}.pdf", delivered)
        visible = self.api("ir", "state")["packets"]
        self.assertEqual([r["id"] for r in visible], [v["id"]])
        meta = visible[0]["meta"]
        self.assertEqual([meta["values"][k] for k in tags], amounts)
        self.assertEqual(meta["body"], "\n".join(label+" "+amount for label, amount in zip(names, amounts)))
        self.assertEqual(meta["renderer"], "local")
        self.log(language=lang, notice=dict(zip(tags, amounts)), approvedHash=pending["hash"])

    def test_h07_builtin_chinese_notice(self):
        self.notice("zh")

    def test_h07_uploaded_english_notice(self):
        self.notice("en")

    def check_xlsx(self, raw, lang, february, *, signature=None, approved=False):
        # The export keeps a stable tenth column in periods without a redirection.
        # January is the original declaration. February releases 6,000 and 1,500.
        rel1, rel2 = (6000, 1500) if february else (0, 0)
        outstanding = 19500 - rel1 - rel2
        with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as wb:
            self.assertIn("Carry retention", wb.sheetnames)
            header, *rows = wb["Carry retention"].values
            self.assertEqual(header, (
                ("批次", "决议日", "LP", "GP", "原留存", "累计解付", "未解付", "最早解付", "项目", "转付 LP")
                if lang == "zh" else
                ("Batch", "Declared", "LP", "GP", "Retained", "Released", "Outstanding", "Earliest release", "Project", "To LP")))
            self.assertCountEqual(rows, [
                (self.number, D, "L1", "G", 15000, rel1, 15000-rel1, A, "Cobalt", 0),
                (self.number, D, "L2", "G", 4500, rel2, 4500-rel2, B, "Cobalt", 0)])
            self.assertEqual(sum(row[6] for row in rows), outstanding)
            if signature is None:
                waterfall = list(wb["Waterfall"].values)
                gp = next(row for row in waterfall[1:] if row[2] == "G")
                self.assertEqual((gp[11], gp[12], gp[13], gp[14]), (52500, 202500, 202500, 52500))
            else:
                summary = dict(wb["Summary"].values)
                self.assertEqual(summary["取数指纹" if lang == "zh" else "Snapshot SHA-256"], signature)
                self.assertIn("APPROVED" if approved else "DRAFT", summary["版本" if lang == "zh" else "Version"])
                balances = dict(wb["Balance sheet"].values)
                self.assertEqual(balances["2088  " + HOLD], -outstanding)
                self.assertEqual([n for k, n in balances.items() if k.endswith("  " + CARRY)], [outstanding-52500])
                journal = [(r[1], r[5], r[6]) for r in wb["Journal"].values if r[4] == HOLD]
                self.assertCountEqual(journal, [(A, 6000, 0), (B, 1500, 0)] if february else [(D, 0, 19500)])
        self.log(language=lang, xlsxHeld=19500, released=[rel1, rel2], outstanding=outstanding,
                 report="operations" if signature is None else "approved" if approved else "draft")

    def test_h08_bilingual_drafts_and_history(self):
        self.declare()
        jan = self.api("review", "financials", month="2026-01")
        old = self.api("review", "financials", month="2026-02")
        self.release("L1", A, "6000", 900_000)
        self.release("L2", B, "1500", 300_000)
        self.api("review", "financial_preview", 409, month="2026-02", signature=old["signature"], format="xlsx")
        self.assertEqual(self.api("review", "financials", month="2026-01")["signature"], jan["signature"])
        for actor in ("admin", "ir"):
            self.api(actor, "financials", 403, month="2026-02")
        self.api("read", "financial_preview", 403, month="2026-01", signature=jan["signature"], format="xlsx")
        for cutoff in (JAN, FEB):
            feb = cutoff == FEB
            month = cutoff[:7]
            ops = self.ops(cutoff, "read")
            self.assertEqual(ops["retention"]["total"], 1_200_000 if feb else 1_950_000)
            data = self.api("review", "op_report", asof=cutoff)
            self.save(f"operations-{month}.xlsx", data)
            self.check_xlsx(data, "en", feb)
            for lang in ("zh", "en"):
                with self.subTest(month=month, language=lang):
                    params = dict(month=month, language=lang)
                    s = self.api("read", "financials", **params)
                    self.assertEqual(s["retention"], ops["retention"])
                    self.assertFalse(s["balance"]["payableDiff"])
                    self.assertEqual((s["cash"]["closing"], s["cash"]["diff"]), (250_000_000, 0))
                    if feb:
                        self.assertEqual(s["cash"]["details"], [])
                    xlsx = self.api("prepare", "financial_preview", signature=s["signature"], format="xlsx", **params)
                    self.save(f"draft-{month}-{lang}.xlsx", xlsx)
                    self.check_xlsx(xlsx, lang, feb, signature=s["signature"])

    def test_h08_locked_period_and_approved_snapshot(self):
        self.declare()
        self.assertEqual(self.event("carry_accrual", JAN)["delta"], 10_500_000)
        for month in ("2026-01", "2026-02"):
            if month == "2026-02":
                self.release("L1", A, "6000", 900_000)
                self.release("L2", B, "1500", 300_000)
            pre = self.api("review", "ledger", month=month, precheck=True)
            self.assertEqual((pre["blocked"], pre["hardStops"], pre["warnings"]), ([], [], []))
            self.api("review", "close", month=month, signature=pre["signature"], precheck=pre["precheck"])
        self.assertIn("锁", self.reject(409, "hold_release", FEB, "L1", "1"))
        ids = {}
        for lang in ("en", "zh"):
            params = dict(month="2026-02", language=lang)
            s = self.api("prepare", "financials", **params)
            self.assertEqual(s["blockers"], [])
            sub = self.api("prepare", "financial_submit", **params, signature=s["signature"])
            decision = dict(id=sub["id"], version=sub["version"], accept=True)
            self.api("review", "financial_file", 409, id=sub["id"], format="xlsx")
            self.api("prepare", "financial_review", 403, **decision)
            approved = self.api("review", "financial_review", **decision)
            self.assertEqual(approved["status"], "approved")
            self.api("read", "financial_file", 403, id=sub["id"], format="xlsx")
            data = self.api("prepare", "financial_file", id=sub["id"], format="xlsx")
            self.save(f"approved-2026-02-{lang}.xlsx", data)
            self.check_xlsx(data, lang, True, signature=s["signature"], approved=True)
            ids[sub["id"]] = sha256(data).hexdigest()
        self.release("L1", "2026-03-01", "9000", 0)
        self.assertEqual(self.ops("2026-03-01")["retention"]["total"], 300_000)
        for i, expected in ids.items():
            saved = self.api("review", "financial_file", id=i, format="xlsx")
            self.assertEqual(sha256(saved).hexdigest(), expected)


def fingerprint():
    paths = ("app/retention.py", "app/deal_example.py", "app/deals.py", "app/operations.py",
             "app/flow.py", "app/team.py", "app/accounts.py", "app/ledger.py", "app/financials.py",
             "app/statement_files.py", "app/reporting.py", "app/packets.py", "app/distribution_held.docx",
             "app/server.py", "tests/test_hold_roles08.py")
    return {p: sha256((ROOT / p).read_bytes()).hexdigest() for p in paths}


if __name__ == "__main__":
    started = datetime.now(SH)
    before = fingerprint()
    result = unittest.main(exit=False).result
    if hasattr(HoldHTTP, "run_dir"):
        end = datetime.now(SH)
        after = fingerprint()
        directory = HoldHTTP.run_dir
        events = [json.loads(s) for s in (directory / "events.jsonl").read_text("utf-8").splitlines()]
        requests = [e for e in events if "path" in e]
        summary = dict(start=started.isoformat(), end=end.isoformat(),
                       seconds=round((end-started).total_seconds(), 2), tests=result.testsRun,
                       failures=[t.id() for t, _ in result.failures], errors=[t.id() for t, _ in result.errors],
                       skipped=[t.id() for t, _ in result.skipped], cases=sorted({e["case"] for e in events}),
                       requests=len(requests), statuses=Counter(e["status"] for e in requests),
                       files=sum("file" in e for e in events), sourceSHA256=before,
                       changedDuringRun=[p for p in before if before[p] != after[p]])
        with (directory / "summary.json").open("x", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    sys.exit(0 if result.wasSuccessful() else 1)
