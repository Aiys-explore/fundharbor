"""Real loopback HTTP only. Every run uses a newly isolated demo and five training sessions."""
from datetime import datetime, timezone, timedelta
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from urllib.request import build_opener, install_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[1]
QA = ROOT/".qa"/"carry-oracle08"
sys.path.insert(0, str(ROOT/"tests"))
from test_http import Client

START, DAY = "2025-01-01", "2026-01-01"
ROLES = dict(admin="管理05", prepare="经办01", review="复核02", read="只读04", ir="分发03")
TIERS = '[{"at":"1.50","rate":"25"},{"at":"2.00","rate":"30"}]'


def by(rows, key="id"):
    return {row[key]: row for row in rows}


def yuan(n):
    return format(Decimal(n)/100, ".2f")


def schedule(h="8", c="20", catch="0", tiers=TIERS, days="ACT365", metric="moic"):
    data = dict(hurdle=h, carry=c, catchup=catch, dayCount=days, interestMode="simple")
    if tiers:
        data.update(tierMetric=metric, tiers=tiers)
    return data


class DealHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if QA.resolve() != QA:
            raise RuntimeError("QA must be local")
        QA.mkdir(parents=True, exist_ok=True)
        cls.run_dir = Path(tempfile.mkdtemp(prefix="http-", dir=QA))
        print("Synthetic HTTP evidence:", cls.run_dir.name, flush=True)
        # Save sanitized events and approved synthetic files only. No cookies or credentials.
        cls.trace = (cls.run_dir/"events.jsonl").open("x", encoding="utf-8")
        cls.addClassCleanup(cls.trace.close)
        db = tempfile.TemporaryDirectory(prefix="isolated-", dir=cls.run_dir)
        cls.addClassCleanup(db.cleanup)
        proc = subprocess.Popen([sys.executable, "-I", "-S", "-B", str(ROOT/"app"/"launch.py"),
                                 "--demo", "--headless", "--data", db.name],
                                stdout=subprocess.PIPE, cwd=ROOT, encoding="utf-8",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        def stop():
            if proc.poll() is None:
                proc.terminate()
                proc.wait(10)
            proc.stdout.close()
        cls.addClassCleanup(stop)
        address = proc.stdout.readline().strip()
        if not address.startswith("http://127.0.0.1:") or "#" not in address:
            raise RuntimeError("Synthetic demo did not start on loopback")
        host, _, cls.key = address.partition("#")
        cls.url = host.rstrip("/")
        install_opener(build_opener(ProxyHandler({})))
        cls.addClassCleanup(install_opener, None)

    def log(self, **fields):
        print(json.dumps(dict(case=self._testMethodName, **fields), ensure_ascii=False),
              file=self.trace, flush=True)

    def login(self, role):
        client = Client(self.url)
        info = client.post("training", key=self.key, user=ROLES[role], password="")
        self.assertEqual((info["user"], info["admin"]), (ROLES[role], role == "admin"))
        self.clients[role] = client
        self.ident[role] = info["id"]
        self.log(role=role, path="training", status=200)

    def setUp(self):
        self.n = 0
        self.clients, self.ident = {}, {}
        self.login("admin")
        admin = self.clients["admin"]
        state = admin.post("state")
        self.demo = by(state["funds"], "name")
        self.f = admin.post("fund", name="QA-"+self._testMethodName[5:])["id"]
        self.closed = admin.post("fund", name="Closed-"+self._testMethodName[5:])["id"]
        users = by(state["users"], "name")
        for role, name in ROLES.items():
            if role == "admin":
                continue
            self.call("admin", "grant", uid=users[name]["id"], role=role)
            self.login(role)
            self.assertEqual(self.call(role, "state")["role"], role)
        self.assertEqual(len(set(self.ident.values())), 5)

    def call(self, actor, path, status=200, **params):
        params.setdefault("fund", self.f)
        data = params.get("data") or {}
        tag = dict(role=actor, path=path, operation=data.get("type"), number=data.get("number"))
        try:
            result = self.clients[actor].post(path, status, **params)
        except AssertionError as exc:
            detail = exc.args[0]
            actual = detail[2] if isinstance(detail, tuple) else None
            self.log(**tag, expected=status, status=actual)
            message = detail[3] if actual and actual >= 400 else "unexpected success"
            raise AssertionError(f"{tag}: expected HTTP {status}, got {actual} {message}") from None
        values = {}
        if path == "op_preview" and status == 200:
            values = {k: result[k] for k in ("amount","carry","prior","target","delta","releaseCarry",
                                              "poolName","principal","preferred","catchup") if k in result}
            values["rows"] = [{k: r[k] for k in ("code","poolName","gross","principal","preferred","catchup",
                               "bands","carry","carryIn","due","prior","target","delta") if k in r}
                              for r in result.get("rows", [])]
        if path == "post" and status == 200:
            values["seq"] = result["seq"]
        self.log(**tag, status=status, **values)
        return result

    def data(self, kind, day=DAY, **fields):
        self.n += 1
        d = dict(type=kind, day=day, number=f"Q{self.n:03}", ref="Synthetic QA", **fields)
        self.assertTrue(all(isinstance(v, str) for v in d.values()))
        return d

    def op(self, kind, day=DAY, **fields):
        data = self.data(kind, day, **fields)
        preview = self.call("prepare", "op_preview", data=data)
        item = self.call("prepare", "op_submit", data=data, signature=preview["signature"])
        self.assertEqual(item["payload"], preview)
        self.assertEqual((item["status"],item["creator"]), ("pending", self.ident["prepare"]))
        approved = self.call("review","op_review",id=item["id"],version=item["version"],accept=True)
        self.assertEqual((approved["status"],approved["reviewer"]), ("approved", self.ident["review"]))
        self.assertEqual(approved["payload"],preview)
        if preview["lines"]:
            self.call("review","post",id=item["id"],version=approved["version"])
        return dict(preview, id=item["id"])

    def origin(self, path, **fields):
        item = self.call("prepare",path,**fields)
        self.call("review","decision",id=item["id"],version=item["version"],accept=True)
        if path in ("journal","manual"):
            self.call("review","post",id=item["id"],version=item["version"]+1)
        return item["id"]

    def state(self, day=DAY, role="read"):
        return self.call(role,"ops",asof=day)

    def ledger(self, month="2026-01", **expected):
        ledger = self.call("read","ledger",month=month)
        self.assertEqual(ledger["debit"], ledger["credit"])
        balances = {r["name"]: r["closing"] for r in ledger["accounts"]}
        self.assertEqual(sum(balances.values()), 0)
        for key, value in expected.items():
            self.assertEqual(balances.get(key,0), value, key)
        self.log(ledger=balances, month=month, posted=ledger["postedCount"])
        return ledger

    def check_nav(self, gross, provision, estimated, day=DAY):
        state = self.state(day)
        bridge = state["navBridge"]
        self.assertTrue(bridge["complete"])
        self.assertEqual((bridge["diff"], bridge["provisionDiff"], bridge["payableDiff"]), (0,0,{}))
        self.assertEqual([bridge[k] for k in ("gross","bookNet","estimatedCarry","net","adjustment")],
                         [gross, gross-provision, estimated, gross-estimated, estimated-provision])
        self.assertEqual(state["carryBalance"], provision)
        if state["dealPolicy"]:
            self.assertEqual(sum(p["provision"] for p in state["pools"]), provision)
            self.assertEqual(sum(p["gross"] for p in state["pools"]), gross)
        self.log(asof=day, gross=gross, provision=provision, estimated=estimated, net=bridge["net"],
                 pools=[{k:p[k] for k in ("name","raw","gross","expense","declared","available","provision")}
                        for p in state["pools"]])
        return state

    def test_demo_cross_fund(self):
        self.f = self.demo["Keel Opportunities"]["id"]
        keel = self.state()
        a = by(keel["projects"],"name")["Cobalt"]["id"]
        first = by(keel["pools"])[a]
        self.assertEqual([p["paid"] for p in first["people"]], [60000000,30000000,10000000])
        self.assertEqual([(p["code"],p["override"]) for p in first["people"]],
                         [("L1",False),("L2",True),("G",False)])
        data = self.data("distribution", project=a, amount="2000000")
        preview = self.call("prepare","op_preview",data=data)
        rows = by(preview["rows"],"code")
        self.assertEqual([rows[k]["carry"] for k in ("L1","L2","G")], [9000000,4500000,0])
        self.assertEqual(rows["G"]["due"],33500000)
        for actor in ("prepare","review","read","ir"):
            self.call(actor,"state",403,fund=self.closed)
        self.call("prepare","op_submit",403,data=data,signature=preview["signature"],fund=self.closed)
        self.f = self.demo["Harbor I"]["id"]
        self.call("prepare","op_preview",409,data=data)
        self.assertFalse(self.state()["dealPolicy"])
        for day, fee in ((DAY,75480000), ("2026-01-31",74409863)):
            self.check_nav(1500000000, 0, fee, day)
            v = self.call("prepare","op_preview",data=self.data("distribution",day,amount="15000000"))
            self.assertEqual(v["carry"],fee)
            self.assertEqual(by(v["rows"],"code")["GP"]["due"],30000000+fee)
        self.assertEqual(self.call("read","ops",fund=self.demo["Keel Opportunities"]["id"],
                                   asof=DAY)["distributions"], [])

    def fund(self, amounts, *, mode="net", terms=None, received=None, fee=False, policy=START):
        # A GP with no investment still needs a valid interest and KYC.
        commitments = dict(amounts)
        commitments.setdefault("G", "1")
        self.ids = {}
        for key, amount in commitments.items():
            uid = self.origin("interest", code=key, name="Test "+key, kind="GP" if key=="G" else "LP",
                              rate="4" if fee else "0", commit=amount, effective=START, clause="QA agreement")
            self.ids[key] = uid
            self.op("kyc", START, interest=uid, category="person", clearance="passed", signer="Synthetic",
                    suitability="Checked", identity="QA", screening="Ok", signed=START, expires="2029-12-31")
        for key, uid in self.ids.items():
            if key != "G":
                self.op("terms", START, interest=uid, gp=self.ids["G"], **(terms or {}).get(key, schedule()))
        args = dict(number="QA-CAP",quarter="2025-Q1",due=START,fee=fee,
                    investment=str(sum(map(Decimal, amounts.values()))))
        if "G" not in amounts:
            args.update(excluded=[self.ids["G"]], exclusionReason="GP not investing")
        call = self.call("prepare","preview",**args)
        self.cap = self.origin("capital",signature=call["signature"],**args)
        due = {r["code"]:yuan(r["due"]) for r in call["rows"]}
        for key, amount in (received or due).items():
            self.receive(key, amount, START)
        if mode:
            self.op("deal_policy",policy,expenseMode=mode)
        self.assertEqual(self.state()["dealPolicy"] is not None, bool(mode))

    def receive(self, key, amount, day):
        self.origin("journal",capital=self.cap,interest=self.ids[key],day=day,source=key+"-"+day,amount=amount)

    def project(self, name):
        return self.op("project", START, name=name, approval="IC", instrument="Equity",
                       contract="SPA", conditions="Closed", limit="100000")["id"]

    def buy(self, pid, amount="100", dt=START, costs="0"):
        return self.op("buy",dt,project=pid,trade=dt,units="1",amount=amount,costs=costs,
                       bank=f"BUY-{self.n}")["id"]

    def shares(self, **weights):
        return json.dumps([dict(interest=self.ids[k],amount=v) for k,v in weights.items()])

    def basis(self, lot, day=START, **weights):
        fields = dict(basisMode="manual", shares=self.shares(**weights)) if weights else dict(basisMode="auto")
        return self.op("deal_basis",day,lot=lot,**fields)

    def sell(self, pid, lot, amount, day=DAY):
        sale = self.op("sell",day,project=pid,trade=day,units="1",lot=lot,amount=amount)
        return self.op("collect",day,sale=sale["id"],amount=amount,bank=f"REC-{self.n}")

    def override(self, pid, key="L", day=START, **kwargs):
        return self.op("deal_terms",day,project=pid,interest=self.ids[key],gp=self.ids["G"],**schedule(**kwargs))

    def reject(self, status, kind, day=DAY, **fields):
        return self.call("prepare","op_preview",status,data=self.data(kind,day,**fields))

    def capacity_case(self):
        # L has only 100 at both trade dates. Another 100 arrives after both.
        self.fund({"L":"200","M":"100"},received={"L":"100","M":"100"})
        a,b = self.project("Earlier"),self.project("Later")
        x = self.buy(a)
        y = self.buy(b,dt="2025-02-01")
        self.basis(y,"2025-02-02",L="100")
        self.receive("L","100","2025-03-01")
        return x, "2025-03-02"

    def test_capacity_at_intermediate_settlement(self):
        x, day = self.capacity_case()
        self.reject(409,"deal_basis",day,lot=x,basisMode="manual",shares=self.shares(L="100"))

    def test_capacity_automatic(self):
        x, day = self.capacity_case()
        v = self.basis(x,day)
        self.log(approved_allocations=[(r["code"],r["amount"],r["day"]) for r in v["allocations"]])
        self.assertEqual([(r["code"],r["amount"]) for r in v["allocations"]],[("M",10000)])

    def test_rounding_through_declarations(self):
        self.fund({"L":"400.03"},terms={"L":schedule(h="0")})
        cases = [("Under","100","100.03","100.02","0.01",0,1),
                 ("Over","100","100.06","100.03","0.03",1,0),
                 ("Catch","100","108.02","108.01","0.01",1,0),
                 ("Half","100.03","150.05","150.05",None,1250,0)]
        projects = {}
        for name,invest,total,*_ in cases:
            pid = projects[name] = self.project(name)
            lot = self.buy(pid,invest)
            self.basis(lot)
            if name == "Catch":
                self.override(pid,catch="50")
            if name == "Half":
                self.override(pid,h="0",c="25")
            self.sell(pid,lot,total)
        entry = self.op("carry_accrual")
        self.assertEqual((entry["target"],entry["delta"]),(1253,1253))
        for name,_,_,part,other,first,second in cases:
            pid = projects[name]
            for n, expected in ((part,first),(other,second)):
                if n is None:
                    continue
                v = self.op("distribution",project=pid,amount=n)
                self.assertEqual(v["carry"],expected,(name, n))
                self.assertEqual(v.get("releaseCarry",0),expected)
                if name == "Half":
                    self.assertEqual([r["exactBase"] for r in by(v["rows"],"code")["L"]["bands"]],["5001.5","0.5"])
            self.assertEqual(by(self.state()["pools"])[pid]["provision"],0)
        self.check_nav(0,0,0)
        self.ledger(预提业绩报酬=0,应付业绩报酬=-1253,业绩报酬费用=0,应付投资人分配=-44563)

    def test_expense_net(self):
        self.expense_case("net",2840,2500,500,0)

    def test_expense_separate(self):
        self.expense_case("separate",3590,0,0,-3000)

    def expense_case(self, mode, target, exp_a, exp_b, reserve):
        self.fund({"L":"200"},mode=mode)
        a,b = self.project("Alpha"),self.project("Beta")
        for pid, gross in ((a,"250"),(b,"50")):
            lot = self.buy(pid)
            self.basis(lot)
            self.sell(pid,lot,gross)
        self.check_nav(30000,0,3590)
        plan = self.op("plan",DAY,name="Shared",vendor="Synthetic",start=DAY,end=DAY,
                       frequency="month",method="fixed",amount="30")
        self.op("accrue",plan=plan["id"],period=DAY)
        state = self.check_nav(27000,0,target)
        pools = by(state["pools"])
        self.assertEqual([(pools[k]["raw"],pools[k]["expense"],pools[k]["gross"]) for k in (a,b)],
                         [(25000,exp_a,25000-exp_a),(5000,exp_b,5000-exp_b)])
        self.assertEqual(pools["@reserve"]["gross"],reserve)
        self.assertEqual(self.op("carry_accrual")["delta"],target)
        self.check_nav(27000,target,target)
        self.ledger(预提业绩报酬=-target,预提费用=-3000,业绩报酬费用=target)
        self.reject(409,"distribution",project=a,amount=yuan(25000-exp_a+1))
        self.assertEqual(self.op("carry_release")["delta"],-target)
        self.check_nav(27000,0,target)

    def test_two_pools_and_gp_settlement(self):
        # A exactly matches the mixed oracle. B reuses L and M under their fund terms.
        self.fund({"L":"140","M":"110","W":"10","G":"10"}, terms={
            "M":schedule(h="0",c="10",tiers='[{"at":"1.5","rate":"20"},{"at":"2","rate":"30"}]'),
            "W":schedule(c="0",catch="100",tiers='[{"at":"1.5","rate":"0"},{"at":"2","rate":"0"}]')})
        a,b = self.project("QA Alpha"),self.project("QA Beta")
        x = self.buy(a,"119.97",costs="0.03")
        y = self.buy(b)
        z = self.buy(a,"50","2025-07-05")
        registration = "2025-08-01"
        first = self.basis(x,registration,L="100",W="10",G="10")
        self.assertEqual((first["amount"],first["project"],first["lot"]),(12000,a,x))
        self.assertEqual([(r["code"],r["day"],r["amount"]) for r in first["allocations"]],
                         [("L",START,10000),("W",START,1000),("G",START,1000)])
        self.assertEqual(self.basis(z,registration,M="50")["allocations"][0]["day"], "2025-07-05")
        auto = self.basis(y,registration)
        self.assertEqual([(r["code"],r["amount"]) for r in auto["allocations"]],[("L",4000),("M",6000)])
        self.reject(409,"deal_basis",registration,lot=x,basisMode="auto")
        contract = self.override(a,"M",registration,h="6",c="15",days="ACT360",
                                tiers='[{"at":"1.5","rate":"20"},{"at":"2","rate":"25"}]')
        self.assertEqual(contract["terms"]["tiers"],[{"at":15000,"rate":2000},{"at":20000,"rate":2500}])
        self.sell(a,x,"300")
        self.sell(a,z,"125")
        self.reject(409,"carry_accrual")
        self.op("mark",project=b,amount="175")
        s = self.check_nav(60000,0,6254)
        self.assertTrue(all(lot["assigned"] for lot in s["lots"]))
        self.assertEqual(by(s["lots"])[x]["originalCost"],12000)
        pools = by(s["pools"])
        self.assertEqual([pools[k]["available"] for k in (a,b)],[42500,0])
        self.assertEqual(by(pools[a]["people"],"code")["M"]["termsId"],contract["id"])
        self.assertFalse(by(pools[b]["people"],"code")["M"]["override"])
        v = self.op("carry_accrual")
        targets = {(r["project"],r["code"]):r["target"] for r in v["rows"]}
        self.assertEqual(len(targets),len(v["rows"]))
        self.assertEqual(targets,{(a,"L"):3590,(a,"M"):1478,(a,"W"):0,(b,"L"):586,(b,"M"):600})
        self.assertEqual((v["amount"],v["delta"]),(6254,6254))
        gl = self.ledger(业绩报酬费用=6254,预提业绩报酬=-6254)
        item = by(gl["entries"],"item")[v["id"]]
        self.assertEqual((item["maker"],item["reviewer"]),(ROLES["prepare"],ROLES["review"]))
        self.assertEqual(item["lines"],v["lines"])
        self.assertEqual({(r["project"],r["contract"],r["amount_cents"]) for r in item["lines"]},
                         {(pid,k,n) for (pid,k),n in targets.items() if n})
        self.assertTrue(all(r["gp"]==self.ids["G"] for r in item["lines"]))
        self.check_nav(60000,6254,6254)
        self.assertEqual(self.op("carry_release",project=b)["delta"],-1186)
        self.check_nav(60000,5068,6254)
        self.assertEqual(self.op("carry_accrual",project=b)["delta"],1186)
        self.reject(409,"distribution",project=b,amount="0.01")
        d = self.op("distribution",project=a,amount="255")
        self.assertEqual((d["carry"],d["releaseCarry"],d["poolName"]),(1193,1193,"QA Alpha"))
        self.assertEqual([by(d["rows"],"code")[k]["due"] for k in ("L","M","W","G")],
                         [14160,7147,1500,2693])
        self.assertEqual({r["project"] for r in d["carryMovement"]},{a})
        self.assertEqual([by(d["rows"],"code")[k]["preferred"] for k in ("L","M","W","G")],[800,150,80,0])
        s = self.check_nav(34500,5061,5061)
        self.assertEqual([by(s["pools"])[k]["provision"] for k in (a,b)],[3875,1186])
        self.assertEqual(by(s["distributions"])[d["id"]]["project"],a)
        self.reject(409,"deal_terms",project=a,interest=self.ids["L"],gp=self.ids["G"],**schedule())
        next_day = "2026-01-02"
        self.op("mark",next_day,project=b,amount="90")
        adjust = self.op("carry_accrual",next_day,project=b)
        self.assertEqual((adjust["prior"],adjust["target"],adjust["delta"]),(1186,0,-1186))
        self.check_nav(26000,3875,3875,next_day)
        final = self.op("distribution",next_day,project=a,amount="170")
        self.assertEqual((final["carry"],final["releaseCarry"]),(3875,3875))
        lp = by(final["rows"],"code")["L"]
        self.assertEqual([(r["index"],r["rate"],r["base"],r["carry"]) for r in lp["bands"]],
                         [(1,2500,5000,1250),(2,3000,5000,1500)])
        self.assertEqual(lp["priorGross"],15000)
        self.check_nav(9000,0,0,next_day)
        self.ledger(预提业绩报酬=0,业绩报酬费用=0,应付业绩报酬=-5068,应付投资人分配=-37432)
        own = self.op("payout",next_day,interest=self.ids["G"],distribution=d["id"],amount="15",bank="GP1")
        paid = self.op("payout",next_day,interest=self.ids["G"],distribution=d["id"],amount="11.93",bank="GP2")
        self.assertEqual((own["carryPaid"],paid["carryPaid"]),(0,1193))
        self.op("payout",next_day,interest=self.ids["M"],distribution=d["id"],amount="71.47",bank="M1")
        s = self.check_nav(9000,0,0,next_day)
        self.assertEqual((s["cash"],s["reserved"],s["available"]),(32660,32660,0))
        self.ledger(银行存款=32660,应付业绩报酬=-3875,应付投资人分配=-28785)
        refund = self.op("clawback",next_day,interest=self.ids["G"],distribution=d["id"],amount="5",bank="CB")
        self.assertEqual({r["code"]:r["amount"] for r in refund["refunds"]},{"L":352,"M":148})
        self.check_nav(9500,0,0,next_day)
        returned = self.op("distribution",next_day,project="@refund",amount="5")
        self.assertEqual((returned["carry"],returned["principal"]),(0,0))
        self.assertEqual({r["code"]:r["due"] for r in returned["rows"]},{"L":352,"M":148})
        self.check_nav(9000,0,0,next_day)

    def simple(self, mode="net"):
        self.fund({"L":"100"},mode=mode)
        pid = self.project("Role test")
        lot = self.buy(pid)
        if mode:
            self.basis(lot)
        self.op("mark","2025-12-31",project=pid,amount="100")
        self.sell(pid,lot,"250")
        return pid

    def pending(self, data):
        v = self.call("prepare","op_preview",data=data)
        item = self.call("prepare","op_submit",data=data,signature=v["signature"])
        return dict(id=item["id"],version=item["version"])

    def test_five_roles_authorization_and_revocation(self):
        pid = self.simple()
        before = self.ledger()["postedCount"]
        data = self.data("carry_accrual",project=pid)
        pre = self.call("prepare","op_preview",data=data)
        for actor in ("read","ir","admin","review"):
            self.call(actor,"op_preview",403,data=data)
            self.call(actor,"op_submit",403,data=data,signature=pre["signature"])
        for actor in ("ir","admin"):
            self.call(actor,"ops",403,asof=DAY)
            self.call(actor,"ledger",403,month="2026-01")
            self.call(actor,"financials",403,month="2026-01")
        self.call("read","op_report",403,asof=DAY)
        self.call("read","book",403,month="2026-01")
        ir = self.call("ir","state")
        self.assertEqual((ir["distributions"],ir["linkedJournals"],ir["opsPending"]),([],[],0))
        self.assertTrue(all(p["status"]=="approved" for p in ir["packets"]))
        item = self.pending(data)
        hidden = self.state()
        self.assertFalse(any(r["id"]==item["id"] for r in hidden["records"]))
        for r in hidden["records"]:
            self.assertNotIn(r["payload"]["type"],("kyc","freeze"))
            self.assertTrue({"data","bank"}.isdisjoint(r["payload"]))
        for actor in ("prepare","read","ir","admin"):
            self.call(actor,"op_review",403,**item,accept=True)
        self.call("review","op_review",404,**item,accept=True,fund=self.demo["Harbor I"]["id"])
        self.call("review","op_review",409,id=item["id"],version=2,accept=True)
        self.assertEqual(self.ledger()["postedCount"],before)
        now = datetime.now(timezone(timedelta(hours=8))).date()
        def grant(who, limit, offset=0):
            date = (now+timedelta(days=offset)).isoformat()
            return self.call("admin","duty_grant",uid=self.ident[who],role="review",scope="operations",
                             start=date,end=date,limit=limit,reason="Synthetic coverage")["id"]
        expired = grant("read","35.90",-1)
        self.call("read","switch_duty",403,id=expired)
        author = grant("prepare","35.90")
        self.call("prepare","switch_duty",id=author)
        self.call("prepare","op_review",403,**item,accept=True,asDuty=author)
        low = grant("read","35.89")
        self.call("read","switch_duty",id=low)
        self.call("read","op_review",403,**item,accept=True,asDuty=low)
        high = grant("read","35.90")
        self.call("read","switch_duty",id=high)
        self.call("read","op_review",409,**item,accept=True,asDuty=low)
        self.call("admin","team_limit",threshold="35.90",reason="Independent review")
        self.call("review","op_review",409,**item,accept=True)
        key = "action/"+item["id"]
        task = by(self.call("read","team_queue")["rows"],"key")[key]
        self.assertEqual((task["required"],task["amount"]),(True,3590))
        self.call("read","team_endorse",key=key,stamp=task["stamp"])
        self.call("read","op_review",403,**item,accept=True)
        approved = self.call("review","op_review",**item,accept=True)
        post = dict(id=item["id"],version=approved["version"])
        self.assertEqual(self.state()["carryBalance"],0)
        self.call("prepare","post",403,**post,asDuty=author)
        self.call("admin","duty_revoke",id=high,reason="End duty")
        self.call("read","post",403,**post,asDuty=high)
        self.assertEqual(self.call("read","state")["role"],"read")
        for actor in ("read","ir","admin"):
            self.call(actor,"post",403,**post)
        self.call("review","post",**post)
        self.call("review","post",409,**post)
        self.check_nav(25000,3590,3590)
        self.assertEqual(self.ledger()["postedCount"],before+1)
        self.call("admin","grant",uid=self.ident["read"],role="none")
        self.call("read","state",401)
        self.login("read")
        self.call("read","ops",403,asof=DAY)

    def test_stale_on_submit_review_post_and_concurrent_post(self):
        from concurrent.futures import ThreadPoolExecutor
        pid = self.simple()
        def change(i):
            self.op("dividend",project=pid,amount="1",bank=f"SHIFT-{i}")
        data = self.data("carry_accrual")
        old = self.call("prepare","op_preview",data=data)
        change(1)
        self.call("prepare","op_submit",409,data=data,signature=old["signature"])
        pending = self.pending(self.data("carry_accrual"))
        change(2)
        self.call("review","op_review",409,**pending,accept=True)
        back = self.call("review","op_review",**pending,accept=False,note="Refresh 2")
        self.call("prepare","op_void",id=back["id"],version=back["version"],note="Replace")
        approved = self.call("review","op_review",**self.pending(self.data("carry_accrual")),accept=True)
        ref = dict(id=approved["id"],version=approved["version"])
        change(3)
        self.call("review","post",409,**ref)
        back = self.call("review","op_return",**ref,note="Refresh 3")
        self.call("prepare","op_void",id=back["id"],version=back["version"],note="Replace")
        self.check_nav(25300,0,3680)
        ready = self.call("review","op_review",**self.pending(self.data("carry_accrual")),accept=True)
        extra = Client(self.url)
        extra.post("training",user=ROLES["review"],key=self.key,password="")
        def send(client):
            try:
                client.post("post",fund=self.f,id=ready["id"],version=ready["version"])
                return 200
            except AssertionError as exc:
                return exc.args[0][2]
        with ThreadPoolExecutor(2) as executor:
            statuses = sorted(executor.map(send,[self.clients["review"],extra]))
        self.log(role="review",concurrent_post=statuses)
        self.assertEqual(statuses,[200,409])
        self.check_nav(25300,3680,3680)
        gl = self.ledger(预提业绩报酬=-3680)
        self.assertEqual(sum(e["item"]==ready["id"] for e in gl["entries"]),1)

    def test_period_close_release_and_financials(self):
        pid = self.simple()
        end = "2026-01-31"
        # 100 x 8% x 395/365 = 8.66. (150 - 108.66) x 20% = 8.27.
        self.assertEqual(self.op("carry_accrual",end,project=pid)["target"],3577)
        self.check_nav(25000,3577,3577,end)
        report = self.call("read","financials",month="2026-01")
        self.assertEqual([report["income"]["diff"],report["cash"]["diff"]],[0,0])
        self.assertEqual(report["balance"]["net"],21423)
        self.assertEqual(by(report["capital"],"code")["G"]["carryIn"],3577)
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        self.assertEqual(pre["warnings"],[])
        self.call("review","close",month="2026-01",precheck=pre["precheck"],signature=pre["signature"])
        self.assertEqual(self.call("review","financials",month="2026-01")["blockers"],[])
        self.reject(409,"carry_release",end,project=pid)
        self.reject(409,"distribution",end,project=pid,amount="1")
        self.assertEqual(self.op("carry_release","2026-02-01",project=pid)["delta"],-3577)
        following = self.ledger("2026-02",预提业绩报酬=0,业绩报酬费用=0)
        self.assertEqual(by(following["accounts"],"name")["预提业绩报酬"]["opening"],-3577)
        self.check_nav(25000,3577,3577,end)

    def test_reserve_fees_and_locked_policy(self):
        self.fund({"L":"100"},fee=True,policy="2025-03-01")
        pid = self.project("Residual")
        lot = self.buy(pid,"89.97",costs="0.03")
        self.reject(409,"deal_basis","2025-02-28",lot=lot,basisMode="auto")
        self.reject(409,"deal_policy",expenseMode="separate")
        self.reject(422,"deal_terms",project=pid,interest=self.ids["L"],gp=self.ids["G"],
                    returnFees="yes",**schedule())
        fields = dict(lot=lot,basisMode="manual")
        self.reject(409,"deal_basis",shares=self.shares(L="89.99"),**fields)
        self.reject(422,"deal_basis",shares=json.dumps([dict(interest=self.ids["L"],amount="45")]*2),**fields)
        self.reject(422,"deal_basis",lot=lot,basisMode="auto",shares=self.shares(L="90"))
        self.assertEqual(self.basis(lot,"2025-03-01")["amount"],9000)
        self.sell(pid,lot,"225")
        state = self.state()
        p = by(state["pools"])
        self.assertEqual((p[pid]["invested"],p[pid]["allocated"],p[pid]["gross"]),(9000,9000,22500))
        reserve = by(p["@reserve"]["people"],"code")["L"]
        self.assertEqual((reserve["paidInvestment"],reserve["paidFees"]),(1000,100))
        self.reject(409,"distribution",project="@reserve",amount="11.01")
        self.reject(409,"distribution",project=pid,amount="225.01")
        self.reject(409,"carry_accrual",project="@reserve")
        self.assertEqual(self.op("carry_accrual")["target"],3231)
        d = self.op("distribution",project="@reserve",amount="11")
        self.assertEqual((d["carry"],d["principal"],d["preferred"]),(0,1100,0))
        self.assertEqual((d["rows"][0]["principalInvestment"],d["rows"][0]["principalFees"]),(1000,100))
        self.check_nav(22500,3231,3231)
        out = self.op("distribution",project=pid,amount="225")
        self.assertEqual((out["principal"],out["preferred"],out["carry"]),(9000,720,3231))
        self.check_nav(0,0,0)
        self.ledger(预提业绩报酬=0,投资人来款待分配=0,应付业绩报酬=-3231)

    def test_irr_after_earlier_declaration(self):
        self.fund({"L":"100"})
        pid = self.project("Annual gross")
        lot = self.buy(pid)
        self.basis(lot)
        ir = self.override(pid,h="8",c="10",metric="irr",tiers='[{"at":"10","rate":"20"},{"at":"20","rate":"30"}]')
        self.assertEqual(ir["terms"]["tierMetric"],"irr")
        self.assertEqual(ir["terms"]["tiers"],[dict(at=1000,rate=2000),dict(at=2000,rate=3000)])
        self.op("dividend",project=pid,amount="60",bank="DIV")
        self.op("mark",project=pid,amount="100")
        self.assertEqual(self.op("distribution",project=pid,amount="60")["principal"],6000)
        day = "2027-01-01"
        self.sell(pid,lot,"90",day)
        v = self.op("carry_accrual",day)
        self.assertEqual(v["target"],918)
        self.assertEqual([(r["from"],r["through"],r["carry"]) for r in v["rows"][0]["bands"]],
                         [(11120,11500,38),(11500,13200,340),(13200,15000,540)])
        r = self.op("distribution",day,project=pid,amount="90")
        self.assertEqual((r["principal"],r["preferred"],r["carry"],r["releaseCarry"]),(4000,1120,918,918))
        self.check_nav(0,0,0,day)
        self.ledger("2027-01",预提业绩报酬=0,应付业绩报酬=-918,应付投资人分配=-14082)

    def test_buy_after_declaration_must_remain_assignable(self):
        self.fund({"L":"200"})
        pid = self.project("Follow-on")
        old = self.buy(pid)
        self.basis(old)
        self.sell(pid,old,"250")
        self.op("distribution",project=pid,amount="150")
        dt = "2026-01-02"
        # Either reject the follow-on before booking or keep it assignable. No stranded lot.
        try:
            lot = self.buy(pid,dt=dt)
        except AssertionError as exc:
            if not any(f"got {s} " in str(exc) for s in (409,422)):
                raise
            self.assertEqual(len(self.state(dt)["lots"]),1)
            return
        self.op("mark",dt,project=pid,amount="100")
        state = self.state(dt)
        p = by(state["pools"])[pid]
        self.log(follow_on=dict(invested=p["invested"], allocated=p["allocated"], ready=p["ready"],
                                originalCost=by(state["lots"])[lot]["originalCost"], available=p["available"]))
        if not p["ready"]:
            self.reject(409,"carry_accrual",dt,project=pid)
            self.reject(409,"distribution",dt,project=pid,amount="1")
        self.basis(lot,dt)
        state = self.state(dt)
        self.assertTrue(by(state["lots"])[lot]["assigned"])
        self.assertTrue(by(state["pools"])[pid]["ready"])

    def test_mandatory_project_day_convention(self):
        self.fund({"L":"100"})
        pid = self.project("Explicit terms")
        for name in ("interestMode","dayCount"):
            with self.subTest(omitted=name):
                fields = schedule()
                del fields[name]
                self.reject(422,"deal_terms",project=pid,interest=self.ids["L"],gp=self.ids["G"],**fields)

    def test_no_investment_capacity_from_management_fees(self):
        self.fund({"L":"100"},fee=True)
        p = self.project("Fee exclusion")
        lot = self.buy(p,"100",costs="0.01")
        self.reject(409,"deal_basis",lot=lot,basisMode="auto")
        self.reject(409,"deal_basis",lot=lot,basisMode="manual",shares=self.shares(L="100.01"))
        self.assertFalse(by(self.state()["lots"])[lot]["assigned"])

    def paired_gp_shift(self, *, variant=False, split=False):
        second_lp = "M" if split else "L"
        if split:
            self.fund({"L":"100","M":"100","G":"40"},
                      terms={"L":schedule(h="0"),"M":schedule(h="8",c="12",tiers="")})
        else:
            self.fund({"L":"200"},terms={"L":schedule(h="0")})
        g2 = self.origin("interest",code="G2",name="Test second beneficiary",kind="GP",
                         rate="0",commit="1",effective=START,clause="Second deal")
        self.ids["G2"] = g2
        self.op("kyc",START,interest=g2,category="person",clearance="passed",signer="Other",
                suitability="Checked",identity="Synthetic",screening="Ok",signed=START,expires="2029-12-31")
        a,b = self.project("First GP"),self.project("Second GP")
        for pid,lp in ((a,"L"),(b,second_lp)):
            if split:
                self.basis(self.buy(pid,"120"),G="20",**{lp:"100"})
            else:
                self.basis(self.buy(pid))
            self.op("mark","2025-12-31",project=pid,amount="120" if split else "100")
        second = schedule(h="0")
        if variant:
            # Same 16.25 and 37.50 targets at 1.75x and 2.5x, different contract fields.
            second = schedule(h="0",c="15",catch="50",days="ACT360",
                              tiers='[{"at":"1.50","rate":"35"},{"at":"2","rate":"25"}]')
            second["interestMode"] = "compound"
        self.op("deal_terms",START,project=b,interest=self.ids[second_lp],gp=g2,**second)
        low,high = ("210","300") if split else ("175","250")
        for pid, amount in ((a,low),(b,high)):
            self.op("mark",project=pid,amount=amount)
        initial = self.op("carry_accrual")
        self.assertEqual(initial["target"],5375)
        self.assertEqual({r["gp"]:r["target"] for r in initial["rows"]},
                         {self.ids["G"]:1625,g2:3750})
        dt = "2026-01-31"
        if variant:
            old = self.call("review","ledger",month="2026-01",precheck=True)
            self.assertEqual(old["hardStops"],[])
        for pid, amount in ((a,high),(b,low)):
            self.op("mark",dt,project=pid,amount=amount)
        if variant:
            # No journal changed between prechecks, only the two closing valuations.
            pre = self.call("review","ledger",month="2026-01",precheck=True)
            self.assertEqual(pre["signature"],old["signature"])
            self.assertNotEqual(pre["precheck"],old["precheck"])
            self.assertEqual(pre["carryDelta"],0)
            self.assertTrue(any(r.startswith("Rebook by deal") for r in pre["hardStops"]))
            stale = self.call("review","close",409,**self.close_args(old),acceptWarnings=True)
            self.assertIn("Review changed",stale["error"])
            blocked = self.call("review","close",409,**self.close_args(pre),acceptWarnings=True)
            self.assertEqual(blocked["error"]," | ".join(pre["hardStops"]))
            mismatch = any(x.startswith("LP Carry mismatch") for x in pre["warnings"])
            self.assertEqual(mismatch,split)
            self.log(unchangedJournal=True,staleReason=stale["error"],freshReason=blocked["error"],
                     lpMismatch=mismatch)
        state = self.state(dt)
        self.assertEqual([by(state["pools"])[p]["provision"] for p in (a,b)],[1625,3750])
        preview = self.call("prepare","op_preview",data=self.data("carry_accrual",dt))
        self.assertEqual((preview["target"],preview["prior"],preview["delta"],preview["amount"]),
                         (5375,5375,0,4250))
        self.assertEqual({r["gp"]:r["delta"] for r in preview["rows"]},
                         {self.ids["G"]:2125,g2:-2125})
        return a,b,dt

    def test_net_zero_two_gp_transfer(self):
        a,b,dt = self.paired_gp_shift()
        v = self.op("carry_accrual",dt)
        self.assertEqual(len(v["lines"]),4)
        state = self.check_nav(42500,5375,5375,dt)
        self.assertEqual([by(state["pools"])[p]["provision"] for p in (a,b)],[3750,1625])
        gl = self.ledger(预提业绩报酬=-5375,业绩报酬费用=5375)
        entry = by(gl["entries"],"item")[v["id"]]
        self.assertEqual({(r["project"],r["gp"],r["dr_cr"],r["amount_cents"]) for r in entry["lines"]
                          if r["account"]=="预提业绩报酬"}, {(a,self.ids["G"],"C",2125),(b,self.ids["G2"],"D",2125)})
        report = self.call("read","financials",month="2026-01")
        self.assertEqual([by(report["capital"],"code")[k]["carryIn"] for k in ("G","G2")],[3750,1625])
        self.assertEqual(self.call("review","ledger",month="2026-01",precheck=True)["warnings"],[])

    def test_close_flags_unbooked_net_zero_transfer(self):
        self.paired_gp_shift()
        report = self.call("read","financials",month="2026-01")
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        targets = [by(report["capital"],"code")[k]["carryIn"] for k in ("G","G2")]
        self.log(bookedByGP=[1625,3750], targetByGP=targets,
                 blockers=report["blockers"], warnings=pre["warnings"])
        self.assertEqual(targets,[3750,1625])
        self.call("review","close",409,month="2026-01",signature=pre["signature"],precheck=pre["precheck"])
        self.assertTrue(pre["warnings"],"Unposted project and GP reallocation not flagged")
        self.assertTrue(any(not x.startswith("Period open") for x in report["blockers"]))

    def test_irr_half_fen_preview(self):
        self.fund({"L":"100.03"})
        pid = self.project("Half fen annual")
        self.override(pid,h="0",c="25",metric="irr",tiers='[{"at":"50","rate":"30"}]')
        lot = self.buy(pid,"100.03")
        self.basis(lot)
        self.sell(pid,lot,"150.05")
        accrual = self.call("prepare","op_preview",data=self.data("carry_accrual",project=pid))
        distribution = self.call("prepare","op_preview",data=self.data("distribution",project=pid,amount="150.05"))
        self.assertEqual((accrual["target"],distribution["carry"]),(1250,1250))
        self.assertEqual([b["exactBase"] for b in accrual["rows"][0]["bands"]],["5001.5","0.5"])

    def test_basis_signature_and_expired_kyc(self):
        self.fund({"L":"100","M":"100"})
        a,b = self.project("First"),self.project("Second")
        x,y = self.buy(a),self.buy(b)
        data = self.data("deal_basis",START,lot=x,basisMode="auto")
        v = self.call("prepare","op_preview",data=data)
        self.assertEqual([r["amount"] for r in v["allocations"]],[5000,5000])
        self.basis(y,START,L="80",M="20")
        self.call("prepare","op_submit",409,data=data,signature=v["signature"])
        self.assertEqual([r["amount"] for r in self.basis(x)["allocations"]],[2000,8000])
        for pid, lot in ((a,x),(b,y)):
            self.sell(pid,lot,"250")
        self.reject(409,"distribution","2030-01-01",project=a,amount="1")
        self.reject(409,"distribution",project=self.demo["Harbor I"]["id"],amount="1")
        self.assertEqual(self.state()["distributions"],[])
        self.assertEqual(self.op("distribution",project=a,amount="250")["carry"],3590)
        self.check_nav(25000,0,3590)

    def test_convert_after_whole_fund_release(self):
        pid = self.simple(mode=None)
        self.assertIsNone(self.state()["dealPolicy"])
        previous = self.op("carry_accrual")
        self.assertEqual(previous["target"],3590)
        tomorrow = "2026-01-02"
        self.reject(409,"deal_policy",tomorrow,expenseMode="net")
        self.assertEqual(self.op("carry_release")["delta"],-3590)
        self.reject(409,"deal_policy",DAY,expenseMode="net")
        self.reject(422,"deal_policy",tomorrow)
        policy = self.op("deal_policy",tomorrow,expenseMode="net")
        self.assertIsNone(self.state(DAY)["dealPolicy"])
        state = self.state(tomorrow)
        self.assertEqual(state["dealPolicy"]["id"],policy["id"])
        lot, = state["lots"]
        self.assertEqual((lot["cost"],lot["originalCost"],lot["assigned"]),(0,10000,False))
        self.assertIsNone(state["navBridge"]["estimatedCarry"])
        self.reject(409,"distribution",DAY,amount="1")
        self.reject(409,"deal_policy",tomorrow,expenseMode="separate")
        self.assertEqual(self.basis(lot["id"],tomorrow)["allocations"][0]["day"],START)
        v = self.op("carry_accrual",tomorrow,project=pid)
        self.assertEqual((v["target"],v["rows"][0]["preferred"]),(3590,802))
        self.assertEqual(self.op("distribution",tomorrow,project=pid,amount="250")["releaseCarry"],3590)
        self.check_nav(0,0,0,tomorrow)
        self.ledger(预提业绩报酬=0,业绩报酬费用=0,应付业绩报酬=-3590)

    def test_block_legacy_distribution_conversion(self):
        self.simple(mode=None)
        self.assertEqual(self.op("distribution",amount="149.99")["carry"],840)
        self.reject(409,"deal_policy","2026-01-02",expenseMode="net")
        state = self.check_nav(10001,0,2750)
        self.assertIsNone(state["dealPolicy"])
        self.assertEqual(state["pools"],[])
        second = self.op("distribution",amount="100.01")
        self.assertEqual(second["carry"],2750)
        self.assertEqual(by(second["rows"],"code")["L"]["bands"][0]["exactPrior"],"4199")
        self.check_nav(0,0,0)

    def close_args(self, pre):
        return dict(month=pre["month"],signature=pre["signature"],precheck=pre["precheck"])

    def check_period(self, month, months=None):
        pre = self.call("review","ledger",month=month,precheck=True)
        report = self.call("review","financials",month=month)
        self.assertFalse(pre["blocked"])
        self.assertEqual(pre["month"],month)
        prior = pre["priorChecks"]
        if months is not None:
            self.assertEqual([x["month"] for x in prior],months)
        expected = report["signature"]
        if prior:
            # Recompute the signed cross-period envelope independently of the product modules.
            raw = json.dumps([expected,prior],sort_keys=True,ensure_ascii=False,separators=(",",":"))
            expected = sha256(raw.encode("utf8")).hexdigest()
        self.assertEqual(pre["precheck"],expected)
        local = report.get("carryDetail",{}).get("hardStops",[])
        self.assertEqual(pre["hardStops"],local+[s for x in prior for s in x["hard"]])
        self.assertTrue(set(pre["hardStops"]) <= set(pre["warnings"]))
        self.log(checkMonth=month,cutoff=pre["cutoff"],prior=prior,current=local,hard=pre["hardStops"],
                 netAdjustment=pre["carryDelta"],posted=pre["postedCount"])
        return pre,report

    def assert_hard_stop(self, reason, *, zero=False):
        pre,report = self.check_period("2026-01")
        stops = pre["hardStops"]
        self.assertEqual(stops,report["carryDetail"]["hardStops"])
        self.assertTrue(any(r.startswith(reason) for r in stops), stops)
        self.assertTrue(set(stops) <= set(pre["warnings"]))
        if zero:
            self.assertEqual(pre["carryDelta"],0)
        args = self.close_args(pre)
        # Test the current, valid server digest. A rejection from a stale signature would not suffice.
        for supplied in ({}, {"acceptWarnings":True},
                         {"acceptWarnings":True,"hardStops":[],"warnings":[],"carryDelta":0}):
            result = self.call("review","close",409,**args,**supplied)
            self.assertEqual(result["error"]," | ".join(stops))
            self.log(hard_stop=reason,client=supplied,status=409,reason=result["error"],
                     netAdjustment=pre["carryDelta"])
        self.call("prepare","financial_submit",409,month="2026-01",signature=report["signature"],
                  acceptWarnings=True)
        after = self.call("review","ledger",month="2026-01",precheck=True)
        for k in ("signature","precheck","cutoff","postedCount","hardStops","warnings"):
            self.assertEqual(after[k],pre[k],k)
        self.assertFalse(self.call("read","financials",month="2026-01")["lock"])
        return args

    def test_hard_stops_explicit_net_zero(self):
        _,_,dt = self.paired_gp_shift()
        old = self.assert_hard_stop("Rebook by deal",zero=True)
        self.op("carry_accrual",dt)
        self.call("review","close",409,**old,acceptWarnings=True)
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        self.assertEqual((pre["hardStops"],pre["warnings"]),([],[]))
        self.call("review","close",**self.close_args(pre))
        self.assertEqual(self.call("read","ledger",month="2026-01")["cutoff"],dt)

    def test_hard_stops_missing_inputs_and_repair(self):
        # Start without either LP terms or deal basis. Resolve each cause independently.
        self.ids = {}
        for code in ("L","G"):
            uid = self.origin("interest",code=code,name="Audit "+code,kind="LP" if code=="L" else "GP",
                              rate="0",commit="100",effective=START,clause="Test")
            self.ids[code] = uid
            self.op("kyc",START,interest=uid,category="person",clearance="passed",signer="Test",
                    suitability="Checked",identity="Synthetic",screening="Ok",signed=START,expires="2029-12-31")
        args = dict(number="C-AUDIT",quarter="2025-Q1",due=START,fee=False,investment="100",
                    excluded=[self.ids["G"]],exclusionReason="GP not investing")
        self.cap = self.origin("capital",**args,signature=self.call("prepare","preview",**args)["signature"])
        self.receive("L","100",START)
        self.op("deal_policy",START,expenseMode="net")
        pid = self.project("Audit inputs")
        lot = self.buy(pid)
        self.assert_hard_stop("Unassigned deals")
        self.basis(lot)
        self.assert_hard_stop("Missing deal terms")
        self.override(pid,h="0")
        self.assert_hard_stop("Liquidation incomplete")
        self.op("mark","2025-12-31",project=pid,amount="100")
        self.op("mark",DAY,project=pid,amount="175")
        self.assert_hard_stop("Rebook by deal")
        self.assertEqual(self.op("carry_accrual",DAY)["target"],1625)
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        self.assertEqual((pre["hardStops"],pre["warnings"]),([],[]))
        self.call("review","close",**self.close_args(pre))
        self.assertEqual(self.call("review","financials",month="2026-01")["blockers"],[])

    def test_ordinary_warning_requires_real_boolean(self):
        # Flat whole-fund control. Missing prior mark, no deal or tier hard stop in either month.
        self.fund({"L":"100"},mode=None,terms={"L":schedule(tiers="")})
        pid = self.project("Prior valuation")
        self.buy(pid)
        prior = self.call("review","financials",month="2025-12")
        self.assertFalse(prior.get("carryDetail",{}).get("hardStops"))
        self.op("mark",DAY,project=pid,amount="100")
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        self.assertEqual(pre["hardStops"],[])
        self.assertTrue(any(x.startswith("Missing marks") for x in pre["warnings"]))
        args = self.close_args(pre)
        for flag in (False, "true", 1):
            response = self.call("review","close",409,**args,acceptWarnings=flag)
            self.assertIn("Confirm reporting gaps",response["error"])
        self.call("review","close",**args,acceptWarnings=True)
        r = self.call("review","financials",month="2026-01")
        self.assertEqual(r["lock"]["cutoff"],"2026-01-31")
        self.assertEqual(r["blockers"],pre["warnings"])
        self.call("prepare","financial_submit",409,month="2026-01",signature=r["signature"])
        self.log(softWarnings=pre["warnings"],accepted=True,locked=r["lock"]["cutoff"],
                 reportApprovalBlocked=True)

    def approved_pair(self, lang):
        params = dict(month="2026-01",language=lang)
        r = self.call("prepare","financials",**params)
        self.assertEqual(r["blockers"],[])
        item = self.call("prepare","financial_submit",signature=r["signature"],**params)
        self.assertEqual((item["status"],item["signature"]),("pending",r["signature"]))
        key = item["id"]
        for fmt in ("xlsx","pdf"):
            self.call("prepare","financial_file",409,id=key,format=fmt)
        decision = dict(id=key,version=item["version"],accept=True)
        self.call("prepare","financial_review",403,**decision)
        approval = self.call("review","financial_review",**decision)
        self.assertEqual((approval["status"],approval["revision"]),("approved",item["revision"]))
        frozen = self.call("review","financial_view",id=key)
        self.assertEqual((frozen["status"],frozen["version"],frozen["revision"],frozen["author"]),
                         ("approved",approval["version"],item["revision"],self.ident["prepare"]))
        for k in ("fund","language","signature","capital","balance","carryDetail","journal"):
            self.assertEqual(frozen[k],r[k],k)
        blobs = {}
        for fmt in ("xlsx","pdf"):
            for role in ("read","ir","admin"):
                self.call(role,"financial_file",403,id=key,format=fmt)
            self.call("prepare","financial_file",404,id=key,format=fmt,fund=self.demo["Harbor I"]["id"])
            data = self.call("prepare","financial_file",id=key,format=fmt)
            self.assertIsInstance(data,bytes)
            digest = sha256(data).hexdigest()
            self.assertEqual(sha256(self.call("review","financial_file",id=key,format=fmt)).hexdigest(),digest)
            path = self.run_dir/f"{self.file_prefix}-{lang}.{fmt}"
            with path.open("xb") as out:
                out.write(data)
            blobs[fmt] = data
            self.log(file=path.name,sha256=digest,bytes=len(data),language=lang,
                     revision=item["revision"],snapshot=r["signature"],sameReviewerCopy=True)
        return frozen,blobs

    def shift_expectations(self, a, b, dt):
        # Hand values in fen. Only project, contract and voucher identifiers come from the source books.
        v = self.op("carry_accrual",dt)
        self.assertEqual((v["prior"],v["target"],v["delta"],v["amount"]),(5375,5375,0,4250))
        split = "M" in self.ids
        second_lp = "M" if split else "L"
        self.check_nav(51000 if split else 42500,5375,5375,dt)
        source = self.state(dt,"review")
        codes = {p["id"]:p["number"] for p in source["projects"]}
        terms = {x["payload"]["type"]:x for x in source["records"]
                 if x["payload"]["type"]=="deal_terms" or
                    (x["payload"]["type"]=="terms" and x["payload"]["data"]["interest"]==self.ids["L"])}
        base,override = terms["terms"],terms["deal_terms"]
        self.assertNotEqual(base["number"],override["number"])
        self.assertEqual(override["payload"]["data"]["project"],b)
        self.assertEqual(override["payload"]["data"]["interest"],self.ids[second_lp])
        entries = self.ledger(预提业绩报酬=-5375,业绩报酬费用=5375)["entries"]
        self.assertEqual(len(entries),2)
        first,last = sorted(entries,key=lambda r:r["day"])
        self.assertEqual((first["day"],last["day"],last["item"]),(DAY,dt,v["id"]))
        lines,changes = [],[]
        for pid,gp,term,old,delta,new in ((a,"G",base,1625,2125,3750),(b,"G2",override,3750,-2125,1625)):
            lp = "L" if pid==a else second_lp
            for account,sign in (("业绩报酬费用",delta),("预提业绩报酬",-delta)):
                lines.append((pid,self.ids[lp],self.ids[gp],term["id"],account,"D" if sign>0 else "C",abs(sign)))
            for e,amounts in ((first,(0,old,old)),(last,(old,delta,new))):
                changes.append((f'JE-{e["seq"]:06}',e["day"],e["source"],codes[pid],lp,gp,*amounts))
        self.assertCountEqual([tuple(l[k] for k in ("project","interest","gp","terms","account","dr_cr","amount_cents"))
                               for l in last["lines"]],lines)
        pre = self.call("review","ledger",month="2026-01",precheck=True)
        self.assertEqual((pre["hardStops"],pre["warnings"],pre["carryDelta"]),([],[],0))
        self.call("review","close",**self.close_args(pre))
        p,q = codes[a],codes[b]
        capital = [("L","Test L",42500,5375,5375,37125,0),("G","Test G",0,0,0,0,3750),
                   ("G2","Test second beneficiary",0,0,0,0,1625)]
        positions = [(p,"L",10000,25000,0,3750,3750,21250,0,21250),(p,"G",0,0,0,0,0,0,3750,3750),
                     (q,"L",10000,17500,0,1625,1625,15875,0,15875),(q,"G2",0,0,0,0,0,0,1625,1625)]
        if split:
            # G owns 1/6 of each deal and also receives L's Carry. Keep those entitlements separate.
            capital = [("L","Test L",25000,3750,3750,21250,0),("M","Test M",17500,1625,1625,15875,0),
                       ("G","Test G",8500,0,0,8500,3750),("G2","Test second beneficiary",0,0,0,0,1625)]
            positions = [(p,"L",10000,25000,0,3750,3750,21250,0,21250),
                         (p,"G",2000,5000,0,0,0,5000,3750,8750),
                         (q,"M",10000,17500,0,1625,1625,15875,0,15875),
                         (q,"G",2000,3500,0,0,0,3500,0,3500),
                         (q,"G2",0,0,0,0,0,0,1625,1625)]
        self.log(projects=[p,q],terms=[base["number"],override["number"]],capitalFen=capital,
                 positionsFen=positions,entriesFen=changes)
        return dict(p=p,q=q,base=base["number"],override=override["number"],capital=capital,second=second_lp,
                    positions=positions,changes=changes,election=source["dealPolicy"]["number"])

    def test_zero_sum_approved_files(self):
        self.audit_shift_files(split=False)

    def test_zero_sum_separate_lp_and_gp_capital(self):
        self.audit_shift_files(split=True)

    def audit_shift_files(self, *, split):
        self.file_prefix = "gp-shift-mixed" if split else "gp-shift"
        self.totals = (510,53.75,456.25) if split else (425,53.75,371.25)
        expected = self.shift_expectations(*self.paired_gp_shift(variant=True,split=split))
        for lang in ("zh","en"):
            with self.subTest(lang=lang):
                frozen,files = self.approved_pair(lang)
                self.assertEqual(frozen["revision"],1 if lang=="zh" else 2)
                self.assertEqual(frozen["carryDetail"]["hardStops"],[])
                self.assertEqual(tuple(frozen["balance"][k] for k in
                                 ("gross","carryBalance","estimatedCarry","adjustment","net")),
                                 (51000,5375,5375,0,45625) if split else (42500,5375,5375,0,37125))
                self.assertCountEqual([tuple(r[k] for k in ("code","name","gross","carryAccrued",
                                       "carry","net","carryIn")) for r in frozen["capital"]],expected["capital"])
                self.assertCountEqual([tuple(r[k] for k in ("number","code","paid","gross","preferred",
                                       "booked","carry","net","carryIn","due"))
                                       for r in frozen["carryDetail"]["positions"]],expected["positions"])
                tables = self.shift_tables(expected,lang)
                with self.subTest(fmt="xlsx"):
                    self.check_shift_workbook(files["xlsx"],frozen,expected,tables)
                with self.subTest(fmt="pdf"):
                    self.check_shift_pdf(files["pdf"],frozen,tables)
        self.check_operations_file("2026-01-31",expected)

    def shift_tables(self, e, lang):
        # Compare both formats to the same manual inputs. Preserve the distinction between
        # amounts in yuan, exact basis strings in fen and integer tier indices.
        p,q = e["p"],e["q"]
        en = lang=="en"
        reserve = "Common" if en else "公共余额"
        first = "Residual" if en else "剩余"
        def money(rows,start):
            return [(*r[:start],*(Decimal(x)/100 for x in r[start:])) for r in rows]
        pools = [(p,"First GP",10000,25000,0,25000,3750,3750),
                 (q,"Second GP",10000,17500,0,17500,1625,1625),
                 (reserve,reserve,0,0,0,0,0,0)]
        second = e["second"]
        if second=="M":
            pools[:2] = [(p,"First GP",12000,30000,0,30000,3750,3750),
                         (q,"Second GP",12000,21000,0,21000,1625,1625)]
        terms = [(p,"L",e["base"],"Fund" if en else "基金","G","G","0.00%","20.00%","0.00%","simple","ACT365"),
                 (q,second,e["override"],"Deal" if en else "项目","G2","G2","0.00%","15.00%","50.00%","compound","ACT360")]
        tiers = [(p,"L","MOIC",1,first,"20.00%","0","5000",1000),
                 (p,"L","MOIC",2,"1.5x","25.00%","0","5000",1250),
                 (p,"L","MOIC",3,"2x","30.00%","0","5000",1500),
                 (q,second,"MOIC",1,first,"15.00%","0","5000",750),
                 (q,second,"MOIC",2,"1.5x","35.00%","0","2500",875),
                 (q,second,"MOIC",3,"2x","25.00%","—","0",0)]
        return {"Capital":money(e["capital"],2),"Carry pools":money(pools,2),
                "Carry positions":money(e["positions"],2),"Carry terms":terms,
                "Carry tiers":money(tiers,8),"Carry entries":money(e["changes"],6)}

    def check_shift_workbook(self, blob, frozen, expected, tables):
        from openpyxl import load_workbook
        w = load_workbook(BytesIO(blob),read_only=True,data_only=True)
        lang = frozen["language"]
        try:
            header = [r[1] for r in w["Summary"].values]
            self.assertEqual(header[4:9],[f'R{frozen["revision"]} · APPROVED',frozen["signature"],
                                           "2026-01-31",ROLES["prepare"],ROLES["review"]])
            self.assertEqual(header[0:3],[frozen["title"],frozen["fundName"],"2026-01-01 — 2026-01-31"])
            self.assertEqual(header[10:13],list(self.totals))
            self.assertTrue(header[15].endswith(" "+expected["election"]))
            ranges = {}
            for name,rows in tables.items():
                values = list(w[name].values)
                if name=="Capital":
                    values = [r[:2]+r[8:13] for r in values]
                    cols = ("Net NAV","Carry receivable") if lang=="en" else ("净权益","GP 模拟所得")
                    self.assertEqual(values[0][-2:],cols)
                self.assertCountEqual(values[1:],rows,name)
                # Strings masquerading as Excel amounts, formula blanks and booleans cannot pass.
                for row in values[1:]:
                    for value,template in zip(row,rows[0]):
                        if isinstance(template,Decimal):
                            self.assertIn(type(value),(float,int),name)
                ranges[name] = len(values)-1
            self.check_performance(w,4,frozen["fundName"])
            self.log(xlsx=lang,rowsVerified=ranges,netNAV=header[12],revision=frozen["revision"])
        finally:
            w.close()

    def check_performance(self,w,nav_column,fund):
        perf = list(w["Performance"].values)
        self.assertEqual(perf[0][nav_column],"NAV")
        expected = [("fund",fund,self.totals[2]),("GP","Test second beneficiary",0)]
        if "M" in self.ids:
            expected += [("LP","Test L",212.50),("LP","Test M",158.75),("GP","Test G",85),
                         ("project","First GP",300),("project","Second GP",210)]
        else:
            expected += [("LP","Test L",371.25),("GP","Test G",0),
                         ("project","First GP",250),("project","Second GP",175)]
        self.assertCountEqual([(r[0],r[1],r[nav_column]) for r in perf[1:]],expected)

    def check_shift_pdf(self, blob, frozen, tables):
        import pymupdf
        en = frozen["language"]=="en"
        titles = ["Capital 2/3","Carry pools","Carry positions","Carry terms","Carry tiers","Carry entries"] if en else [
                  "合伙人权益 2/3","项目分配池","项目分户权益","合同与受益方","分档分成测算","计提变动凭证"]
        wanted = dict(zip(titles,tables,strict=True))
        pages = {}
        def visible(x):
            return format(x,".2f") if isinstance(x,Decimal) else str(x)
        with pymupdf.open(stream=blob,filetype="pdf") as doc:
            self.assertEqual(doc.metadata["subject"],frozen["signature"])
            for page in doc:
                body = page.get_text()
                self.assertIn(frozen["signature"],body)
                self.assertIn(f'APPROVED / R{frozen["revision"]}'," ".join(body.split()))
                self.assertIn(frozen["fundName"],body)
                # Read complete rows on their common baseline, in left-to-right order.
                spans = [s for b in page.get_text("dict")["blocks"] for l in b.get("lines",[]) for s in l["spans"]]
                title = " ".join(" ".join(s["text"] for s in spans if s["size"]>=19).split())
                lines = {}
                for s in spans:
                    x,y = s["origin"]
                    if 120<y<545:
                        lines.setdefault(round(y),[]).append((x,s["text"]))
                rows = [tuple(value for x,value in sorted(lines[y])) for y in sorted(lines)]
                if page.number==0:
                    self.assertEqual(title,frozen["title"])
                    self.assertIn(("Period" if en else "期间","2026-01-01 — 2026-01-31"),rows)
                    self.assertIn(tuple(format(n,".2f") for n in self.totals),rows)
                    self.assertIn(("Prepared by" if en else "经办",ROLES["prepare"]),rows)
                    self.assertIn(("Approved by" if en else "核准",ROLES["review"]),rows)
                if title not in wanted:
                    continue
                name = wanted[title]
                self.assertNotIn(name,pages)
                pages[name] = page.number+1
                if name=="Capital":
                    self.assertEqual(rows[0][-2:],("Net NAV","Carry receivable") if en else ("净权益","GP 模拟所得"))
                self.assertCountEqual(rows[1:],[tuple(map(visible,r)) for r in tables[name]],name)
            self.assertEqual(set(pages),set(tables))
            self.log(pdf=frozen["language"],pagesVerified=pages,totalPages=len(doc),revision=frozen["revision"])

    def check_operations_file(self, dt, expected):
        from openpyxl import load_workbook
        data = self.call("review","op_report",asof=dt)
        path = self.run_dir/f"{self.file_prefix}-operations.xlsx"
        with path.open("xb") as out:
            out.write(data)
        w = load_workbook(BytesIO(data),read_only=True,data_only=True)
        try:
            self.check_performance(w,6,"QA-"+self._testMethodName[5:])
            notes = dict(w["Notes"].values)
            self.assertEqual((notes["Closed through"],notes["Waterfall"]),(dt,"net "+expected["election"]))
            self.assertNotIn("Unresolved",notes)
            counts = {}
            for name,rows in self.shift_tables(expected,"en").items():
                if name=="Capital":
                    continue
                exported = list(w[name].values)[1:]
                self.assertCountEqual(exported,rows,name)
                counts[name] = len(exported)
            for name in ("Waterfall","Declared tiers"):
                self.assertEqual(len(list(w[name].values)),1,name)
            self.assertCountEqual([(r[1],r[3]) for r in w["Events"].values if r[2]=="carry_accrual"],
                                  [(DAY,53.75),(dt,42.50)])
            self.log(file=path.name,sha256=sha256(data).hexdigest(),netNAV=self.totals[2],asof=dt,
                     rowsVerified=counts,noDeclarations=True)
        finally:
            w.close()

    def close_clean(self, month, months):
        pre,_ = self.check_period(month,months)
        self.assertEqual((pre["hardStops"],pre["warnings"],pre["carryDelta"]),([],[],0))
        self.call("review","close",**self.close_args(pre))
        after = self.call("read","ledger",month=month)
        self.assertEqual((after["cutoff"],after["signature"]),(pre["end"],pre["signature"]))
        self.log(closed=month,through=after["cutoff"],posted=after["postedCount"])

    def cross_month_block(self, jan, months, *, confirm):
        # Both historical failures used a valid February preview with a clean February balance.
        before = self.call("read","financials",month="2026-01")
        self.assertIsNone(before["lock"])
        self.assertEqual(before["carryDetail"]["hardStops"],jan["hardStops"])
        feb,report = self.check_period("2026-02",months)
        self.assertEqual((report["carryDetail"]["hardStops"],feb["carryDelta"]),([],0))
        expected = ["2026-01 · "+s for s in jan["hardStops"]]
        self.assertEqual(feb["hardStops"],expected)
        self.assertEqual(feb["priorChecks"][-1]["hard"],expected)
        if confirm:
            self.assertTrue(any(s.startswith("Missing marks") for s in feb["warnings"]))
        else:
            self.assertEqual(feb["warnings"],expected)
        args = self.close_args(feb)
        for extra in ({},{"acceptWarnings":confirm},
                      {"acceptWarnings":True,"hardStops":[],"warnings":[],"priorChecks":[]}):
            error = self.call("review","close",409,**args,**extra)["error"]
            self.assertEqual(error," | ".join(expected))
            self.log(rejectedMonth="2026-02",client=extra,reason=error,status=409)
        again = self.call("review","ledger",month="2026-02",precheck=True)
        self.assertEqual(again,feb)
        for month in ("2026-01","2026-02"):
            self.assertIsNone(self.call("read","financials",month=month)["lock"])
        return feb

    def submit_closed(self, month, cutoff, opening, closing):
        r = self.call("prepare","financials",month=month)
        self.assertEqual((r["lock"]["cutoff"],r["blockers"],r["carryDetail"]["hardStops"]),(cutoff,[],[]))
        self.assertEqual(tuple(r["income"][k] for k in ("opening","closing","diff")),(opening,closing,0))
        self.assertEqual((r["cash"]["diff"],r["balance"]["net"]),(0,closing))
        item = self.call("prepare","financial_submit",month=month,signature=r["signature"])
        self.assertEqual((item["status"],item["signature"]),("pending",r["signature"]))
        view = self.call("review","financial_view",id=item["id"])
        self.assertEqual(view["carryDetail"],r["carryDetail"])
        self.log(submitted=month,through=cutoff,opening=opening,closing=closing,
                 valuationChange=r["income"]["valuationChange"],status=item["status"])
        return r

    def project_mark(self, pid, day):
        proj = by(self.state(day)["projects"])[pid]
        return proj["valuation"],proj["value"]

    def test_february_soft_warning(self):
        self.fund({"L":"100"})
        self.close_clean("2025-12",[])
        p = self.op("project",DAY,name="Missing January mark",approval="IC",instrument="Equity",
                    contract="SPA",conditions="Closed",limit="100000")["id"]
        self.basis(self.buy(p,dt="2026-01-02"),"2026-01-02")
        jan,_ = self.check_period("2026-01",[])
        self.assertEqual(jan["cutoff"],"2025-12-31")
        self.assertTrue(any(s.startswith("Liquidation incomplete") for s in jan["hardStops"]))
        failure = self.call("review","close",409,**self.close_args(jan),acceptWarnings=True)
        self.assertEqual(failure["error"]," | ".join(jan["hardStops"]))
        end = "2026-01-31"
        self.call("prepare","op_preview",data=self.data("mark",end,project=p,amount="100"))
        self.op("mark","2026-02-01",project=p,amount="100")
        self.assertIn("Later trade",self.reject(409,"mark",end,project=p,amount="100")["error"])
        feb = self.cross_month_block(jan,["2026-01"],confirm=True)
        later = self.project_mark(p,"2026-02-28")
        self.assertEqual(later,("2026-02-01",10000))
        # Distinct values make an accidental overwrite visible in NAV and in period movement.
        fields = dict(project=p,amount="91.23",priorMark="yes")
        fixed = self.op("mark",end,**fields)
        self.assertEqual((fixed["priorMark"],fixed["lines"]),({"next":"2026-02-01","count":1},[]))
        self.assertEqual(self.project_mark(p,end),(end,9123))
        self.assertEqual(self.project_mark(p,"2026-02-28"),later)
        self.assertIn("Duplicate valuation",self.reject(409,"mark",end,**fields)["error"])
        refreshed,_ = self.check_period("2026-02",["2026-01"])
        self.assertEqual((refreshed["signature"],refreshed["postedCount"]),(feb["signature"],feb["postedCount"]))
        self.assertNotEqual(refreshed["precheck"],feb["precheck"])
        self.assertNotEqual(refreshed["priorChecks"][0]["hash"],feb["priorChecks"][0]["hash"])
        stale = self.call("review","close",409,**self.close_args(feb),acceptWarnings=True)
        self.assertIn("Review changed",stale["error"])
        self.log(repairedMark=fixed["amount"],priorMark=fixed["priorMark"],februaryMark=later,
                 stalePrecheck=stale["error"])
        self.close_clean("2026-02",["2026-01"])
        self.assertIn("已锁期间",self.reject(409,"mark",end,**fields)["error"])
        jan_report = self.submit_closed("2026-01","2026-02-28",10000,9123)
        feb_report = self.submit_closed("2026-02","2026-02-28",9123,10000)
        self.assertEqual((jan_report["income"]["valuationChange"],feb_report["income"]["valuationChange"]),
                         (-877,877))
        self.assertEqual(self.project_mark(p,"2026-02-28"),later)

    def rebook_shift(self, a, b, dt, *, reverse=False):
        v = self.op("carry_accrual",dt)
        self.assertEqual((v["prior"],v["target"],v["amount"],v["delta"]),(5375,5375,4250,0))
        old,new = (3750,1625) if reverse else (1625,3750)
        expected = [(a,self.ids["G"],old,new-old,new),(b,self.ids["G2"],new,old-new,old)]
        self.assertCountEqual([tuple(r[k] for k in ("project","gp","prior","delta","target"))
                               for r in v["rows"]],expected)
        s = self.check_nav(42500,5375,5375,dt)
        self.assertEqual([by(s["pools"])[pid]["provision"] for pid in (a,b)],[new,old])
        gl = self.ledger(dt[:7],预提业绩报酬=-5375,业绩报酬费用=5375)
        entry = by(gl["entries"],"item")[v["id"]]
        lines = [(pid,gp,account,"D" if n>0 else "C",abs(n)) for pid,gp,_,diff,_ in expected
                 for account,n in (("业绩报酬费用",diff),("预提业绩报酬",-diff))]
        self.assertCountEqual([tuple(l[k] for k in ("project","gp","account","dr_cr","amount_cents"))
                               for l in entry["lines"]],lines)
        if reverse:
            self.assertEqual((gl["debit"],gl["credit"],len(gl["entries"])),(4250,4250,1))
        report = self.call("read","financials",month=dt[:7])
        self.assertEqual([by(report["capital"],"code")[gp]["carryIn"] for gp in ("G","G2")],[new,old])
        changes = [r for r in report["carryDetail"]["movements"] if r["seq"]==entry["seq"]]
        self.assertCountEqual([(r["project"],r["gp"],r["prior"],r["delta"],r["target"]) for r in changes],
                              [(a,"G",old,new-old,new),(b,"G2",new,old-new,old)])
        self.log(shift=dt,seq=entry["seq"],gpBalances=[new,old],adjustments=[new-old,old-new],
                 provision=s["carryBalance"],lines=len(lines),net=s["navBridge"]["net"])

    def test_january_shift_reversed_in_february(self):
        a,b,dt = self.paired_gp_shift()
        jan,_ = self.check_period("2026-01",["2025-12"])
        self.assertEqual((jan["cutoff"],jan["carryDelta"]),("",0))
        self.assertTrue(any(s.startswith("Rebook by deal") for s in jan["hardStops"]))
        refused = self.call("review","close",409,**self.close_args(jan),acceptWarnings=True)
        self.assertEqual(refused["error"]," | ".join(jan["hardStops"]))
        for pid,value in ((a,"175"),(b,"250")):
            self.op("mark","2026-02-01",project=pid,amount=value)
        preview = self.call("prepare","op_preview",data=self.data("carry_accrual",dt))
        self.assertEqual((preview["amount"],preview["delta"]),(4250,0))
        feb = self.cross_month_block(jan,["2025-12","2026-01"],confirm=False)
        self.rebook_shift(a,b,dt)
        self.call("review","close",409,**self.close_args(feb),acceptWarnings=True)
        # Correcting January moves the outstanding adjustment to February, even though net Carry is unchanged.
        mid,_ = self.check_period("2026-02",["2025-12","2026-01"])
        self.assertTrue(all(not x["hard"] for x in mid["priorChecks"]))
        self.assertEqual((mid["hardStops"],mid["carryDelta"]),(jan["hardStops"],0))
        self.close_clean("2026-01",["2025-12"])
        saved = self.call("review","financials",month="2026-01")
        blocked,_ = self.check_period("2026-02",[])
        self.assertEqual((blocked["cutoff"],blocked["hardStops"]),(dt,jan["hardStops"]))
        refusal = self.call("review","close",409,**self.close_args(blocked),acceptWarnings=True)
        self.assertEqual(refusal["error"]," | ".join(jan["hardStops"]))
        self.rebook_shift(a,b,"2026-02-28",reverse=True)
        self.close_clean("2026-02",[])
        self.assertEqual(self.call("review","financials",month="2026-01"),saved)
        jan_report = self.submit_closed("2026-01",dt,20000,37125)
        feb_report = self.submit_closed("2026-02","2026-02-28",37125,37125)
        self.assertEqual(jan_report["signature"],saved["signature"])
        self.assertEqual([len(r["carryDetail"]["movements"]) for r in (jan_report,feb_report)],[4,2])
        self.assertEqual([self.project_mark(pid,"2026-02-28") for pid in (a,b)],
                         [("2026-02-01",17500),("2026-02-01",25000)])

    def reject_prior_mark(self, p, day, reason="Prior month-end marks only"):
        error = self.reject(409,"mark",day,project=p,priorMark="yes",amount="91.23")["error"]
        self.assertIn(reason,error)
        self.log(priorRejected=day,reason=error,status=409)

    def test_prior_mark_changes_only_historical_digest(self):
        self.fund({"L":"100"})
        p = self.project("History only")
        self.basis(self.buy(p))
        # Pending marks cannot anchor a cumulative close or qualify as a later valuation.
        waiting = self.pending(self.data("mark","2025-11-30",project=p,amount="89"))
        self.reject_prior_mark(p,"2025-10-31")
        self.op("mark","2025-12-31",project=p,amount="100")
        self.op("mark","2026-02-01",project=p,amount="99")
        self.op("mark","2026-02-28",project=p,amount="100")
        months = ["2025-12","2026-01","2026-02"]
        old,r1 = self.check_period("2026-03",months)
        self.assertEqual(old["warnings"],[])
        self.call("prepare","op_void",**waiting,note="Withdraw synthetic pending mark")
        self.reject_prior_mark(p,"2026-01-30")
        repair = self.op("mark","2026-01-31",project=p,amount="91.23",priorMark="yes")
        self.assertEqual(repair["priorMark"],{"count":2,"next":"2026-02-01"})
        self.assertEqual(self.project_mark(p,"2026-02-01"),("2026-02-01",9900))
        self.assertEqual(self.project_mark(p,"2026-02-28"),("2026-02-28",10000))
        new,r2 = self.check_period("2026-03",months)
        self.assertEqual((new["signature"],r2["signature"]),(old["signature"],r1["signature"]))
        changed = [x["month"] for x,y in zip(new["priorChecks"],old["priorChecks"],strict=True) if x!=y]
        self.assertEqual(changed,["2026-01"])
        self.assertNotEqual(old["precheck"],new["precheck"])
        for invalid in (old["precheck"],r2["signature"]):
            args = dict(self.close_args(new),precheck=invalid)
            self.assertIn("Review changed",self.call("review","close",409,**args,acceptWarnings=True)["error"])
        self.log(changedMonths=changed,sameLedger=True,sameCurrentReport=True,laterMarks=repair["priorMark"])
        self.close_clean("2026-03",months)
        self.reject_prior_mark(p,"2025-11-30","已锁期间")

    def test_prior_mark_rechecked_at_submit_and_review(self):
        self.fund({"L":"100"})
        p = self.project("Later project event")
        self.basis(self.buy(p))
        self.reject_prior_mark(p,"2026-01-31")
        self.op("mark","2026-02-01",project=p,amount="100")
        d = self.data("mark","2026-01-31",project=p,amount="90",priorMark="yes")
        initial = self.call("prepare","op_preview",data=d)
        self.op("mark","2026-02-10",project=p,amount="101")
        stale = self.call("prepare","op_submit",409,data=d,signature=initial["signature"])
        self.assertIn("Preview expired",stale["error"])
        waiting = self.pending(d)
        self.op("dividend","2026-02-11",project=p,amount="1",bank="AFTER-MARK")
        failed = self.call("review","op_review",409,**waiting,accept=True)
        self.assertIn("Prior month-end marks only",failed["error"])
        self.reject_prior_mark(p,"2026-01-31")
        self.call("prepare","op_void",**waiting,note="Withdraw synthetic pending mark")
        self.assertIsNone(self.project_mark(p,"2026-01-31")[1])
        self.assertEqual(self.project_mark(p,"2026-02-28"),("2026-02-10",10100))
        self.log(staleSubmit=stale["error"],conflictingReview=failed["error"])

    def test_prior_mark_blocked_by_subsequent_carry(self):
        self.fund({"L":"100"},terms={"L":schedule(h="0")})
        p = self.project("Subsequent accrual")
        self.basis(self.buy(p))
        self.op("mark","2026-02-01",project=p,amount="175")
        self.call("prepare","op_preview",data=self.data("mark","2026-01-31",project=p,amount="100",priorMark="yes"))
        self.assertEqual(self.op("carry_accrual","2026-02-02")["delta"],1625)
        self.reject_prior_mark(p,"2026-01-31","Later Carry entry")
        self.assertEqual(self.op("carry_release","2026-02-03")["delta"],-1625)
        self.reject_prior_mark(p,"2026-01-31","Later Carry entry")
        self.assertIsNone(self.project_mark(p,"2026-01-31")[1])
        self.check_nav(17500,0,1625,"2026-02-28")

    def test_first_distribution_anchor_and_prior_mark_guard(self):
        self.fund({"L":"151"})
        p = self.project("Common distribution")
        self.op("distribution",DAY,project="@reserve",amount="50")
        self.basis(self.buy(p,dt="2026-01-02"),"2026-01-02")
        self.op("mark","2026-02-01",project=p,amount="100")
        feb,_ = self.check_period("2026-02",["2026-01"])
        self.assertTrue(any(s.startswith("2026-01 · Liquidation incomplete") for s in feb["hardStops"]))
        self.call("prepare","op_preview",data=self.data("mark","2026-01-31",project=p,amount="90",priorMark="yes"))
        self.op("distribution","2026-02-02",project="@reserve",amount="1")
        self.reject_prior_mark(p,"2026-01-31")
        self.assertIsNone(self.project_mark(p,"2026-01-31")[1])
        self.assertEqual(self.project_mark(p,"2026-02-28"),("2026-02-01",10000))

    def test_first_accrual_anchors_without_marks(self):
        self.fund({"L":"100"},terms={"L":schedule(h="0")})
        p = self.project("Accrual anchor")
        lot = self.buy(p)
        self.basis(lot)
        self.sell(p,lot,"250")
        self.assertEqual(self.op("carry_accrual",DAY)["target"],3750)
        self.close_clean("2026-02",["2026-01"])
        self.check_nav(25000,3750,3750,"2026-02-28")


if __name__ == "__main__":
    unittest.main(verbosity=2)
