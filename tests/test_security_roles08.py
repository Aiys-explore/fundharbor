r"""从独立仓库运行 .\runtime\python.exe -B tests\test_security_roles08.py -v。
真实回环 HTTP + 合成 Excel + 0092。只复用测试环境、Excel 生成和 JE 取数流程。
估值、处置金额及方向独立于产品实现，见 SECURITY-ROLES08.md。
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
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from io import BytesIO
from pathlib import Path
from threading import Barrier

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT / ".qa" / "security-roles08"
sys.path[:0] = [str(ROOT / p) for p in ("tests", "app", "app/engines")]
from openpyxl import load_workbook
import business
import core
import je_guard
import test_je_sequences08 as seq
from test_http import Client
from test_je_workflow07 import CHECKS, records

TZ = timezone(timedelta(hours=8))
DEC, JAN = "2026-12", "2027-01"
BUY, MID, END = "2026-12-21", "2026-12-28", "2026-12-31"
PART, EXIT, NEXT = "2027-01-04", "2027-01-06", "2027-01-31"
CASH, COST, FX, GAIN = "银行存款", "证券投资成本", "汇兑损益", "投资收益"
ADJ, FAIR = "证券估值调整", "证券公允价值变动损益"
A, B = "USD|A", "USD|B"
SOURCE = "S08-合成收盘估值依据"
PURCHASE = ("BUY-A", "BUY", BUY, 10, 100, "A")
SECOND = ("BUY-B", "BUY", BUY, 5, 50, "B")
SALES = [("PART-A", "SELL", PART, 4, 48, "A"), ("EXIT-A", "SELL", EXIT, 6, 66, "A")]
ROLES = {"maker": "prepare", "checker": "review", "reader": "read", "ir": "ir",
         "delegate": "read", "other": "prepare", "second": "review", "admin": None}
BAD = (409, 422)


def hashes():
    paths = [*sorted((ROOT / "app").glob("*.py")), ROOT / "app/schema.sql",
             ROOT / "app/engines/je_guard.py", ROOT / "app/engines/je92/desk.js",
             ROOT / "app/engines/je92/engine.js", ROOT / "tests/je_audit08.cjs",
             ROOT / "tests/test_je_sequences08.py", ROOT / "tests/test_je_workflow07.py",
             ROOT / "tests/test_http.py", Path(__file__).resolve()]
    return {p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}


def save(path, data):
    with path.open("x", encoding="utf8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)


def release(balance, qty, before):
    if qty == before:
        return balance
    return int((Decimal(balance) * qty / before).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def net(lines, name, field="amount_cents"):
    return sum(l[field] * (1 if l["dr_cr"] == "D" else -1) for l in lines if l["account"] == name)


def signed_rows(lines):
    return sorted((l["account"], l["dr_cr"], l["amount_cents"], l["asset"]) for l in lines)


def mark_lines(changes):
    return sorted((name, "D" if n > 0 else "C", abs(n), asset)
                  for asset, diff in changes.items() if diff
                  for name, n in ((ADJ, diff), (FAIR, -diff)))


def usd(value="120.00", rate="7.2", reason=""):
    return dict(method="usd", value=value, rate=rate, reason=reason)


def cny(value, reason=""):
    return dict(method="cny", value=value, reason=reason)


def cost():
    return dict(method="cost", reason="合成停牌依据，按历史成本计量")


def rec(item):
    return dict(id=item["id"], version=item["version"])


class SecurityRoles(unittest.TestCase):
    # 复用已验证的合成 Excel 导入和 0092 凭证生成。禁止调用其 setUp、归档路径和整套测试。
    read = seq.Sequences.read
    write = seq.Sequences.write
    prepare = seq.Sequences.prepare
    refresh = seq.Sequences.refresh
    request = seq.Sequences.request
    submit = seq.Sequences.submit
    review = seq.Sequences.review
    post = seq.Sequences.post
    book = seq.Sequences.book
    approve_post = seq.Sequences.approve_post
    seed = seq.Sequences.seed
    prep, rev, admin = "maker", "checker", "admin"

    @classmethod
    def setUpClass(cls):
        if Path.cwd().resolve() != ROOT or QA.resolve() != QA:
            raise RuntimeError("请从独立仓库根目录运行，验收目录不可重定向")
        QA.mkdir(parents=True, exist_ok=True)
        cls.run_dir = Path(tempfile.mkdtemp(dir=QA, prefix=datetime.now(TZ).strftime("http-%Y%m%d-%H%M%S-")))
        print(cls.run_dir.relative_to(ROOT), flush=True)
        cls.initial, cls.results = hashes(), {}
        cls.addClassCleanup(cls.report)
        tmp = tempfile.TemporaryDirectory(dir=cls.run_dir, prefix="synthetic-")
        cls.work = Path(tmp.name)
        cls.addClassCleanup(tmp.cleanup)
        cls.addClassCleanup(setattr, tempfile, "tempdir", tempfile.tempdir)
        tempfile.tempdir = tmp.name
        for key, value in (("TEMP", tmp.name), ("TMP", tmp.name), ("NO_PROXY", "127.0.0.1")):
            if key in os.environ:
                cls.addClassCleanup(os.environ.__setitem__, key, os.environ[key])
            else:
                cls.addClassCleanup(os.environ.pop, key, None)
            os.environ[key] = value
        # 仅预置组织、角色和空基金。原件、交易、估值、审批和锁账均经 HTTP。
        creds = {name: secrets.token_urlsafe(28) for name in ROLES}
        db = core.connect(cls.work / "workspace.sqlite")
        cls.users, cls.funds = {}, {}
        try:
            core.init(db)
            db.execute("insert into organization values('合成估值 S08')")
            for role, key in creds.items():
                core.account(db, role, key, int(role == "admin"))
                cls.users[role] = dict(core.one(db, "select id,name,admin from users where name=?", role))
            admin = cls.users["admin"]
            cls.foreign = business.admin(db, admin, dict(name="无权基金"), "fund")["id"]
            for test in [*unittest.defaultTestLoader.getTestCaseNames(cls), "peer"]:
                fund = business.admin(db, admin, dict(name=test), "fund")["id"]
                cls.funds[test] = fund
                for user, role in ROLES.items():
                    if role:
                        business.admin(db, admin, dict(uid=cls.users[user]["id"], fund=fund, role=role), "grant")
        finally:
            db.close()
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "TMP", "TEMP", "NO_PROXY") if k in os.environ}
        proc = subprocess.Popen([ROOT / "runtime/python.exe", "-I", "-S", "-B", ROOT / "app/launch.py",
                                 "--headless", "--data", tmp.name], cwd=ROOT, stdout=subprocess.PIPE,
                                env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), encoding="utf8")
        cls.addClassCleanup(cls.stop, proc)
        url = proc.stdout.readline().strip().partition("#")[0].rstrip("/")
        if not re.fullmatch(r"http://127\.0\.0\.1:\d+", url):
            raise RuntimeError("未取得合成库回环服务")
        cls.clients = {}
        for name, key in creds.items():
            client = Client(url)
            try:
                client.post("login", user=name, password=key)
            except Exception:
                raise RuntimeError("合成账号登录失败 " + name) from None
            cls.clients[name] = client

    @staticmethod
    def stop(proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)
        proc.stdout.close()

    @classmethod
    def report(cls):
        end = hashes()
        changed = sorted(k for k in set(cls.initial) | set(end) if cls.initial.get(k) != end.get(k))
        counts = {k: list(cls.results.values()).count(k) for k in ("PASS", "FAIL", "ERROR", "SKIP")}
        save(cls.run_dir / "result.json", dict(time=datetime.now(TZ).isoformat(), counts=counts,
             outcomes=cls.results, changed=changed, files=cls.initial))
        if changed:
            print("运行期间文件变动", changed, flush=True)

    def setUp(self):
        self.f = self.funds[self._testMethodName]
        self.steps = []
        self.rates = {BUY: "7", PART: "7.2", EXIT: "6.8", MID: "7", END: "7"}
        self.addCleanup(self.persist)

    def persist(self):
        result = self._outcome.result
        status = "PASS"
        for group, label in ((result.failures, "FAIL"), (result.errors, "ERROR"), (result.skipped, "SKIP")):
            if any(t is self or getattr(t, "test_case", None) is self for t, _ in group):
                status = label
        self.results[self._testMethodName] = status
        save(self.run_dir / (self._testMethodName + ".json"), dict(status=status, steps=self.steps))

    def keep(self, name, data):
        prefix = "peer-" if self.f == self.funds["peer"] else ""
        file = self.run_dir / (self._testMethodName + "-" + prefix + name + ".xlsx")
        with file.open("xb") as fp:
            fp.write(data)
        self.steps.append(dict(file=file.name, sha256=hashlib.sha256(data).hexdigest()))

    def check(self, label, want, got):
        self.steps.append(dict(check=label, expected=want, actual=got, ok=want == got))
        self.assertEqual(want, got, label)

    def api(self, path, actor="maker", expected=200, **p):
        p.setdefault("fund", self.f)
        step = dict(path=path, actor=actor, expected=expected, ownFund=p["fund"] == self.f)
        step.update({k: p[k] for k in ("action", "book", "day", "month", "number", "accept") if k in p})
        self.steps.append(step)
        try:
            value = self.clients[actor].post(path, **p)
            step["http"] = 200
        except AssertionError as exc:
            _, _, step["http"], step["error"] = exc.args[0]
            value = None
        self.assertIn(step["http"], expected if isinstance(expected, tuple) else (expected,), step)
        if isinstance(value, dict):
            if path == "mark_state":
                step.update(rows=value.get("rows"), history=value.get("history"), issues=value.get("issues"),
                            certificates=[[c["number"], c["status"], c["current"]] for c in value.get("certificates", [])])
            if path in ("mark_preview", "mark_submit", "reverse", "decision", "je_preview", "post"):
                data = value.get("payload", value)
                step.update({k: data[k] for k in ("amount", "noEntry", "seq", "debit", "credit") if k in data})
            if path == "ledger":
                step.update({k: value[k] for k in ("blocked", "warnings", "hardStops", "cutoff", "accounts",
                                                  "postedCount", "debit", "credit") if k in value})
        return value

    def buy(self, trades=None, *, legacy=False):
        self.seed()
        trades = trades or [PURCHASE]
        self.prepare(trades, legacy=legacy)
        return self.book(*(trade[0] for trade in trades))

    def add_sales(self, trades=SALES):
        snap = self.read()
        s = snap["stores"]
        raw = seq.xlsx([[k, kind, day, day, q, gross / q, gross, 0, gross, "008", ticker, "US",
                         "USD", seq.BANK, seq.PROJECT, 1] for k, kind, day, q, gross, ticker in trades])
        self.keep("jan-source", raw)
        digest = hashlib.sha256(raw).hexdigest()
        s["sources"].append(dict(id=digest, sha256=digest, name="S08-January.xlsx", size=len(raw),
                                 content_b64=base64.b64encode(raw).decode("ascii")))
        wb = load_workbook(BytesIO(raw), read_only=True, data_only=True)
        try:
            header, *table = wb["Trades"].values
        finally:
            wb.close()
        idx = max(m["id"] for m in s["meta"])
        count = sum(m["key"] == "inv.event" for m in s["meta"])
        for i, row in enumerate(table, 1):
            k, kind, day, settle, qty, price, gross, fee, local, broker, ticker, _, ccy, bank, proj, rate = row
            event = dict(key=k, tradeId=k, kind=kind, date=day, settleDate=settle, qty=qty, price=price, gross=gross,
                         fee=fee, sourceLocal=local, rate=rate, asset=ccy+"|"+ticker, ccy=ccy, project=proj, bank=bank,
                         brokerAccount=broker, order=count+i, source_row=i+1, sheet_name="Trades", source_id=digest,
                         raw=dict(zip(header, row)))
            s["meta"].append(dict(id=idx+i, book_id="a", key="inv.event", source_id=digest, value=event))
        scope = dict(book_id="a", kind="month", start=JAN+"-01", end=NEXT, categories=["investment"])
        if "period_kind" not in s["books"][0]:
            scope.update(kind="quarter", end="2027-03-31")
        self.write(snap, scope=dict(scope, mode="append"))
        snap = self.read()
        scope["mode"] = "generate"
        calc = je_guard.replay_accounting(snap, {}, dict(type="posting", scope=scope, books=["a"]))
        self.check("次月按原件顺序制证", [t[0] for t in trades], [x["value"]["key"] for x in calc["invest"]])
        snap["stores"]["meta"].extend(calc["invest"])
        self.write(snap, scope=scope)
        self.refresh()
        original = self.api("je_workspace", self.rev, action="source", id=digest)
        self.assertEqual(raw, base64.b64decode(original["content_b64"], validate=True))
        self.jan_source = digest

    def gl(self, day=END, precheck=False):
        view = self.api("ledger", self.rev, month=day[:7], precheck=precheck)
        self.assertEqual(view["debit"], view["credit"])
        self.assertEqual(0, sum(r["closing"] for r in view["accounts"]))
        for r in view["accounts"]:
            self.assertEqual(r["opening"] + r["debit"] - r["credit"], r["closing"])
        return view

    def balances(self, day, cost_cents, adjustment, *, cash=None):
        view = self.gl(day)
        b = {r["name"]: r["closing"] for r in view["accounts"]}
        self.check(day + " 成本、调整、损益（借正贷负）", [cost_cents, adjustment, -adjustment],
                   [b.get(k, 0) for k in (COST, ADJ, FAIR)])
        if cash is not None:
            self.check("现金", cash, b[CASH])
        return view


    def test_00_je_source_and_cost_control(self):
        buy, = self.buy()
        v = buy["payload"]
        self.check("购入 USD 分、人民币分、现金", [10000, 70000, -70000],
                   [net(v["lines"], COST, "usd_cents"), net(v["lines"], COST), net(v["lines"], CASH)])
        self.check("购入原件", [self.source, 2], [v["je"]["sourceRows"][0][k] for k in ("source_id", "source_row")])
        self.add_sales()
        self.book("PART-A", "EXIT-A")
        self.balances(NEXT, 0, 0, cash=209440)
        self.check("未估值直接处置仅结转历史成本", [-28000, -42000],
                   [net(e["lines"], COST) for e in self.gl(NEXT)["entries"]])


    def state(self, day=END, actor="maker", book="a", **kw):
        return self.api("mark_state", actor, day=day, book=book, **kw)

    def position(self, day, qty, usd_cents, cny_cents, adj, asset=A, book="a"):
        s = self.state(day, self.rev, book)
        row = next(r for r in s["rows"] if r["asset"] == asset)
        self.check(day+" "+asset+" 数量、美元分、人民币分、调整、账面",
                   [str(qty), usd_cents, cny_cents, adj, cny_cents + adj, COST, "1211000", "USD"],
                   [row[k] for k in ("quantity", "usd", "cny", "adjustment", "carrying", "account", "code", "currency")])
        self.assertTrue(row["name"] and row["key"])
        return s

    def payload(self, quotes, number="FV-01", day=END, book="a", source=SOURCE):
        s = self.state(day, book=book)
        self.assertFalse(s["issues"], s["issues"])
        self.assertCountEqual(quotes, [r["asset"] for r in s["rows"]])
        return dict(book=book, day=day, number=number, source=source, signature=s["signature"],
                    rows=[dict(key=r["key"], **quotes[r["asset"]]) for r in s["rows"]])

    def trial(self, p, targets, changes):
        view = self.api("mark_preview", **p)
        ref = view["security"]
        self.assertTrue(view["signature"] and view["memo"])
        self.assertIs(view["noEntry"], not any(changes.values()))
        self.assertEqual(view["day"], p["day"])
        self.assertEqual({k: ref[k] for k in ("day", "number", "book", "signature", "source")},
                         {k: p[k] for k in ("day", "number", "book", "signature", "source")})
        self.check("估值目标与差额", {k: [v, changes[k]] for k, v in targets.items()},
                   {r["asset"]: [r["target"], r["delta"]] for r in ref["rows"]})
        self.check("逐证券借贷分录", mark_lines(changes), signed_rows(view["lines"]))
        self.check("审批金额为借方合计", sum(abs(x) for x in changes.values()), view["amount"])
        for r in ref["rows"]:
            self.assertTrue(all(type(r[k]) is int for k in ("usd", "cny", "adjustment", "carrying", "target", "delta")))
            self.assertEqual(r["target"], r["carrying"]+r["delta"])
            q = next(x for x in p["rows"] if r["key"] == x["key"])
            for k in ("method", "value", "rate", "reason"):
                self.assertEqual(q.get(k, ""), r[k])
        return dict(p, previewSignature=view["signature"]), view

    def mark(self, quote, target, change, number="FV-01", day=END, book="a"):
        p, preview = self.trial(self.payload({A: quote}, number, day, book), {A: target}, {A: change})
        item = self.api("mark_submit", **p)
        self.assertEqual(preview, item["payload"])
        self.approve_post(item)
        return item

    def excel(self, p, name, preview=None):
        raw = self.api("mark_excel", self.rev, **p)
        self.keep(name, raw)
        wb = load_workbook(BytesIO(raw), read_only=True, data_only=False)
        try:
            data = {s.title: list(s.values) for s in wb}
            self.assertFalse(any(c.data_type == "f" for sh in wb for row in sh for c in row))
        finally:
            wb.close()
        headers, *table = data["Valuation"]
        vals = [dict(zip(headers, row)) for row in table]
        meta = dict(data["Evidence"])
        self.assertEqual(meta["signature"], p["signature"])
        self.assertEqual(meta["day"], p["day"])
        if preview:
            self.check("试算 Excel 签名与依据", [preview["signature"], p["source"], p["number"]],
                       [meta[k] for k in ("Trial SHA-256", "source", "number")])
            cols, *entries = data["Entries"]
            self.check("试算 Excel 分录", signed_rows(preview["lines"]), signed_rows([dict(zip(cols, x)) for x in entries]))
            for r in preview["security"]["rows"]:
                self.assertIn({k: None if r[k] == "" else r[k] for k in headers}, vals)
        else:
            self.assertNotIn("Entries", data)
        return vals

    def financial(self, day=END):
        r = self.api("financials", self.rev, month=day[:7])
        self.steps[-1].update(blockers=r["blockers"], income=r["income"], checks=r.get("securityReviews", []))
        self.assertEqual(0, r["balance"]["diff"])
        self.assertEqual(0, r["income"]["diff"])
        return r

    def test_01_usd_excel_ledger_nav(self):
        self.buy()
        s = self.position(END, 10, 10000, 70000, 0)
        raw = {k: s[k] for k in ("book", "day", "signature")}
        row, = self.excel(raw, "balance")
        self.check("余额底稿", [A, "10", 10000, 70000, 0, 70000],
                   [row[k] for k in ("asset", "quantity", "usd", "cny", "adjustment", "carrying")])
        p, preview = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        self.excel(p, "trial", preview)
        item = self.api("mark_submit", **p)
        self.assertEqual(preview, item["payload"])
        pending = next(a for a in self.api("state", self.rev)["items"] if a["id"] == item["id"])
        self.assertEqual(preview["security"], pending["payload"]["security"])
        self.api("mark_submit", expected=409, **p)
        self.balances(END, 70000, 0)
        self.api("decision", self.prep, 403, accept=True, **rec(item))
        approved = self.api("decision", self.rev, accept=True, **rec(item))
        self.balances(END, 70000, 0)
        self.api("post", self.rev, **rec(approved))
        self.api("post", self.rev, 409, **rec(approved))
        self.api("mark_submit", expected=409, **p)
        view = self.balances(END, 70000, 16400, cash=130000)
        entry = view["entries"][-1]
        self.check("过账经办、复核、序号", ["maker", "checker", 3], [entry[k] for k in ("maker", "reviewer", "seq")])
        self.assertEqual(preview["lines"], entry["lines"])
        self.assertEqual(preview["security"]["source"], entry["security"]["source"])
        saved = next(a for a in self.api("state", self.rev)["items"] if a["id"] == item["id"])
        self.assertEqual(preview["security"], saved["payload"]["security"])
        posted = self.position(END, 10, 10000, 70000, 16400)
        self.assertNotEqual(posted["signature"], s["signature"])
        self.assertTrue(posted["history"][0]["posted"])
        self.assertFalse(posted["history"][0]["reversed"])
        f = self.financial()
        self.check("净值和当期损益不重复叠加公允价值", [216400, 16400, 0, 16400, 0],
                   [f["balance"]["bookNet"], f["income"]["result"], f["income"]["valuationChange"],
                    f["income"]["net"], f["balance"]["unrealized"]])
        self.assertEqual("approved", f["securityReviews"][0]["status"])

    def sale(self, item, idx, release_cents, historical, gain, fx, proceeds):
        v = item["payload"]
        lines = v["lines"]
        self.check("卖出 "+str(idx)+" 成本、已实现收益、汇兑、现金、估值调整、估值损益",
                   [-historical, -gain, -fx, proceeds, -release_cents, release_cents],
                   [net(lines, k) for k in (COST, GAIN, FX, CASH, ADJ, FAIR)])
        self.check("卖出估值逐行转销", mark_lines({A: -release_cents}),
                   signed_rows([l for l in lines if l["account"] in (ADJ, FAIR)]))
        self.assertEqual(v["amount"], sum(l["amount_cents"] for l in lines if l["dr_cr"] == "D"))
        self.assertEqual(0, sum(l["amount_cents"]*(1 if l["dr_cr"] == "D" else -1) for l in lines))
        self.check("卖出来源", [self.jan_source, idx+1],
                   [v["je"]["sourceRows"][0][k] for k in ("source_id", "source_row")])

    def dispose(self, sign):
        buy, = self.buy()
        mark = self.mark(usd() if sign > 0 else cny("536.00"), 70000+sign*16400, sign*16400)
        self.add_sales()
        first, = self.book("PART-A")
        self.sale(first, 1, sign*6560, 28000, 5760, 800, 34560)
        view = self.balances(NEXT, 42000, sign*9840, cash=164560)
        self.assertEqual(first["payload"]["lines"], view["entries"][0]["lines"])
        self.position(PART, 6, 6000, 42000, sign*9840)
        last, = self.book("EXIT-A")
        self.sale(last, 2, sign*9840, 42000, 4080, -1200, 44880)
        view = self.balances(NEXT, 0, 0, cash=209440)
        self.assertEqual(last["payload"]["lines"], view["entries"][1]["lines"])
        self.assertFalse(self.state(NEXT)["rows"])
        self.position(END, 10, 10000, 70000, sign*16400)
        r = self.financial(NEXT)
        self.check("清仓月起止净值、损益", [200000+sign*16400, 209440, 9440-sign*16400],
                   [r["income"][k] for k in ("opening", "closing", "net")])
        self.assertFalse(r.get("securityReviews"))
        return buy, mark, first, last

    def test_02_usd_partial_and_exit(self):
        self.dispose(1)

    def test_03_cny_impairment_and_exit(self):
        self.dispose(-1)


    def reverse(self, item, number, day=None, expected=200, actor="maker"):
        return self.api("reverse", actor, expected, number=number, original=item["id"],
                        day=day or item["payload"]["day"], memo="合成整笔回转")

    def undo(self, item, number):
        undo = self.reverse(item, number)
        original = item["payload"]
        ref = "security" if "security" in original else "je"
        self.assertEqual(original[ref], undo["payload"]["reverse_"+ref])
        self.check("等额逐行反向 "+number,
                   [dict(l, dr_cr="D" if l["dr_cr"] == "C" else "C") for l in original["lines"]],
                   undo["payload"]["lines"])
        self.approve_post(undo)
        self.reverse(item, number+"-DUP", expected=409)
        return undo

    def test_04_reversal_order_and_evidence(self):
        buy, mark, first, last = self.dispose(1)
        before = self.gl(NEXT)["signature"]
        for i, parent in enumerate((buy, mark, first)):
            self.reverse(parent, "R-WRONG-"+str(i), expected=409)
        self.reverse(mark, "R-LATE", NEXT, 409)
        pending = self.reverse(last, "R-PENDING")
        self.reverse(first, "R-WAIT", expected=409)
        self.api("void", **rec(pending), note="合成撤回")
        self.reverse(first, "R-VOID", expected=409)
        self.assertEqual(before, self.gl(NEXT)["signature"])
        self.undo(last, "R-EXIT")
        self.balances(NEXT, 42000, 9840)
        self.position(NEXT, 6, 6000, 42000, 9840)
        self.reverse(mark, "R-BEFORE-PART", expected=409)
        self.undo(first, "R-PART")
        self.position(NEXT, 10, 10000, 70000, 16400)
        self.reverse(buy, "R-BEFORE-MARK", expected=409)
        self.undo(mark, "R-MARK")
        s = self.position(END, 10, 10000, 70000, 0)
        self.assertTrue(s["history"][0]["reversed"])
        self.undo(buy, "R-BUY")
        self.assertFalse(self.state(NEXT)["rows"])
        self.balances(NEXT, 0, 0, cash=200000)

    def duty(self, actor="delegate", role="review", scope="ledger", limit=""):
        today = datetime.now(TZ).date()
        d = self.api("duty_grant", self.admin, uid=self.users[actor]["id"], role=role, scope=scope, limit=limit,
                     start=today.isoformat(), end=(today+timedelta(days=1)).isoformat(), reason="合成多岗测试")["id"]
        self.assertEqual(d, self.api("switch_duty", actor, id=d)["duty"])
        return d

    def sign_request(self, p):
        sent = self.api("mark_submit", **p)
        self.assertIs(sent["noEntry"], True)
        cert = next(x for x in self.state(p["day"], self.rev, p["book"])["certificates"] if x["id"] == sent["id"])
        self.assertTrue(cert["current"] and cert["status"] == "pending")
        self.assertEqual(p["number"], cert["number"])
        self.assertEqual(p["source"], cert["security"]["source"])
        return dict(id=cert["id"], signature=cert["signature"], accept=True, note="")

    def certify(self, day=END, number="COST", book="a", quote=None, target=70000):
        p, _ = self.trial(self.payload({A: quote or cost()}, number, day, book), {A: target}, {A: 0})
        decision = self.sign_request(p)
        self.api("mark_decide", self.rev, **decision)
        return decision

    def test_05_no_entry_return_resubmit_race(self):
        self.buy()
        before = self.gl()["signature"]
        p, _ = self.trial(self.payload({A: cost()}), {A: 70000}, {A: 0})
        d = self.sign_request(p)
        self.api("mark_submit", expected=409, **p)
        self.api("mark_decide", "maker", 403, **d)
        self.api("mark_decide", "reader", 403, **d)
        self.api("mark_decide", "ir", 403, **d)
        self.api("mark_decide", self.rev, 404, fund=self.funds["peer"], **d)
        self.api("mark_decide", self.rev, 409, **dict(d, signature="0"*64))
        self.api("mark_decide", self.rev, 409, **dict(d, accept="true"))
        self.api("mark_decide", self.rev, 422, **dict(d, accept=False))
        own = self.duty("maker")
        self.api("mark_decide", "maker", 403, asDuty=own, **d)
        self.api("switch_duty", "maker", id="")
        self.api("mark_decide", self.rev, **dict(d, accept=False, note="请补充行情"))
        self.api("mark_decide", self.rev, 409, **d)
        self.api("mark_submit", expected=409, **p)
        old = self.state()["certificates"][0]
        self.check("退回保留依据", ["returned", "请补充行情", "checker"], [old[k] for k in ("status", "note", "checker")])
        p2, _ = self.trial(self.payload({A: cny("700")}, "CNY-SAME"), {A: 70000}, {A: 0})
        d2 = self.sign_request(p2)
        gate = Barrier(2)

        def decide(actor):
            gate.wait(timeout=10)
            return bool(self.api("mark_decide", actor, (200, 409), **d2))

        with ThreadPoolExecutor(max_workers=2) as pool:
            accepted = list(pool.map(decide, ("checker", "second")))
        self.check("并发签核仅成功一次", 1, sum(accepted))
        self.api("mark_submit", expected=409, **p2)
        s = self.state()
        self.assertCountEqual(["returned", "approved"], [c["status"] for c in s["certificates"]])
        self.assertFalse(s["history"])
        reader = self.state(actor="reader")
        self.assertFalse(reader.get("rows") or reader.get("certificates"))
        self.assertNotIn(d2["signature"], json.dumps(reader))
        self.check("零差额总账摘要不变", before, self.gl()["signature"])

    def test_06_permissions_mapping_limits(self):
        self.seed()
        self.prepare([PURCHASE])
        for name in (ADJ, FAIR):
            req = self.request(["BUY-A"])
            req["mapping"]["1211000"] = name
            self.api("je_preview", expected=409, **req)
            self.api("manual", expected=409, day=END, number="FORGE", memo="合成重复调整",
                     lines=[dict(side="D", account=name, amount="164"), dict(side="C", account=CASH, amount="164")])
        self.book("BUY-A")
        p, _ = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        for role in ("ir", "reader", "admin", "checker"):
            self.api("mark_preview", role, 403, **{k: v for k, v in p.items() if k != "previewSignature"})
            self.api("mark_submit", role, 403, **p)
            if role != "checker":
                self.api("mark_excel", role, 403, **p)
            if role in ("admin", "ir"):
                self.api("mark_state", role, 403, book="a", day=END)
        for path in ("mark_state", "mark_preview", "mark_submit", "mark_excel"):
            self.api(path, self.prep, 403, fund=self.foreign, **p)
        scoped = self.duty("reader", scope="reporting")
        self.api("mark_state", "reader", 403, book="a", day=END, asDuty=scoped)
        self.api("switch_duty", "reader", id="")
        item = self.api("mark_submit", **p)
        self.api("decision", self.rev, 404, fund=self.funds["peer"], accept=True, **rec(item))
        self.api("void", "other", 403, note="其他经办不得撤销", **rec(item))
        own = self.duty("maker")
        self.api("decision", "maker", 403, asDuty=own, accept=True, **rec(item))
        self.api("switch_duty", "maker", id="")
        duty = self.duty(limit="163.99")
        self.api("decision", "delegate", 403, asDuty=duty, accept=True, **rec(item))
        approved = self.api("decision", self.rev, accept=True, **rec(item))
        self.api("post", "delegate", 403, asDuty=duty, **rec(approved))
        self.api("post", "maker", 403, **rec(approved))
        self.balances(END, 70000, 0)
        self.api("duty_revoke", self.admin, id=duty, reason="测试撤权")
        self.api("post", "delegate", 403, asDuty=duty, **rec(approved))
        self.api("post", self.rev, **rec(approved))
        self.balances(END, 70000, 16400)
        r = self.state(actor="reader")
        self.assertFalse(r.get("rows") or r.get("certificates") or r.get("signature"))
        self.assertEqual(["FV-01"], [h["number"] for h in r["history"]])
        for path, params in (("state", {}), ("ledger", dict(month=DEC)), ("financials", dict(month=DEC)),
                             ("mark_state", dict(day=END, book="a"))):
            view = self.api(path, "reader", **params)
            rendered = json.dumps(view, ensure_ascii=False)
            for token in (SOURCE, p["signature"], p["previewSignature"], p["rows"][0]["key"]):
                self.assertNotIn(token, rendered, path)
            if path == "financials":
                for review in view.get("securityReviews", []):
                    self.assertFalse({"signature", "version"} & review.keys())
                    self.assertFalse(any("key" in row for row in review.get("positions", [])))
        for role in ("checker", "reader", "ir", "admin"):
            self.reverse(item, "DENIED", expected=403, actor=role)

    def test_07_multiple_positions_net_zero_is_not_no_entry(self):
        self.buy([PURCHASE, SECOND])
        p = self.payload({A: cny("720"), B: cny("330")})
        for rows in (p["rows"][:1], [p["rows"][0]]*2, [*p["rows"], p["rows"][0]]):
            self.api("mark_preview", expected=BAD, **dict(p, rows=rows))
        p["rows"].reverse()
        req, v = self.trial(p, {A: 72000, B: 33000}, {A: 2000, B: -2000})
        self.assertEqual(4, len(v["lines"]))
        item = self.api("mark_submit", **req)
        d = self.duty(limit="39.99")
        self.api("decision", "delegate", 403, accept=True, asDuty=d, **rec(item))
        eq = self.duty("reader", limit="40")
        approved = self.api("decision", "reader", accept=True, asDuty=eq, **rec(item))
        self.api("post", "reader", asDuty=eq, **rec(approved))
        self.position(END, 10, 10000, 70000, 2000)
        self.position(END, 5, 5000, 35000, -2000, B)
        self.add_sales()
        sale, last = self.book("EXIT-A", "PART-A")
        self.sale(sale, 1, 800, 28000, 5760, 800, 34560)
        self.sale(last, 2, 1200, 42000, 4080, -1200, 44880)
        self.position(NEXT, 5, 5000, 35000, -2000, B)
        self.balances(NEXT, 35000, -2000)


    def seal(self, book="a", cutoff=END):
        snap = self.read()
        checks = {k: dict(status="na", count=0) for k in CHECKS}
        events = [m for m in snap["stores"]["meta"] if m["book_id"] == book and m["key"] == "inv.event"
                  and m["value"]["date"] <= cutoff]
        for key in ("investment_flows", "investment_vouchers", "investment_reports"):
            checks[key] = dict(status="pass", count=1 if key == "investment_reports" else len(events))
        lock = dict(book_id=book, expected_rev=snap["_rev"], cutoff=cutoff, checks=checks)
        self.api("je_workspace", expected=403, action="lock", value=lock)
        self.api("je_workspace", self.rev, action="lock", value=lock)
        self.assertEqual(cutoff, self.read()["_book_locks"][book]["cutoff"])

    def close_args(self, day=END):
        g = self.gl(day, True)
        self.assertFalse(g["blocked"], g["blocked"])
        return dict(month=day[:7], signature=g["signature"], precheck=g["precheck"], acceptWarnings=True), g

    def test_08_unenabled_warning_and_report_block(self):
        self.buy(legacy=True)
        self.seal()
        r = self.financial()
        issue, = r["securityReviews"]
        self.assertFalse(issue["required"])
        self.assertEqual("missing", issue["status"])
        self.assertTrue(issue["issue"] and issue["issue"] in r["blockers"])
        p, g = self.close_args()
        self.assertIn(issue["issue"], g["warnings"])
        self.assertFalse(g["hardStops"])
        self.api("close", self.rev, 409, **dict(p, acceptWarnings=False))
        self.api("close", self.rev, **p)
        self.assertEqual(END, self.gl()["cutoff"])
        final = self.financial()
        self.assertIn(issue["issue"], final["blockers"])
        self.api("financial_submit", expected=409, month=DEC, signature=final["signature"])
        self.assertIn("证券估值", self.steps[-1]["error"])

    def test_09_activated_close_no_change_and_stale_precheck(self):
        self.buy(legacy=True)
        self.seal()
        self.mark(usd(), 86400, 16400, day=MID)
        r = self.financial()
        chk, = r["securityReviews"]
        self.check("已启用，月中估值不足以锁账", [True, "missing"], [chk["required"], chk["status"]])
        old, g = self.close_args()
        self.assertIn(chk["issue"], g["hardStops"])
        self.api("close", self.rev, 409, **old)
        p, _ = self.trial(self.payload({A: cny("864")}, "END-SAME"), {A: 86400}, {A: 0})
        d = self.sign_request(p)
        pending, g = self.close_args()
        self.assertIn(chk["issue"], g["hardStops"])
        self.api("close", self.rev, 409, **pending)
        self.api("mark_decide", self.rev, **d)
        current, g = self.close_args()
        self.assertEqual(old["signature"], current["signature"])
        self.assertNotEqual(old["precheck"], current["precheck"])
        self.assertFalse(g["hardStops"])
        self.api("close", self.rev, 409, **old)
        self.api("close", self.prep, 403, **current)
        self.api("close", self.rev, **current)
        self.api("mark_submit", expected=409, **p)
        self.api("mark_decide", self.rev, 409, **d)
        self.assertTrue(self.state()["issues"])
        self.assertEqual(END, self.gl()["cutoff"])
        jan, g = self.close_args(NEXT)
        self.assertTrue(any("证券估值" in msg for msg in g["hardStops"]))
        self.api("close", self.rev, 409, **jan)
        self.mark(cost(), 70000, -16400, number="JAN-AT-COST", day=NEXT)
        self.balances(NEXT, 70000, 0)
        self.api("close", self.rev, **self.close_args(NEXT)[0])
        self.assertEqual(NEXT, self.gl(NEXT)["cutoff"])
        self.assertEqual(current["signature"], self.gl()["signature"])

    def test_10_close_mark_then_sell_in_next_month(self):
        self.buy(legacy=True)
        self.seal()
        item = self.mark(usd(), 86400, 16400)
        args, gl = self.close_args()
        self.assertFalse(gl["hardStops"])
        self.api("close", self.rev, **args)
        self.reverse(item, "R-LOCKED", expected=409)
        self.reverse(item, "R-LATER", PART, 409)
        self.add_sales()
        part, last = self.book("EXIT-A", "PART-A")
        self.sale(part, 1, 6560, 28000, 5760, 800, 34560)
        self.sale(last, 2, 9840, 42000, 4080, -1200, 44880)
        self.seal(cutoff=NEXT)
        self.balances(NEXT, 0, 0)
        self.assertFalse(self.financial(NEXT).get("securityReviews"))
        jan, gl = self.close_args(NEXT)
        self.assertFalse(gl["hardStops"])
        self.api("close", self.rev, **jan)
        self.assertEqual(args["signature"], self.gl()["signature"])
        self.assertEqual(NEXT, self.gl(NEXT)["cutoff"])

    def test_11_inputs_rate_rounding_and_signature(self):
        self.buy()
        p = self.payload({A: usd("100.00", "7.00005000")}, "X"*40, source="合"*160)
        k = p["rows"][0]["key"]
        invalid = [dict(method=""), dict(method="cost"), dict(cost(), value="1"), dict(cost(), rate="7"),
                   cny("0"), cny("-1"), cny("100.123"), cny("1e3"), dict(cny("700"), rate="7"),
                   usd(rate="0"), usd(rate="-1"), usd(rate="7.000000001"), usd(rate=""), usd(value="0"),
                   usd(reason="根"*161), dict(usd(), target=1), dict(usd(), key="cross-book"), usd(value=120)]
        for idx, row in enumerate(invalid):
            with self.subTest(invalid=idx):
                self.api("mark_preview", expected=BAD, **dict(p, rows=[dict({"key": k}, **row)]))
        for field in (dict(number="X"*41), dict(number=" "), dict(source=" "), dict(source="据"*161),
                      dict(rows=[]), dict(signature="0"*64)):
            with self.subTest(fields=list(field)):
                self.api("mark_preview", expected=BAD, **dict(p, **field))
        req, _ = self.trial(p, {A: 70001}, {A: 1})
        for field in (dict(number="CHANGED"), dict(source="改依据"), dict(rows=[dict(key=k, **usd())]),
                      dict(signature="f"*64), dict(previewSignature="e"*64)):
            with self.subTest(tamper=list(field)):
                self.api("mark_submit", expected=409, **dict(req, **field))
                self.api("mark_excel", expected=409, **dict(req, **field))
        self.api("mark_submit", expected=409, **p)
        self.mark(cny("0", "合成终止上市"), 0, -70000, number="WRITE-OFF", day=MID)
        self.balances(MID, 70000, -70000)
        self.api("mark_submit", expected=409, **req)
        self.api("mark_excel", expected=409, **req)
        self.mark(cost(), 70000, 70000, number="AT-COST")
        self.position(END, 10, 10000, 70000, 0)


    def half(self, sign):
        self.buy()
        self.mark(cny("700.03" if sign == 1 else "699.97"), 70000+sign*3, sign*3)
        self.add_sales([("HALF", "SELL", PART, 5, 60, "A"), ("REST", "SELL", EXIT, 5, 55, "A")])
        first, last = self.book("REST", "HALF")
        self.assertEqual(sign*2, release(sign*3, 5, 10))
        self.sale(first, 1, sign*2, 35000, 7200, 1000, 43200)
        self.sale(last, 2, sign, 35000, 3400, -1000, 37400)
        self.position(PART, 5, 5000, 35000, sign)
        self.balances(NEXT, 0, 0, cash=210600)

    def test_12_half_cent_gain(self):
        self.half(1)

    def test_13_half_cent_loss(self):
        self.half(-1)

    def test_14_quantity_vs_rounded_usd_cost(self):
        self.buy([("ODD", "BUY", BUY, 10, 100.01, "A")])
        self.mark(cny("864.07"), 86407, 16400)
        self.add_sales()
        first, = self.book("PART-A")
        lines = first["payload"]["lines"]
        self.check("按股数 4/10 转销，按美元分 4000/10001 将相差一分", [4000, 6560, 6559],
                   [-net(lines, COST, "usd_cents"), -net(lines, ADJ), release(16400, 4000, 10001)])
        self.position(PART, 6, 6001, 42007, 9840)
        last, = self.book("EXIT-A")
        self.assertEqual(-9840, net(last["payload"]["lines"], ADJ))
        self.balances(NEXT, 0, 0, cash=209433)

    def test_15_stale_evidence_before_review_and_posting(self):
        self.buy()
        p, _ = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        pending = self.api("mark_submit", **p)
        approved = self.api("decision", self.rev, accept=True, **rec(pending))
        self.add_sales()
        self.api("post", self.rev, 409, **rec(approved))
        self.api("mark_excel", expected=409, **p)
        self.api("mark_submit", expected=409, **p)
        self.balances(END, 70000, 0)
        returned = self.api("journal_return", self.rev, **rec(approved), note="更新底稿后重新试算")
        self.api("void", **rec(returned), note="合成重算")
        fresh = self.mark(usd(), 86400, 16400, "NEW")
        self.assertNotEqual(fresh["payload"]["security"]["signature"], p["signature"])
        self.balances(END, 70000, 16400)

    def test_16_intermediate_cost_and_revaluation_undo(self):
        buy, = self.buy()
        first = self.mark(usd(), 86400, 16400, "MID", MID)
        second = self.mark(cny("665"), 66500, -19900, "END", END)
        self.balances(END, 70000, -3500)
        self.reverse(first, "R-FIRST", expected=409)
        self.reverse(buy, "R-BUY", expected=409)
        self.undo(second, "R-END")
        self.position(END, 10, 10000, 70000, 16400)
        self.undo(first, "R-MID")
        self.position(END, 10, 10000, 70000, 0)
        self.undo(buy, "R-ORIGINAL")
        self.balances(END, 0, 0, cash=200000)


    def another_book(self):
        s = self.read()
        st = s["stores"]
        st["books"].append(dict(id="b", name="S08-乙", created_at="2026-11-01T00:00:00Z"))
        st["coa"].extend(dict(id=100+i, book_id="b", entity="S08-乙", code=k, name=v)
                         for i, (k, v) in enumerate(seq.CHART.items()))
        self.write(s)
        s = self.read()
        st = s["stores"]
        # 与甲使用同套 0092 默认质量规则，分配新的主体和规则 ID。
        rules = [dict(r, id=500+i, book_id="b") for i, r in enumerate(st["quality_rules"]) if r["book_id"] == "a"]
        st["quality_rules"].extend(rules)
        next(b for b in st["books"] if b["id"] == "b")["quality_initialized"] = True
        st["bank_accounts"].append(dict(st["bank_accounts"][0], id=122, book_id="b", entity="S08-乙"))
        asset = deepcopy(next(r for r in st["meta"] if r["key"] == "inv.asset"))
        event = deepcopy(next(r for r in st["meta"] if r["key"] == "inv.event"))
        idx = max(r["id"] for r in st["meta"])
        asset.update(id=idx+1, book_id="b")
        event.update(id=idx+2, book_id="b")
        name = "BOOK-B-BUY"
        row = [name, "BUY", BUY, BUY, 10, 10, 100, 0, 100, "008", "A", "US", "USD", seq.BANK, seq.PROJECT, 1]
        raw = seq.xlsx([row])
        self.keep("b-source", raw)
        h = hashlib.sha256(raw).hexdigest()
        st["sources"].append(dict(id=h, sha256=h, name="S08-B.xlsx", size=len(raw),
                                  content_b64=base64.b64encode(raw).decode("ascii")))
        event["source_id"] = h
        event["value"].update(key=name, tradeId=name, source_id=h, raw=dict(zip(seq.HEADER, row)))
        st["meta"].extend([asset, event])
        self.write(s)
        snap = self.read()
        scope = dict(book_id="b", kind="quarter", start="2026-10-01", end=END, categories=["investment"], mode="generate")
        run = je_guard.replay_accounting(snap, {}, dict(type="posting", scope=scope, books=["b"]))
        self.steps.append(dict(replayReason=run.get("reason")))
        self.check("乙主体独立生成", [name], [m["value"]["key"] for m in run["invest"]])
        snap["stores"]["meta"].extend(run["invest"])
        self.write(snap, scope=scope)
        self.refresh()
        self.book(name)

    def test_17_two_books_must_each_confirm(self):
        self.buy(legacy=True)
        self.another_book()
        self.seal("a")
        self.seal("b")
        self.mark(usd(), 86400, 16400, "A-MID", MID)
        self.certify(MID, "B-MID", "b")
        self.position(END, 10, 10000, 70000, 16400)
        self.position(END, 10, 10000, 70000, 0, book="b")
        self.check("两个主体均缺期末估值", 2, len(self.close_args()[1]["hardStops"]))
        self.certify(END, "A-END", "a", cny("864"), 86400)
        p, g = self.close_args()
        self.assertEqual(1, len(g["hardStops"]))
        self.assertIn("S08-乙", g["hardStops"][0])
        self.api("close", self.rev, 409, **p)
        self.certify(END, "B-END", "b")
        current, g = self.close_args()
        self.assertFalse(g["hardStops"])
        self.api("close", self.rev, **current)
        self.assertEqual(END, self.balances(END, 140000, 16400)["cutoff"])


    def test_18_same_day_sales_reverse_sequence(self):
        buy, = self.buy()
        mark = self.mark(usd(), 86400, 16400)
        self.add_sales([SALES[0], ("EXIT-A", "SELL", PART, 6, 66, "A")])
        first, last = self.book("EXIT-A", "PART-A")
        self.reverse(first, "PARENT", expected=409)
        self.undo(last, "R-LAST")
        self.balances(NEXT, 42000, 9840)
        self.undo(first, "R-FIRST")
        self.balances(NEXT, 70000, 16400)
        self.undo(mark, "R-MARK")
        self.balances(NEXT, 70000, 0)
        self.approve_post(self.reverse(buy, "R-BUY", PART))
        self.balances(NEXT, 0, 0, cash=200000)

    def test_19_later_reversal_cannot_clear_past_dependency(self):
        buy, = self.buy()
        mark = self.mark(usd(), 86400, 16400)
        self.add_sales()
        first, last = self.book("PART-A", "EXIT-A")
        self.approve_post(self.reverse(last, "R-LAST-LATER", NEXT))
        self.reverse(first, "R-EARLIER", PART, 409)
        self.reverse(mark, "R-TOO-EARLY", END, 409)
        self.reverse(buy, "R-EARLY-BUY", BUY, 409)
        self.assertFalse(self.state(EXIT)["rows"])
        self.position(NEXT, 6, 6000, 42000, 9840)
        self.approve_post(self.reverse(first, "R-FIRST-LATER", NEXT))
        self.position(NEXT, 10, 10000, 70000, 16400)
        self.reverse(mark, "R-BACKDATE", END, 409)
        self.balances(NEXT, 70000, 16400, cash=130000)

    def test_20_unposted_then_disposal_signature_change(self):
        self.seed()
        self.prepare([PURCHASE])
        pending = self.submit("BUY-A")
        for stage in ("待审", "已审未过账"):
            state = self.state()
            self.assertTrue(state["issues"], stage)
            self.assertFalse(state["rows"], stage)
            if stage == "待审":
                pending = self.review(pending)
        self.post(pending)
        self.add_sales()
        choice = self.request(["PART-A"])
        old = self.api("je_preview", **choice)
        self.assertEqual(0, net(old["rows"][0]["lines"], ADJ))
        p, _ = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        mark = self.api("mark_submit", **p)
        self.api("je_submit", expected=409, signature=old["signature"], **choice)
        self.approve_post(mark)
        self.api("je_submit", expected=409, signature=old["signature"], **choice)
        new = self.api("je_preview", **choice)
        self.assertNotEqual(old["signature"], new["signature"])
        self.assertEqual(-6560, net(new["rows"][0]["lines"], ADJ))
        sale, = self.submit("PART-A")
        self.reverse(mark, "R-PENDING-SALE", expected=409)
        # 复核不能只看成交款 345.60，转销后的借方合计为 411.20。
        self.check("借方包括转销", 41120, sale["payload"]["amount"])
        duty = self.duty(limit="411.19")
        self.api("je_review", "delegate", 403, records=records([sale]), accept=True, asDuty=duty)
        ok = self.review([sale])
        self.api("je_post", "delegate", 403, records=records(ok), asDuty=duty)
        self.api("post", "delegate", 403, **rec(ok[0]), asDuty=duty)
        self.post(ok)
        self.position(PART, 6, 6000, 42000, 9840)

    def test_21_certificate_is_stale_after_change(self):
        self.buy()
        p, _ = self.trial(self.payload({A: cost()}), {A: 70000}, {A: 0})
        d = self.sign_request(p)
        self.mark(usd(), 86400, 16400, "NEW-MID", MID)
        before = self.gl()["signature"]
        self.api("mark_decide", self.rev, 409, **d)
        self.api("mark_submit", expected=409, **p)
        stale, = self.state()["certificates"]
        self.assertFalse(stale["current"])
        self.api("mark_decide", self.rev, **dict(d, accept=False, note="已更新估值"))
        self.certify(END, "SAME-864", quote=cny("864"), target=86400)
        self.assertEqual(before, self.gl()["signature"])
        self.assertEqual("approved", self.financial()["securityReviews"][0]["status"])

    def test_22_cross_fund_same_asset_and_tampered_exports(self):
        self.buy()
        p, _ = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        self.f = self.funds["peer"]
        self.seed()
        self.prepare([PURCHASE])
        self.book("BUY-A")
        other, _ = self.trial(self.payload({A: usd()}), {A: 86400}, {A: 16400})
        self.assertNotEqual(p["signature"], other["signature"])
        self.assertNotEqual(p["previewSignature"], other["previewSignature"])
        for path in ("mark_preview", "mark_excel", "mark_submit"):
            self.api(path, expected=409, **p)
        for path in ("mark_excel", "mark_submit"):
            self.api(path, expected=409, **dict(other, previewSignature=p["previewSignature"]))
        self.balances(END, 70000, 0)
        self.approve_post(self.api("mark_submit", **other))
        self.balances(END, 70000, 16400)
        self.f = self.funds[self._testMethodName]
        self.balances(END, 70000, 0)
        self.approve_post(self.api("mark_submit", **p))
        self.balances(END, 70000, 16400)


    def test_23_multicurrency_export_and_trace(self):
        self.buy()
        item = self.mark(usd(), 86400, 16400)
        self.add_sales()
        self.book("EXIT-A", "PART-A")
        for month in (DEC, JAN):
            raw = self.api("je_book", self.rev, month=month)
            self.keep("je-"+month, raw)
            wb = load_workbook(BytesIO(raw), read_only=True, data_only=True)
            try:
                _, *entries = wb["原币与本位币"].values
                _, *tb = wb["试算平衡"].values
                meta = dict(wb["核对"].values)
            finally:
                wb.close()
            self.assertEqual(self.gl(month)["signature"], meta["取数指纹"])
            fair = [r for r in entries if r[6] in (ADJ, FAIR)]
            for row in fair:
                self.assertEqual(("CNY", 0, 0), row[8:11])
                self.assertEqual(("maker", "checker", "checker"), row[17:20])
            adj = next(r for r in tb if r[0] == ADJ)
            movements = [[r[2], r[6], r[7], seq.cents(r[12])] for r in fair]
            if month == DEC:
                self.check("估值分录回读", [["FV-01", ADJ, "D", 16400], ["FV-01", FAIR, "C", 16400]], movements)
                for row in fair:
                    self.assertEqual(SOURCE, row[13])
                    self.assertEqual(item["payload"]["security"]["signature"], row[15])
                self.check("调整科目 12 月期初借贷期末", [0, 16400, 0, 16400], [seq.cents(n) for n in adj[1:]])
            else:
                self.check("处置分录回读", [["PART-A", ADJ, "C", 6560], ["PART-A", FAIR, "D", 6560],
                                           ["EXIT-A", ADJ, "C", 9840], ["EXIT-A", FAIR, "D", 9840]], movements)
                self.check("调整科目 1 月期初借贷期末", [16400, 0, 16400, 0], [seq.cents(n) for n in adj[1:]])
                self.check("转销原表行", ["2", "2", "3", "3"], [r[16] for r in fair])
                for row in fair:
                    self.assertEqual(("Trades", self.jan_source), row[21:23])
        self.api("je_book", "reader", 403, month=JAN)

    def test_24_certificate_only_activates_next_period_gate(self):
        self.buy(legacy=True)
        self.seal()
        self.certify()
        self.api("close", self.rev, **self.close_args()[0])
        jan, g = self.close_args(NEXT)
        self.assertTrue(any("证券估值" in msg for msg in g["hardStops"]))
        self.api("close", self.rev, 409, **jan)
        self.certify(NEXT, "JAN-COST")
        ready, g = self.close_args(NEXT)
        self.assertFalse(g["hardStops"])
        self.api("close", self.rev, **ready)
        final = self.balances(NEXT, 70000, 0)
        self.check("两期无差额，仅期初及买入", [2, NEXT], [final["postedCount"], final["cutoff"]])


    def reversal_state(self, original, undo, status, posted):
        items = {a["id"]: a for a in self.api("state", self.rev)["items"]}
        parent, current = items[original["id"]], items[undo["id"]]
        self.assertEqual(parent["id"], current["payload"]["original"])
        self.check(undo["number"] + " 冲销状态、过账标识、原凭证已冲销标识",
                   [status, posted, posted], [current["status"], bool(current["posted"]), parent["reversed"]])

    def dependent(self, item, number, day):
        self.reverse(item, number, day, 409)
        # 确认拒绝来自未解除的交易依赖，排除锁期、编号占用等无关的 409。
        self.assertRegex(self.steps[-1]["error"], "Dependent sale or purchase|该笔成本已被后续凭证使用")
        records = self.api("state", self.rev)["items"]
        self.assertNotIn(number, {r["number"] for r in records})
        self.assertFalse(next(r["reversed"] for r in records if r["id"] == item["id"]))

    def unposted_dependency(self, first, last, undo, status, before):
        self.reversal_state(last, undo, status, False)
        for date in (PART, EXIT):
            self.dependent(first, "EARLY-"+status+"-"+date, date)
        current = self.balances(NEXT, 0, 0, cash=209440)
        self.check(status + " 时清仓结果不变", [before["signature"], 5, []],
                   [current["signature"], current["postedCount"], self.state(NEXT)["rows"]])
        self.assertIn(undo["number"], current["blocked"])

    def test_25_pending_exit_reversal_keeps_dependency(self):
        _, _, first, last = self.dispose(1)
        before = self.gl(NEXT)
        pending = self.reverse(last, "R-EXIT-PENDING")
        self.unposted_dependency(first, last, pending, "pending", before)
        self.api("post", self.rev, 409, **rec(pending))
        self.api("void", **rec(pending), note="合成撤回待审冲销")
        self.reversal_state(last, pending, "void", False)
        self.dependent(first, "EARLY-AFTER-VOID", PART)
        self.assertEqual(before["signature"], self.gl(NEXT)["signature"])

    def test_26_approved_reversal_requires_posting(self):
        _, _, first, last = self.dispose(-1)
        before = self.gl(NEXT)
        pending = self.reverse(last, "R-EXIT-APPROVED")
        approved = self.api("decision", self.rev, **rec(pending), accept=True)
        self.unposted_dependency(first, last, approved, "approved", before)
        self.api("post", self.rev, **rec(approved))
        self.reversal_state(last, approved, "approved", True)
        self.position(NEXT, 6, 6000, 42000, -9840)
        self.balances(NEXT, 42000, -9840, cash=164560)
        self.undo(first, "R-PART-AFTER-POST")
        self.position(NEXT, 10, 10000, 70000, -16400)
        self.balances(NEXT, 70000, -16400, cash=130000)

    def test_27_next_day_reversal_protects_month_end(self):
        # 不锁账，确证仅由成本依赖阻断。1 月 31 日清仓，2 月 1 日原样冲回。
        feb = "2027-02-01"
        self.buy()
        self.mark(usd(), 86400, 16400)
        self.rates[NEXT] = "6.8"
        self.add_sales([SALES[0], ("EXIT-A", "SELL", NEXT, 6, 66, "A")])
        first, last = self.book("PART-A", "EXIT-A")
        self.sale(first, 1, 6560, 28000, 5760, 800, 34560)
        self.sale(last, 2, 9840, 42000, 4080, -1200, 44880)
        jan = self.balances(NEXT, 0, 0, cash=209440)
        self.assertFalse(jan["cutoff"])
        original = self.financial(NEXT)
        self.check("1 月期初、损益、期末", [216400, -6960, 209440],
                   [original["income"][k] for k in ("opening", "net", "closing")])
        undo = self.reverse(last, "R-EXIT-FEB", feb)
        self.approve_post(undo)
        self.reversal_state(last, undo, "approved", True)
        self.dependent(first, "R-PART-JAN31", NEXT)
        self.dependent(first, "R-PART-JAN04", PART)
        self.assertFalse(self.state(NEXT)["rows"])
        self.position(feb, 6, 6000, 42000, 9840)
        self.balances(feb, 42000, 9840, cash=164560)
        february = self.financial(feb)
        self.check("2 月期初、损益、期末", [209440, 6960, 216400],
                   [february["income"][k] for k in ("opening", "net", "closing")])
        # 以实际冲回日处理前笔可通过，成功后再核对 1 月原报表。
        self.approve_post(self.reverse(first, "R-PART-FEB", feb))
        self.position(feb, 10, 10000, 70000, 16400)
        self.balances(feb, 70000, 16400, cash=130000)
        self.check("2 月冲回两笔后 1 月总账及报表签名不变", [jan["signature"], original["signature"]],
                   [self.gl(NEXT)["signature"], self.financial(NEXT)["signature"]])


if __name__ == "__main__":
    unittest.main()
