"""Read-only checks on the synthetic spreadsheets. No desktop Excel needed."""
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
import json
import sys
from xml.etree import ElementTree as XML
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "app"), str(ROOT / "app/engines")]
import group_excel
import group_model

EX = ROOT / "examples"


def check(condition, label):
    if not condition:
        raise ValueError(label)


def xml_rows(book, n):
    with ZipFile(book) as archive:
        sheet = XML.fromstring(archive.read(f"xl/worksheets/sheet{n}.xml"))
    return {c.get("r"): c for c in sheet.findall(".//{*}c")}


def value(cells, cell):
    return cells[cell].findtext("{*}v")


def verify_quay():
    data = (EX / "Quay-Input.xlsx").read_bytes()
    case = group_excel.read(data)
    reviewed = EX / "Quay-Reviewed.xlsx"
    cells = xml_rows(reviewed, 1)
    check("".join(cells["B9"].itertext()) == sha256(data).hexdigest(), "source checksum")
    base = group_model.calculate(case)
    check(len(base["journal"]) == 13, "journal count")
    for field, amount in {"assets": 37420000, "profit": 2920000, "ownerProfit": 1940000,
                          "nciProfit": 980000, "unrealized": 330000, "released": 20000,
                          "goodwill": 500000}.items():
        check(base["summary"][field] == 100 * amount, field)
    output = []
    for pct in (0, 25, 50, 75, 100):
        # Beacon resells at transfer price. Keep entity profit constant, vary the
        # portion of Sail's margin that is realized outside the group.
        trial = group_excel.read(data)
        rows = trial["lines"]
        lot = next(x for x in rows if x["kind"] == "BUY_HELD" and x["ref"] == "G-2")
        sold = lot["amount"] * pct // 100
        if sold:
            lot["amount"] -= sold
            if not lot["amount"]:
                rows.remove(lot)
            rows.append(dict(lot, account="B-COST", kind="BUY_SOLD", amount=sold))
            rows.append(dict(lot, account="B-SALE", kind="REVENUE", amount=-sold, ref="", peer=""))
            next(x for x in rows if x["kind"] == "CASH" and x["entity"] == "BEACON")["amount"] += sold
        s = group_model.calculate(trial)["summary"]
        observed = {k: s[k] // 100 for k in ("profit", "ownerProfit", "nciProfit", "unrealized")}
        for k, expected in {"profit": 2920000 + pct * 1000, "ownerProfit": 1940000 + pct * 600,
                            "nciProfit": 980000 + pct * 400, "unrealized": 330000 - pct * 1000}.items():
            check(s[k] == expected * 100, f"G-2 external sale {pct}% / {k}")
        output.append(dict(externalPct=pct, **observed))
    return output


def verify_keel():
    f = EX / "Keel-Carry.xlsx"
    cells = xml_rows(f, 2)
    check(value(xml_rows(f, 1), "C5") == "2500000", "baseline")
    formulae = [x for n in (1, 2) for x in xml_rows(f, n).values() if x.find("{*}f") is not None]
    check(len(formulae) == 144 and all(x.get("t") != "e" and x.findtext("{*}v") for x in formulae),
          "cached formula results")
    scenarios = json.loads((EX / "keel.json").read_bytes())
    expected = {s["saleCNY"]: s for s in scenarios}
    check(len(expected) == 14, "14 unique exits")
    for row in range(16, 30):
        amount = int(value(cells, f"C{row}"))
        s = expected.pop(amount)
        nums = [sum(s["driftBandCents"]), s["pineCents"], s["carryCents"], s["netCents"], *s["dueCents"]]
        for column, target in zip("DEFGHIJ", nums, strict=True):
            check(Decimal(value(cells, column + str(row))) * 100 == target, f"{amount} / {column}")
    check(not expected, "all exits accounted for")


if __name__ == "__main__":
    verify_keel()
    results = verify_quay()
    check(results == json.loads((EX / "quay.json").read_bytes()), "Quay fixture mismatch")
    print("PASS | 144 cached formulas, 14 Keel exits, 98 amounts, 13 eliminations, 5 Quay resales")
