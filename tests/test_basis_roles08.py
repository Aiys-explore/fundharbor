r"""BR01–08. Synthetic JE opening and closing FX over real loopback HTTP.

Run from chengxu with runtime\python.exe -B tests\test_basis_roles08.py -v.
Seed only before starting the server. A separate fund per test, no demo or user data.
"""
import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / ".qa" / "basis-roles08"
sys.path[:0] = [str(ROOT / p) for p in ("app", "app/engines", "tests")]
from openpyxl import Workbook, load_workbook
import business
import core
import je_guard
import je_workspace
from test_http import Client

TZ = timezone(timedelta(hours=8))
OPEN, JAN, FEB, MAR = "2025-12-31", "2026-01-31", "2026-02-28", "2026-03-31"
CASH, EQ, FX, COST, GAIN = "银行存款", "期初权益", "汇兑损益", "证券投资成本", "投资收益"
CHART = {"1101": CASH, "3250": EQ, "1131": "其他应收款", "2201": "其他应付款",
         "5101": "银行手续费", "6101": "利息收入", "1211000": COST,
         "6100001": GAIN, "5100055": "交易费用", "6100003": FX, "6100004": FX}
TB = {"A": {"1101": 1000, "3250": -1000},
      "B": {"1101": 2000, "1131": 1000, "2201": -500, "3250": -2500},
      "a": {"1101": 1000, "1211000": 10000, "3250": -11000}}
ASSET = "USD|S08"
ROLES = {"maker": "prepare", "checker": "review", "reader": "read", "ir": "ir",
         "delegate": "read", "other": "prepare", "admin": None}
WATCH = ("basis", "business", "flow", "ledger", "je_inventory", "je_link", "je_workspace",
         "bank_match", "native_books", "accounts", "team", "history_copy", "financials",
         "operations", "server", "core", "je_verification")


def fingerprints():
    files = [ROOT / "app" / (k + ".py") for k in WATCH] + [Path(__file__).resolve()]
    files.extend(ROOT / k for k in ("tests/je_audit08.cjs", "tests/test_http.py", "app/engines/je_guard.py",
                                    "app/history_replay.cjs", "app/engines/je92/desk.js", "app/engines/je92/engine.js"))
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files}


def amount(code, usd, cny, currency="USD", native=None):
    return dict(code=code, account=CHART[code], currency=currency, native=native or usd, usd=usd, cny=cny)


def opening_lines(book):
    if book == "B":
        return [amount("1101", "15", "105"), amount("1101", "5", "35", "HKD", "39"),
                amount("1131", "10", "70"), amount("2201", "-5", "-35"), amount("3250", "-25", "-175")]
    if book == "a":
        return [amount("1101", "10", "70"), amount("1211000", "100", "712.31"),
                amount("3250", "-110", "-782.31")]
    return [amount("1101", "10", "70"), amount("3250", "-10", "-70")]


def cash_voucher(ident, day, cents, *, pay=False, book="A"):
    codes = ("5101", "1101") if pay else ("1101", "6101")
    lines = [dict(code=c, currency="USD", dr_cr=side, amount_cents=cents, usd_cents=cents)
             for c, side in zip(codes, "DC")]
    return dict(id=ident, no=f"MJ-{day[:7]}-{ident:05}", book_id=book, entity="BR08-" + book,
                date=day, period=day[:7], lines=lines, entry_mode="manual", source_ids=[],
                description="合成费用" if pay else "合成利息", manual_reason="BR08 合成流水")


def investment_fixture(data):
    """Create the source from scratch. The expected CNY cost never comes from this engine."""
    s = data["stores"]
    bank = "Synthetic broker"
    s["bank_accounts"].append(dict(id=70, book_id="a", entity="BR08-a", bank=bank,
                                   currency="USD", cash_code="1101", cash_name=CASH))
    asset = dict(key=ASSET, ccy="USD", name="合成持仓", project="合成持仓",
                 ticker="S08", market="US", category="secondary")
    s["meta"].append(dict(id=71, book_id="a", key="inv.asset", value=asset))
    trades = [("BUY08", "BUY", "2025-12-19", 10, 100),
              ("PART08", "SELL", "2026-01-08", 3, 36),
              ("EXIT08", "SELL", "2026-02-06", 7, 77)]
    headers = ("Exec_ID Movement_Type Movement_Date Settlement_Date Quantity Traded_Price Gross_CCY Fee_CCY "
               "Net_CCY Broker_Account Ticker Market CCY Bank Project FX").split()
    wb, buf = Workbook(), BytesIO()
    wb.active.title = "Trades"
    wb.active.append(headers)
    for key, kind, day, qty, value in trades:
        wb.active.append([key, kind, day, day, qty, value // qty, value, 0, value, "008", "S08",
                          "US", "USD", bank, asset["name"], 1])
    wb.save(buf)
    raw = buf.getvalue()
    digest = hashlib.sha256(raw).hexdigest()
    s["sources"].append(dict(id=digest, sha256=digest, name="BR08.xlsx", size=len(raw),
                             content_b64=base64.b64encode(raw).decode("ascii")))
    for i, (key, kind, day, qty, value) in enumerate(trades, 1):
        row = dict(zip(headers, [cell.value for cell in wb.active[i + 1]]))
        event = dict(key=key, tradeId=key, kind=kind, date=day, settleDate=day, qty=qty, price=value // qty,
                     gross=value, fee=0, sourceLocal=value, rate=1, asset=ASSET, ccy="USD",
                     project=asset["name"], bank=bank, brokerAccount="008", order=i,
                     source_row=i+1, sheet_name="Trades", source_id=digest, raw=row)
        s["meta"].append(dict(id=71+i, book_id="a", key="inv.event", source_id=digest, value=event))
    wb.close()
    for (key, _, day, _, _), end in zip(trades, (OPEN, JAN, FEB)):
        scope = dict(book_id="a", kind="month", start=day[:7]+"-01", end=end,
                     categories=["investment"], mode="generate")
        run = je_guard.replay_accounting(data, {}, dict(type="posting", scope=scope, books=["a"]))
        docs = run["invest"]
        if [m["value"]["key"] for m in docs] != [key]:
            raise AssertionError("合成成交未生成 " + key + str(run.get("reason")))
        s["meta"].extend(docs)
    je_guard.validate_investment(data)


def fixture(stock=False):
    data = je_guard.migrate_database(dict(_ver=4, _rev=1, stores={}))
    s = data["stores"]
    for n, bid in enumerate(("A", "B", "a") if stock else ("A", "B"), 1):
        entity = "BR08-" + bid
        s["books"].append(dict(id=bid, name=entity, period_kind="month", created_at="2025-12-01T00:00:00Z"))
        s["coa"].extend(dict(id=n*100+i, book_id=bid, entity=entity, code=k, name=v)
                        for i, (k, v) in enumerate(CHART.items()))
        rows = [dict(code=k, name=v, cents=TB[bid].get(k, 0)) for k, v in CHART.items()]
        s["meta"].append(dict(id=n, book_id=bid, key="historical_opening_tb",
                              value=dict(date=OPEN, status="verified", rows=rows)))
    if stock:
        # This repository helper initializes the quality rules for book "a" from stdin only.
        prep = subprocess.run([ROOT / "runtime/je-node.exe", ROOT / "tests/je_audit08.cjs", "--quality"],
                              cwd=ROOT, input=json.dumps(data).encode(), capture_output=True, check=True,
                              timeout=30, env={k: os.environ[k] for k in ("SystemRoot", "TEMP", "TMP")})
        data = json.loads(prep.stdout)
        investment_fixture(data)
    return je_guard.migrate_database(data)


def rec(item):
    return dict(id=item["id"], version=item["version"])


def signed(lines, account, column="amount_cents"):
    return sum((1 if l["dr_cr"] == "D" else -1)*l[column] for l in lines if l["account"] == account)


def workbook(blob):
    wb = load_workbook(BytesIO(blob), read_only=True, data_only=True)
    try:
        return {sh.title: list(sh.values) for sh in wb}
    finally:
        wb.close()


class BasisRoles(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if Path.cwd().resolve() != ROOT or QA.resolve() != QA:
            raise RuntimeError("请从独立仓库运行，验收目录不可重定向")
        QA.mkdir(parents=True, exist_ok=True)
        cls.work = Path(tempfile.mkdtemp(prefix="http-", dir=QA))
        print(cls.work.relative_to(ROOT), flush=True)
        cls.files = fingerprints()
        cls.results = {}
        cls.addClassCleanup(cls.report)
        tmp = tempfile.TemporaryDirectory(prefix="synthetic-", dir=cls.work)
        cls.addClassCleanup(tmp.cleanup)
        previous = tempfile.tempdir
        tempfile.tempdir = tmp.name
        cls.addClassCleanup(setattr, tempfile, "tempdir", previous)
        for key, value in (("TEMP", tmp.name), ("TMP", tmp.name), ("NO_PROXY", "127.0.0.1")):
            if key in os.environ:
                cls.addClassCleanup(os.environ.__setitem__, key, os.environ[key])
            else:
                cls.addClassCleanup(os.environ.pop, key, None)
            os.environ[key] = value
        # Use new ephemeral accounts. Never persist credentials, cookies, responses or startup URLs in traces.
        credentials = {k: secrets.token_urlsafe(24) for k in ROLES}
        db = core.connect(Path(tmp.name) / "workspace.sqlite")
        try:
            core.init(db)
            db.execute("insert into organization values('合成多岗 BR08')")
            cls.users = {}
            for role, credential in credentials.items():
                core.account(db, role, credential, int(role == "admin"))
                cls.users[role] = dict(core.one(db, "select id,name,admin from users where name=?", role))
            admin = cls.users["admin"]
            cls.foreign = business.admin(db, admin, dict(name="独立无权基金"), "fund")["id"]
            cls.funds = {}
            base = fixture()
            stock = None
            for test in unittest.defaultTestLoader.getTestCaseNames(cls):
                f = business.admin(db, admin, dict(name=test[5:]), "fund")["id"]
                cls.funds[test] = f
                for role, grant in ROLES.items():
                    if grant:
                        business.admin(db, admin, dict(uid=cls.users[role]["id"], fund=f, role=grant), "grant")
                if test.startswith("test_08") and stock is None:
                    stock = fixture(stock=True)
                data = deepcopy(stock if test.startswith("test_08") else base)
                if test.startswith("test_06"):
                    data["stores"]["vouchers"].append(cash_voucher(501, "2026-01-16", 1000, pay=True))
                if test.startswith("test_07_source"):
                    data["stores"]["vouchers"].append(cash_voucher(502, "2026-01-10", 200))
                _, ctrl = je_workspace.load(db, f)
                je_workspace.save(db, f, cls.users["maker"]["id"], data, ctrl, "合成工作库")
            db.commit()
        finally:
            db.close()
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "TEMP", "TMP", "NO_PROXY") if k in os.environ}
        proc = subprocess.Popen([ROOT / "runtime/python.exe", "-I", "-S", "-B", ROOT / "app/launch.py",
                                 "--headless", "--data", tmp.name], cwd=ROOT, stdout=subprocess.PIPE,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), env=env, encoding="utf8")
        cls.addClassCleanup(cls.stop, proc)
        cls.url = proc.stdout.readline().strip().partition("#")[0].rstrip("/")
        if not re.fullmatch(r"http://127\.0\.0\.1:\d+", cls.url):
            raise RuntimeError("回环服务未启动")
        cls.clients = {}
        for role, credential in credentials.items():
            client = Client(cls.url)
            try:
                client.post("login", user=role, password=credential)
            except Exception:
                raise RuntimeError("合成登录失败 " + role) from None
            cls.clients[role] = client

    @staticmethod
    def stop(proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)
        proc.stdout.close()

    @classmethod
    def report(cls):
        end = fingerprints()
        counts = {k: list(cls.results.values()).count(k) for k in ("PASS", "FAIL", "ERROR", "SKIP")}
        report = dict(time=datetime.now(TZ).isoformat(), files=cls.files, counts=counts, outcomes=cls.results,
                      changed=[k for k in end if end[k] != cls.files[k]])
        with (cls.work / "result.json").open("x", encoding="utf8") as fp:
            json.dump(report, fp, ensure_ascii=False, indent=2)
        if report["changed"]:
            print("运行期间文件有更新", report["changed"], flush=True)

    def run(self, result=None):
        self.trace = []
        result = super().run(result)
        if hasattr(type(self), "work"):
            status = "PASS"
            for group, label in ((result.failures, "FAIL"), (result.errors, "ERROR"), (result.skipped, "SKIP")):
                if any(test is self or getattr(test, "test_case", None) is self for test, _ in group):
                    status = label
            self.results[self._testMethodName] = status
            with (self.work / (self._testMethodName + ".json")).open("x", encoding="utf8") as fp:
                json.dump(dict(status=status, steps=self.trace), fp, ensure_ascii=False, indent=2)
        return result

    def setUp(self):
        self.f = self.funds[self._testMethodName]

    def api(self, path, actor="maker", expected=200, **kw):
        kw.setdefault("fund", self.f)
        step = dict(actor=actor, path=path, expected=expected)
        step.update({k: kw[k] for k in ("kind", "book", "day", "month", "number", "version", "action") if k in kw})
        self.trace.append(step)
        try:
            value = self.clients[actor].post(path, expected, **kw)
        except AssertionError as exc:
            _, _, step["status"], detail = exc.args[0]
            # Only log a server error message, never successful response bodies.
            if step["status"] >= 400:
                step["error"] = detail
            message = f'{actor} {path} {kw.get("number", "")} 预期 {expected} 实际 {step["status"]}'
            raise self.failureException(message + " " + step.get("error", "")) from None
        step["status"] = expected
        if expected >= 400:
            step["error"] = value["error"]
        elif isinstance(value, dict):
            if path in ("basis_preview", "basis_submit", "reverse", "decision", "void", "journal_return"):
                d = value.get("payload", value)
                step.update(amount=d["amount"], state=value.get("status"), v=value.get("version"))
            if path == "basis_state":
                step.update(issues=value["issues"], rows=value["rows"], history=value["history"],
                            holdings=value["holdings"])
            if path == "ledger":
                step.update(accounts=value["accounts"], debit=value["debit"], credit=value["credit"])
            if path == "post":
                step["postedSequence"] = value.get("seq")
            if path == "je_preview":
                step.update(debit=value["debit"], credit=value["credit"],
                            numbers=[r["je"]["number"] for r in value["rows"]])
        return value

    def state(self, book="A", day=OPEN, actor="maker", **kw):
        return self.api("basis_state", actor, kind="opening" if day == OPEN else "fx", day=day, book=book, **kw)

    def payload(self, book="A", day=OPEN, rate="7.2", number=None, actor="maker"):
        s = self.state(book, day, actor)
        self.assertFalse(s["issues"], (book, day, s["issues"]))
        rows = opening_lines(book) if day == OPEN else [
            dict(key=r["key"], monetary=True, rate="0.9" if r["currency"] == "HKD" else rate, reasons="")
            for r in s["rows"]]
        holdings = [dict(asset=ASSET, code="1211000", cny="712.31")] if book == "a" and day == OPEN else []
        return dict(day=day, kind=s["kind"], book=book, signature=s["signature"], rows=rows, holdings=holdings,
                    source="BR08 合成取数 " + book + day, number=number or book + day)

    def draft(self, p, actor="maker", **kw):
        v = self.api("basis_preview", actor, **p, **kw)
        self.assertEqual(v["amount"], sum(l["amount_cents"] for l in v["lines"] if l["dr_cr"] == "C"))
        return dict(p, previewSignature=v["signature"])

    def submit(self, p, actor="maker", **kw):
        return self.api("basis_submit", actor, **self.draft(p, actor, **kw), **kw)

    def review(self, item, actor="checker", expected=200, **kw):
        return self.api("decision", actor, expected, **rec(item), accept=True, **kw)

    def post(self, item, actor="checker", expected=200, **kw):
        return self.api("post", actor, expected, **rec(item), **kw)

    def finish(self, item):
        approved = self.review(item)
        self.post(approved)
        return approved

    def book(self, *args, **kw):
        return self.finish(self.submit(self.payload(*args, **kw)))

    def reverse(self, item, number, expected=200, day=None, **kw):
        return self.api("reverse", expected=expected, number=number, original=item["id"], memo="合成整笔更正",
                        day=day or item["payload"]["day"], **kw)

    def gl(self, day=JAN, actor="checker"):
        g = self.api("ledger", actor, month=day[:7])
        self.assertEqual(g["debit"], g["credit"])
        self.assertEqual(sum(x["closing"] for x in g["accounts"]), 0)
        for x in g["accounts"]:
            self.assertEqual(x["opening"] + x["debit"] - x["credit"], x["closing"])
        return g

    def balances(self, day=JAN):
        return {r["name"]: r["closing"] for r in self.gl(day)["accounts"]}

    def bank(self, day=JAN):
        accounts = self.api("bank_overview", "checker", month=day[:7])["accounts"]
        result = {(r["book"], r["currency"]): (r["opening"], r["closing"], r["count"]) for r in accounts}
        self.assertEqual(len(result), len(accounts))
        self.trace[-1]["balances"] = [[*k, *v] for k, v in result.items()]
        return result

    def status(self, item, expected, ver, posted=False):
        saved = next(x for x in self.api("state", "checker")["items"] if x["id"] == item["id"])
        self.assertEqual((saved["status"], saved["version"], bool(saved["posted"])), (expected, ver, posted))

    def duty(self, role, actor="delegate", scope="ledger", limit=""):
        today = datetime.now(TZ).date()
        return self.api("duty_grant", "admin", uid=self.users[actor]["id"], role=role, scope=scope, limit=limit,
                        start=today.isoformat(), end=(today + timedelta(days=1)).isoformat(), reason="合成代岗")["id"]

    def switch(self, duty, actor="delegate"):
        self.assertEqual(self.api("switch_duty", actor, id=duty)["duty"], duty)

    def revoke(self, duty):
        self.api("duty_revoke", "admin", id=duty, reason="合成撤权")

    def source(self, number, rate, mapping=None):
        view = self.api("je_overview")
        v = next(r for r in view["vouchers"] if r["number"] == number)
        return dict(revision=view["revision"], keys=[v["key"]], mapping=mapping or CHART,
                    rates=[dict(day=v["day"], rate=rate, source="BR08 日汇率")])

    def transfer(self, number, rate):
        p = self.source(number, rate)
        pre = self.api("je_preview", **p)
        self.assertEqual(pre["debit"], pre["credit"])
        item, = self.api("je_submit", **p, signature=pre["signature"])["items"]
        self.assertEqual(item["payload"], pre["rows"][0])
        return self.finish(item)

    def write_cash(self, ident, day, expected=200):
        candidate = self.api("je_workspace", action="read")
        candidate.pop("_book_locks")
        voucher = cash_voucher(ident, day, 200)
        candidate["stores"]["vouchers"].append(voucher)
        res = self.api("je_workspace", expected=expected, action="write", operation="manual_voucher",
                       candidate=candidate)
        v = self.api("je_workspace", action="revision")["revision"]
        self.assertEqual(v, candidate["_rev"] + int(expected == 200))
        if expected == 200:
            self.assertEqual(res["revision"], v)
        return voucher["no"]

    def chart_change(self, day):
        d = dict(day=day, number="CHART-" + day, type="account_rule", code="SYN-" + day,
                 name="合成新科目" + day, category="asset", ref="BR08")
        pre = self.api("op_preview", data=d)
        action = self.api("op_submit", data=d, signature=pre["signature"])
        self.api("op_review", "checker", accept=True, **rec(action))

    def check_release(self, item, usd, cny, sold, historical, diff):
        v = item["payload"]
        inv = v["je"]["inventory"]
        self.trace.append(dict(usdBefore=inv["usdBefore"], cnyBefore=inv["cnyBefore"],
                               released=inv["released"], fxDifference=inv["fxDifference"]))
        self.assertEqual((inv["usdBefore"], inv["cnyBefore"], inv["released"], inv["fxDifference"]),
                         (usd, cny, historical, diff))
        self.assertEqual(signed(v["lines"], COST), -historical)
        self.assertEqual(signed(v["lines"], FX), -diff)
        self.assertEqual(signed(v["lines"], COST, "native_cents"), -sold)
        self.assertEqual(signed(v["lines"], COST, "usd_cents"), -sold)

    def later_movement(self, approved=False, reverse=False):
        no = self.write_cash(540, "2026-02-09")
        anchor = self.book()
        target = self.reverse(anchor, "UNDO-OPEN") if reverse else self.submit(self.payload("A", JAN))
        if approved:
            target = self.review(target)
        self.transfer(no, "7")
        self.assertEqual(self.balances(FEB)[CASH], 8400)
        if approved:
            self.post(target, expected=409)
            self.status(target, "approved", 2)
        else:
            try:
                self.review(target, expected=409)
            except AssertionError:
                # Keep the original failed expectation, also verify the actual outcome through post.
                if self.trace[-1].get("status") == 200:
                    current = next(i for i in self.api("state", "checker")["items"] if i["id"] == target["id"])
                    self.trace.append(dict(afterDecision=current["status"], version=current["version"]))
                    self.post(current, expected=409)
                    self.assertEqual(self.balances(FEB), {CASH: 8400, EQ: -7000, "利息收入": -1400})
                raise
            self.status(target, "pending", 1)
        self.assertEqual(self.balances(FEB), {CASH: 8400, EQ: -7000, "利息收入": -1400})

    def test_01_read_only_basis_evidence(self):
        opening = self.book()
        fx = self.book("A", JAN)
        self.finish(self.reverse(fx, "UNDO-PRIVACY"))
        views = {"basis_state": self.state("A", JAN, "reader"),
                 "state": self.api("state", "reader")["items"],
                 "ledger": self.gl(OPEN, "reader")["entries"] + self.gl(JAN, "reader")["entries"],
                 "financials": self.api("financials", "reader", month=JAN[:7], span="itd")["journal"]}
        private = [(r["payload"]["basis"]["kind"], field, r["payload"]["basis"][field])
                   for r in (opening, fx) for field in ("source", "signature")]
        findings = set()

        def inspect(value, path):
            if isinstance(value, list):
                for row in value:
                    inspect(row, path + "[]")
            elif isinstance(value, dict):
                for field, child in value.items():
                    inspect(child, path + "." + field)
            elif isinstance(value, str):
                for kind, key, sample in private:
                    if sample in value:
                        findings.add((path, kind, key))

        for path, view in views.items():
            inspect(view, path)
        self.trace.append(dict(readOnlyEvidence=sorted(findings)))
        self.assertFalse(findings, sorted(findings))

    def test_01_roles_and_two_entities(self):
        p = self.draft(self.payload())
        for actor in ("checker", "reader", "ir", "admin"):
            with self.subTest(actor=actor):
                self.api("basis_preview", actor, 403, **p)
                self.api("basis_submit", actor, 403, **p)
                if actor in ("ir", "admin"):
                    self.state(actor=actor, expected=403)
                if actor != "checker":
                    self.api("basis_excel", actor, 403, **p)
        for path in ("basis_state", "basis_excel", "basis_preview", "basis_submit"):
            self.api(path, expected=403, fund=self.foreign, **p)
        self.state("unknown", expected=404)
        b = self.payload("B")
        for path in ("basis_excel", "basis_preview", "basis_submit"):
            self.api(path, expected=409, **dict(b, signature=p["signature"], previewSignature=p["previewSignature"]))
        self.api("basis_submit", expected=409, **dict(b, previewSignature=p["previewSignature"]))
        self.assertEqual(self.gl()["postedCount"], 0)
        first = self.api("basis_submit", **p)
        self.review(first, "maker", 403)
        self.api("void", "other", 403, **rec(first), note="非本人")
        second = self.book("B")
        self.assertEqual(self.balances()[CASH], 14000)
        self.finish(first)
        self.assertEqual(self.balances()[CASH], 21000)
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 1000, 0), ("B", "USD"): (1500, 1500, 0),
                                       ("B", "HKD"): (3900, 3900, 0)})
        for bid, item, gross in (("A", first, 7000), ("B", second, 21000)):
            summary = self.state(bid, JAN, "reader")
            self.assertFalse(any(summary.get(k) for k in ("rows", "holdings", "accounts", "signature", "anchor")))
            h, = summary["history"]
            self.assertEqual((h["number"], h["amount"], h["status"]), (item["number"], gross, "approved"))
            self.assertTrue(h["posted"])
            self.assertNotIn("source", h)
        self.assertTrue(all("basis" not in x["payload"] for x in self.api("state", "reader")["items"]))
        self.assertTrue(all("basis" not in x for x in self.gl(OPEN, "reader")["entries"]))
        a_fx, b_fx = self.payload("A", JAN), self.payload("B", JAN)
        self.api("basis_preview", expected=422, **dict(b_fx, rows=a_fx["rows"] + b_fx["rows"][1:]))
        self.book("A", JAN)
        self.assertEqual({(r["code"], r["currency"]): r["cny"] for r in self.state("B", JAN)["rows"]},
                         {("1101", "USD"): 10500, ("1101", "HKD"): 3500, ("1131", "USD"): 7000,
                          ("2201", "USD"): -3500})
        self.finish(self.submit(b_fx))
        self.assertEqual(self.balances(), {CASH: 21510, "其他应收款": 7200, "其他应付款": -3600,
                                           EQ: -24500, FX: -610})

    def test_02_dual_approval_revoked_first_reviewer(self):
        self.api("team_limit", "admin", threshold="70.00", reason="合成双审")
        item = self.submit(self.payload())
        duty = self.duty("review")
        self.switch(duty)
        task, = self.api("team_queue", "delegate", asDuty=duty)["rows"]
        self.assertEqual((task["amount"], task["scope"], task["required"]), (7000, "ledger", True))
        self.api("team_endorse", "delegate", asDuty=duty, key=task["key"], stamp=task["stamp"])
        self.review(item, "delegate", 403, asDuty=duty)
        self.revoke(duty)
        self.review(item, "checker", 409)
        self.status(item, "pending", 1)
        self.assertEqual(self.gl()["postedCount"], 0)
        new = self.duty("review")
        self.switch(new)
        refreshed, = self.api("team_queue", "delegate", asDuty=new)["rows"]
        self.assertFalse(refreshed["endorsedBy"])
        self.api("team_endorse", "delegate", asDuty=new, key=task["key"], stamp=refreshed["stamp"])
        self.finish(item)
        self.assertEqual(self.balances()[CASH], 7000)

    def test_02_limits_and_revoke_before_review_or_post(self):
        self.book()
        p = self.payload("A", JAN)
        fx = self.submit(p)
        low = self.duty("review", limit="1.99")
        exact = self.duty("review", limit="2.00")
        revoked = self.duty("review", limit="2.00")
        self.switch(low)
        self.review(fx, "delegate", 403, asDuty=low)
        self.switch(revoked)
        self.revoke(revoked)
        self.review(fx, "delegate", 403, asDuty=revoked)
        self.status(fx, "pending", 1)
        self.switch(exact)
        approved = self.review(fx, "delegate", asDuty=exact)
        self.switch(low)
        self.post(approved, "delegate", 403, asDuty=low)
        self.switch(exact)
        self.revoke(exact)
        self.post(approved, "delegate", 403, asDuty=exact)
        self.status(fx, "approved", 2)
        self.assertEqual(self.balances()[CASH], 7000)
        replacement = self.duty("review", limit="2.00")
        self.switch(replacement)
        self.post(approved, "delegate", asDuty=replacement)
        self.assertEqual(self.balances()[CASH], 7200)
        self.post(approved, "checker", 409)

    def test_02_scopes_partial_revocation_and_self_review(self):
        nonledger = self.duty("prepare", scope="operations")
        make = self.duty("prepare")
        check = self.duty("review")
        self.switch(nonledger)
        p = self.draft(self.payload())
        for path in ("basis_state", "basis_preview", "basis_submit", "basis_excel"):
            self.api(path, "delegate", 403, **p, asDuty=nonledger)
        self.api("switch_duty", "other", 403, id=make)
        self.switch(make)
        self.api("basis_submit", "delegate", 409, **p, asDuty=nonledger)
        proposal = self.draft(self.payload(actor="delegate"), "delegate", asDuty=make)
        self.revoke(nonledger)
        item = self.api("basis_submit", "delegate", **proposal, asDuty=make)
        self.switch(check)
        self.review(item, "delegate", 403, asDuty=check)
        approved = self.review(item)
        self.post(approved, "delegate", 403, asDuty=check)
        self.status(item, "approved", 2)
        self.assertEqual(self.gl()["postedCount"], 0)
        self.post(approved)
        self.switch(make)
        closing = self.draft(self.payload("A", JAN, actor="delegate"), "delegate", asDuty=make)
        self.revoke(make)
        self.api("basis_submit", "delegate", 403, **closing, asDuty=make)
        self.assertEqual(self.api("state", "delegate")["role"], "read")
        self.api("basis_submit", "delegate", 409, **closing, asDuty=make)
        self.assertEqual(self.balances()[CASH], 7000)
        self.switch(check)
        self.assertEqual(self.state("A", JAN, "delegate", asDuty=check)["rows"][0]["native"], 1000)

    def test_02_simultaneous_fx(self):
        self.book()
        gate = Barrier(2)
        submissions = {actor: self.draft(self.payload("A", JAN, number="FX-" + actor), actor)
                       for actor in ("maker", "other")}

        def attempt(actor):
            gate.wait(timeout=10)
            try:
                item = self.clients[actor].post("basis_submit", fund=self.f, **submissions[actor])
            except AssertionError as exc:
                if exc.args[0][:3] != ("basis_submit", 200, 409):
                    raise
                return actor, 409, None
            return actor, 200, item

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, submissions))
        self.trace.extend(dict(actor=a, path="basis_submit", status=status) for a, status, _ in results)
        self.assertEqual(sorted(status for _, status, _ in results), [200, 409])
        row, = [r for r in self.state("A", JAN)["history"] if r["kind"] == "fx"]
        winner, = [item for _, _, item in results if item]
        self.assertEqual(row["number"], winner["number"])
        self.finish(winner)
        self.assertEqual(len(self.gl()["entries"]), 1)
        self.assertEqual(self.balances()[CASH], 7200)

    def test_03_full_reversal_cannot_drop_a_leg(self):
        self.book("B")
        original = self.book("B", JAN)
        lines = original["payload"]["lines"]
        self.assertEqual(len(lines), 8)
        # Only original ID is authoritative. No client-provided subset may be posted.
        undo = self.reverse(original, "B-UNDO", lines=lines[:2], amount=1)
        self.assertEqual(undo["payload"]["lines"], [dict(l, dr_cr="C" if l["dr_cr"] == "D" else "D") for l in lines])
        self.api("void", **rec(undo), note="仅撤销冲销申请")
        self.assertTrue(self.state("B", JAN)["issues"])
        self.assertEqual(self.balances()[CASH], 14310)
        self.finish(self.reverse(original, "B-FULL"))
        self.assertEqual(self.balances(), {CASH: 14000, EQ: -17500, "其他应收款": 7000, "其他应付款": -3500, FX: 0})
        self.assertEqual(self.bank(), {("B", "USD"): (1500, 1500, 0), ("B", "HKD"): (3900, 3900, 0)})
        self.assertFalse(self.state("B", JAN)["issues"])

    def test_03_one_of_two_cash_postings_reversed(self):
        one = self.write_cash(531, "2026-01-08")
        two = self.write_cash(532, "2026-01-09")
        self.book()
        a = self.transfer(one, "7")
        b = self.transfer(two, "7")
        self.assertEqual(self.balances()[CASH], 9800)
        back = self.review(self.reverse(a, "R-ONE"))
        self.assertTrue(self.state("A", JAN)["issues"])
        self.post(back)
        r, = self.state("A", JAN)["rows"]
        self.assertEqual((r["native"], r["usd"], r["cny"]), (1200, 1200, 8400))
        self.status(b, "approved", 2, True)
        fx = self.book("A", JAN)
        self.assertEqual(fx["payload"]["amount"], 240)
        self.reverse(b, "WAIT-FX", 409)
        self.assertEqual(self.balances(), {CASH: 8640, EQ: -7000, "利息收入": -1400, FX: -240})
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 1200, 3)})

    def test_03_partial_void_and_fresh_submission(self):
        a = self.submit(self.payload())
        p = self.payload("B")
        rows = p["rows"]
        for invalid in (rows[:-1], [dict(rows[0], usd="14.99", native="14.99"), rows[1],
                                    dict(rows[2], usd="10.01", native="10.01"), *rows[3:]]):
            self.api("basis_preview", expected=422, **dict(p, rows=invalid))
        draft = self.draft(p)
        self.api("basis_submit", expected=409, **dict(draft, source="已换依据"))
        self.assertEqual(self.state("B")["history"], [])
        b = self.api("basis_submit", **draft)
        returned = self.api("decision", "checker", **rec(a), accept=False, note="退回 A")
        self.api("void", **rec(returned), note="撤销 A")
        self.status(a, "void", 3)
        self.status(b, "pending", 1)
        self.assertEqual(self.gl()["postedCount"], 0)
        self.assertFalse(self.state()["issues"])
        self.assertTrue(self.state("B")["issues"])
        self.finish(b)
        self.book(number="A-NEW")
        fx = self.submit(self.payload("A", JAN))
        other = self.payload("B", JAN)
        self.api("basis_preview", expected=422, **dict(other, rows=other["rows"][:-1]))
        conflict = deepcopy(other)
        conflict["rows"][-1]["rate"] = "7.3"
        self.api("basis_preview", expected=422, **conflict)
        other_fx = self.submit(other)
        approved = self.review(fx)
        self.api("void", expected=409, **rec(approved), note="核准后直接撤销")
        back = self.api("journal_return", "checker", **rec(approved), note="核准未过账退回")
        self.api("void", **rec(back), note="仅撤销 A 重估")
        self.post(approved, expected=409)
        self.status(fx, "void", 4)
        self.status(other_fx, "pending", 1)
        self.finish(other_fx)
        self.assertEqual(self.balances()[CASH], 21310)
        self.assertEqual(self.state("A", JAN)["rows"][0]["cny"], 7000)
        self.book("A", JAN, number="A-FX-NEW")
        self.assertEqual(self.balances()[CASH], 21510)

    def test_04_balance_moves_before_submit_and_guard_after(self):
        self.book()
        stale = self.draft(self.payload("A", JAN))
        no = self.write_cash(511, "2026-01-09")
        self.api("basis_submit", expected=409, **stale)
        self.transfer(no, "7.0")
        self.assertEqual(self.balances()[CASH], 8400)
        self.api("basis_excel", "checker", 409, **stale)
        self.api("basis_submit", expected=409, **stale)
        fresh = self.submit(self.payload("A", JAN))
        self.assertEqual(fresh["payload"]["amount"], 240)
        self.write_cash(512, "2026-01-15", 409)
        approved = self.review(fresh)
        self.write_cash(513, "2026-01-17", 409)
        self.post(approved)
        self.assertEqual(self.balances()[CASH], 8640)
        self.write_cash(514, "2026-01-19", 409)
        self.write_cash(515, "2026-02-03")

    def test_04_changed_chart_at_review_and_post(self):
        self.book()
        fx = self.submit(self.payload("A", JAN))
        self.chart_change("2026-01-10")
        self.review(fx, expected=409)
        self.status(fx, "pending", 1)
        self.api("void", **rec(fx), note="科目已变化")
        refreshed = self.review(self.submit(self.payload("A", JAN, number="FX-NEW")))
        self.chart_change("2026-01-11")
        self.post(refreshed, expected=409)
        self.status(refreshed, "approved", 2)
        self.assertEqual(self.gl()["entries"], [])
        self.assertEqual(self.balances(), {CASH: 7000, EQ: -7000})

    def test_04_changed_source_version_at_review_and_post(self):
        opened = self.submit(self.payload())
        self.write_cash(521, "2026-01-12")
        self.review(opened, expected=409)
        self.status(opened, "pending", 1)
        self.api("void", **rec(opened), note="重读取数版本")
        retry = self.review(self.submit(self.payload(number="OPEN-V2")))
        self.write_cash(522, "2026-02-05")
        self.post(retry, expected=409)
        self.status(retry, "approved", 2)
        self.assertEqual(self.gl()["postedCount"], 0)
        returned = self.api("journal_return", "checker", **rec(retry), note="过账前版本更新")
        self.api("void", **rec(returned), note="重新试算")
        self.book(number="OPEN-V3")
        self.assertEqual(self.balances()[CASH], 7000)

    def test_04_later_movement_before_fx_post(self):
        self.later_movement(approved=True)

    def test_04_later_movement_before_fx_review(self):
        self.later_movement()

    def test_04_later_movement_before_undo_post(self):
        self.later_movement(approved=True, reverse=True)

    def test_04_later_movement_before_undo_review(self):
        self.later_movement(reverse=True)

    def test_05_entity_export_and_financial_summary(self):
        for book in ("A", "B"):
            self.book(book)
            self.book(book, JAN)
        for day in (OPEN, JAN):
            ledger = self.gl(day)
            records = {r["seq"]: r for r in ledger["entries"]}
            raw = self.api("je_book", "checker", month=day[:7])
            rows = workbook(raw)["原币与本位币"][1:]
            self.assertEqual(len(rows), sum(len(r["lines"]) for r in records.values()))
            self.assertEqual({r[1] for r in rows}, {"BR08-A", "BR08-B"})
            self.assertEqual(len({(r[0], r[4]) for r in rows}), len(rows))
            for r in rows:
                entry = records[int(r[0].split("-")[1])]
                line, ref = entry["lines"][r[4]-1], entry["basis"]
                self.assertEqual((r[1], r[2], r[3], r[5], r[6], r[7], r[8]),
                                 (ref["entity"], ref["number"], day, line["native_code"], line["account"],
                                  line["dr_cr"], line["native_currency"]))
                self.assertEqual(tuple(round(r[i]*100) for i in (9, 10, 12)),
                                 (line["native_cents"], line["usd_cents"], line["amount_cents"]))
                self.assertEqual((r[13], r[14], r[15]), (ref["source"], ref["revision"], ref["signature"]))
            self.trace.append(dict(month=day[:7], matchedExcelRows=len(rows), sha256=hashlib.sha256(raw).hexdigest()))
        report = self.api("financials", "checker", month=JAN[:7])
        balances, income, cash = (report[k] for k in ("balance", "income", "cash"))
        self.trace.append(dict(cashClosing=cash["closing"], income=income["result"], book=balances["book"],
                               differences=[r["diff"] for r in (balances, income, cash)]))
        self.assertEqual((balances["assets"], balances["liabilities"], balances["book"]), (28710, 3600, 25110))
        self.assertEqual((income["opening"], income["result"], income["closing"]), (24500, 610, 25110))
        self.assertEqual((cash["opening"], cash["change"], cash["closing"]), (21000, 510, 21510))
        self.assertEqual([r["diff"] for r in (balances, income, cash)], [0, 0, 0])

    def test_05_opposite_currencies_gross_approval(self):
        p = self.payload()
        p["rows"] = [amount("1101", "5", "35"), amount("1101", "5", "35", "HKD", "40"), p["rows"][1]]
        self.finish(self.submit(p))
        s = self.state("A", JAN)
        p = self.payload("A", JAN)
        for r, original in zip(p["rows"], s["rows"]):
            if original["currency"] == "HKD":
                r["rate"] = "0.85"
        draft = self.draft(p)
        edited = deepcopy(draft)
        edited["rows"][0]["native"] = "5000"
        self.api("basis_submit", expected=409, **edited)
        fx = self.api("basis_submit", **draft)
        self.assertEqual(fx["payload"]["amount"], 200)
        duty = self.duty("review", limit="1.99")
        self.switch(duty)
        self.review(fx, "delegate", 403, asDuty=duty)
        self.finish(fx)
        self.assertEqual(self.balances(), {EQ: -7000, CASH: 7000, FX: 0})
        self.assertEqual(self.bank(), {("A", "USD"): (500, 500, 0), ("A", "HKD"): (4000, 4000, 0)})
        self.assertEqual({r["currency"]: (r["native"], r["usd"], r["cny"]) for r in self.state("A", FEB)["rows"]},
                         {"USD": (500, 500, 3600), "HKD": (4000, 500, 3400)})

    def test_05_roll_and_reconcile(self):
        self.book()
        for day, rate, before, after, amount_cny in ((JAN, "7.2", 7000, 7200, 200),
                                                      (FEB, "6.9", 7200, 6900, -300)):
            s = self.state("A", day, "checker")
            r, = s["rows"]
            self.assertEqual((r["native"], r["usd"], r["cny"], r["mandatory"]), (1000, 1000, before, True))
            exported = workbook(self.api("basis_excel", "checker", **self.payload("A", day, rate)))
            self.assertEqual(exported["Balances"][1][2:], (CASH, "USD", 1000, 1000, before, True))
            self.assertEqual(dict(exported["Evidence"])["signature"], s["signature"])
            fx = self.book("A", day, rate)
            g = self.gl(day)
            entry, = g["entries"]
            self.assertEqual((entry["item"], entry["basis"]["book"], entry["basis"]["kind"]),
                             (fx["id"], "A", "fx"))
            lines = entry["lines"]
            self.assertEqual((signed(lines, CASH), signed(lines, FX)), (amount_cny, -amount_cny))
            self.assertTrue(all(l["reval"] and l["native_cents"] == l["usd_cents"] == 0 for l in lines))
            self.assertEqual((g["debit"], g["credit"]), (abs(amount_cny),)*2)
            balances = {r["name"]: r["closing"] for r in g["accounts"]}
            self.assertEqual(balances, {CASH: after, EQ: -7000, FX: 7000-after})
            self.assertEqual(self.bank(day), {("A", "USD"): (1000, 1000, 0)})
            self.assertEqual(self.gl(day, "reader")["accounts"], g["accounts"])
            book = workbook(self.api("je_book", "checker", month=day[:7]))
            cash, = [x for x in book["币种发生额"][1:] if x[:2] == (CASH, "USD")]
            self.assertEqual(cash[2:6], (0, 0, 0, 0))
            self.assertEqual(round((cash[6]-cash[7])*100), amount_cny)
            self.assertEqual({x[0]: round(x[4]*100) for x in book["试算平衡"][1:-1]}, balances)
        next_row, = self.state("A", MAR)["rows"]
        self.assertEqual([next_row[k] for k in ("native", "usd", "cny")], [1000, 1000, 6900])
        self.api("basis_preview", expected=409, **self.payload("A", MAR, "6.9"))

    def test_05_signed_rounding_and_exclusions(self):
        self.book("B")
        p = self.payload("B", JAN, "7.001")
        s = self.state("B", JAN)
        by_code = {r["code"]: x for x, r in zip(p["rows"], s["rows"])}
        cash = by_code["1101"]
        old = cash.copy()
        cash.update(monetary=False, rate="", reasons="排除现金")
        self.api("basis_preview", expected=422, **p)
        cash.update(old)
        by_code["1131"].update(monetary=False, rate="", reasons="")
        self.api("basis_preview", expected=422, **p)
        by_code["1131"]["reasons"] = "合成非现金合同项"
        fx = self.finish(self.submit(p))
        self.assertEqual(fx["payload"]["amount"], 13)
        self.assertEqual(self.balances(), {CASH: 14012, EQ: -17500, "其他应收款": 7000,
                                           "其他应付款": -3501, FX: -11})
        self.assertEqual(self.bank(), {("B", "USD"): (1500, 1500, 0), ("B", "HKD"): (3900, 3900, 0)})

    def test_06_zero_native_negative_cny(self):
        self.book()
        self.transfer("MJ-2026-01-00501", "7.1")
        row, = self.state("A", JAN)["rows"]
        self.assertEqual((row["native"], row["usd"], row["cny"]), (0, 0, -100))
        fx = self.book("A", JAN)
        self.assertEqual((signed(fx["payload"]["lines"], CASH), signed(fx["payload"]["lines"], FX)), (100, -100))
        self.assertEqual(self.balances(), {CASH: 0, EQ: -7000, "银行手续费": 7100, FX: -100})
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 0, 1)})
        self.assertEqual(self.state("A", FEB)["rows"], [])

    def test_06_zero_native_remaining_cny(self):
        self.book()
        self.assertTrue(self.state("A", JAN)["issues"])
        self.transfer("MJ-2026-01-00501", "6.9")
        row, = self.state("A", JAN)["rows"]
        self.assertEqual([row[k] for k in ("native", "usd", "cny", "mandatory")], [0, 0, 100, True])
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 0, 1)})
        fx = self.book("A", JAN)
        lines = fx["payload"]["lines"]
        self.assertEqual((signed(lines, CASH), signed(lines, FX)), (-100, 100))
        self.assertTrue(all(l["native_cents"] == l["usd_cents"] == 0 for l in lines))
        self.assertEqual(self.balances(), {CASH: 0, EQ: -7000, FX: 100, "银行手续费": 6900})
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 0, 1)})
        self.assertEqual(self.state("A", FEB)["rows"], [])

    def test_07_duplicate_cutoffs_and_backdating(self):
        self.book()
        p = self.payload("A", JAN)
        alternate = self.draft(dict(p, number="SAME-MONTH-DIFFERENT-NUMBER"))
        item = self.submit(p)
        for stage in ("pending", "approved", "posted"):
            if stage == "approved":
                item = self.review(item)
            elif stage == "posted":
                self.post(item)
            s = self.state("A", JAN)
            self.assertTrue(s["issues"])
            self.api("basis_submit", "other", 409, **alternate)
            self.api("basis_preview", expected=409, **dict(alternate, signature=s["signature"]))
            self.assertEqual(len(self.gl()["entries"]), int(stage == "posted"))
        self.book("A", MAR, "6.9")
        stale = self.state("A", FEB)
        self.assertTrue(stale["issues"])
        self.api("basis_preview", expected=409, **dict(p, day=FEB, number="BACKDATE", signature=stale["signature"]))
        self.assertEqual(self.balances(FEB)[CASH], 7200)
        self.assertEqual(self.balances(MAR)[CASH], 6900)
        self.assertFalse(self.state("B")["issues"])

    def test_07_locked_month(self):
        anchor = self.book()
        fx = self.book("A", JAN)
        before = self.api("ledger", "checker", month=JAN[:7], precheck=True)
        self.assertFalse(before["blocked"])
        self.assertFalse(before["hardStops"])
        self.api("close", "checker", month=JAN[:7], signature=before["signature"], precheck=before["precheck"],
                 acceptWarnings=bool(before["warnings"]))
        self.assertEqual(self.gl()["cutoff"], JAN)
        self.reverse(fx, "LOCKED-FX", 409)
        self.reverse(anchor, "LOCKED-OPEN", 409)
        self.assertTrue(self.state("B", OPEN)["issues"])
        self.assertEqual(self.balances()[CASH], 7200)
        self.book("A", FEB, "6.9")
        self.assertEqual(self.balances(FEB)[CASH], 6900)

    def test_07_recalculate_after_later_month_fully_undone(self):
        self.book()
        later = self.book("A", FEB, "6.9")
        self.assertTrue(self.state("A", JAN)["issues"])
        self.finish(self.reverse(later, "UNDO-ONLY-FEB"))
        self.assertEqual(self.balances(FEB), {CASH: 7000, EQ: -7000, FX: 0})
        self.assertEqual(self.balances(JAN), {CASH: 7000, EQ: -7000})
        self.book("A", JAN)
        self.assertEqual(self.balances(FEB)[CASH], 7200)

    def test_07_reopen_same_day_after_full_undo(self):
        opening = self.book()
        self.reverse(opening, "LATE", 409, day=JAN)
        undo = self.reverse(opening, "VOID-OPEN")
        self.assertTrue(self.state()["issues"])
        self.finish(undo)
        self.assertEqual(self.balances(), {CASH: 0, EQ: 0})
        self.assertFalse(self.state()["issues"])
        self.book(number="OPEN-AGAIN")
        self.assertEqual(self.balances(), {CASH: 7000, EQ: -7000})
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 1000, 0)})

    def test_07_reverse_newest_first(self):
        opening = self.book()
        jan = self.book("A", JAN)
        feb = self.book("A", FEB, "6.9")
        self.reverse(opening, "EARLY-OPEN", 409)
        self.reverse(jan, "EARLY-JAN", 409)
        self.reverse(feb, "WRONG-DAY", 409, day=MAR)
        undo = self.reverse(feb, "UNDO-FEB")
        self.reverse(jan, "WAIT-PENDING", 409)
        approved = self.review(undo)
        self.reverse(jan, "WAIT-POST", 409)
        self.post(approved)
        self.assertEqual(self.balances(FEB)[CASH], 7200)
        self.assertEqual(self.bank(FEB), {("A", "USD"): (1000, 1000, 0)})
        self.assertEqual(next(x["status"] for x in self.state("A", FEB)["history"] if x["day"] == FEB), "reversed")
        self.finish(self.reverse(jan, "UNDO-JAN"))
        self.assertEqual(self.balances(FEB)[CASH], 7000)
        self.assertEqual(self.balances(FEB)[FX], 0)
        self.finish(self.reverse(opening, "UNDO-OPEN"))
        self.assertTrue(all(v == 0 for v in self.balances(FEB).values()))
        self.book(number="REOPEN")
        self.book("A", JAN, "7.3", number="RECLOSE")
        self.assertEqual(self.balances(FEB)[CASH], 7300)

    def test_07_source_je_blocked_until_fx_reversed(self):
        opening = self.book()
        source = self.transfer("MJ-2026-01-00502", "7.0")
        fx = self.submit(self.payload("A", JAN))
        self.reverse(source, "BLOCKED-PENDING", 409)
        self.finish(fx)
        self.assertEqual(self.balances()[CASH], 8640)
        self.reverse(source, "BLOCKED-LATER-DATE", 409, day=FEB)
        undo = self.review(self.reverse(fx, "UNDO-FX"))
        self.reverse(source, "BLOCKED-APPROVED", 409)
        self.post(undo)
        self.assertEqual(self.balances()[CASH], 8400)
        self.reverse(opening, "WAIT-SOURCE", 409)
        self.finish(self.reverse(source, "UNDO-SOURCE"))
        self.assertEqual(self.balances()[CASH], 7000)
        self.assertEqual(self.bank(), {("A", "USD"): (1000, 1000, 2)})
        self.book("A", JAN, "7.3", "RECALC")
        self.assertEqual(self.balances()[CASH], 7300)

    def test_08_holdings_check_and_release(self):
        p = self.payload("a")
        s = self.state("a", OPEN, "checker")
        pos, = s["holdings"]
        self.assertEqual([pos[k] for k in ("asset", "qty", "usd", "code")], [ASSET, 10, 10000, "1211000"])
        exported = workbook(self.api("basis_excel", "checker", **p))
        self.assertEqual(exported["Holdings"][1], (ASSET, "合成持仓", "1211000", 10, "USD", 10000))
        for invalid in ([], p["holdings"]*2, [dict(p["holdings"][0], cny="712.30")],
                        [dict(p["holdings"][0], code="1101")]):
            self.api("basis_preview", expected=422, **dict(p, holdings=invalid))
        anchor = self.finish(self.submit(p))
        self.assertEqual(self.balances(OPEN), {CASH: 7000, COST: 71231, EQ: -78231})
        self.api("je_preview", expected=409, **self.source("BUY08", "7"))
        self.api("je_preview", expected=409, **self.source("EXIT08", "6.9"))
        self.api("je_preview", expected=409, **self.source("PART08", "7.2", dict(CHART, **{"1211000": "固定资产"})))
        partial = self.transfer("PART08", "7.2")
        self.reverse(anchor, "WAIT-SELL", 409)
        self.check_release(partial, 10000, 71231, 3000, 21369, 231)
        self.assertEqual(self.balances()[COST], 49862)
        exposure, = self.state("a", JAN)["rows"]
        self.assertEqual([exposure[k] for k in ("account", "native", "usd", "cny")], [CASH, 4600, 4600, 32920])
        self.book("a", JAN, "7.2")
        self.assertEqual(self.balances(), {CASH: 33120, COST: 49862, EQ: -78231, GAIN: -4320, FX: -431})
        final = self.transfer("EXIT08", "6.9")
        self.check_release(final, 7000, 49862, 7000, 49862, -1562)
        self.assertEqual(self.balances(FEB), {CASH: 86250, COST: 0, EQ: -78231, GAIN: -9150, FX: 1131})
        self.book("a", FEB, "6.9")
        self.assertEqual(self.balances(FEB), {CASH: 84870, COST: 0, EQ: -78231, GAIN: -9150, FX: 2511})
        self.assertEqual(self.bank(FEB), {("a", "USD"): (4600, 12300, 1)})
        self.assertEqual([r["account"] for r in self.state("a", MAR)["rows"]], [CASH])

    def test_08_sale_reversal_after_fx(self):
        self.book("a")
        partial = self.transfer("PART08", "7.2")
        fx = self.book("a", JAN)
        self.reverse(partial, "WAIT-FX", 409)
        self.finish(self.reverse(fx, "UNDO-STOCK-FX"))
        undo = self.finish(self.reverse(partial, "UNDO-PART"))
        self.assertEqual(signed(undo["payload"]["lines"], COST), 21369)
        self.assertEqual(signed(undo["payload"]["lines"], COST, "usd_cents"), 3000)
        self.assertEqual(self.balances(), {CASH: 7000, COST: 71231, EQ: -78231, GAIN: 0, FX: 0})
        self.assertEqual(self.bank(), {("a", "USD"): (1000, 1000, 2)})
        r, = self.state("a", JAN)["rows"]
        self.assertEqual((r["account"], r["native"], r["cny"]), (CASH, 1000, 7000))
        self.api("je_preview", expected=409, **self.source("EXIT08", "6.9"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
