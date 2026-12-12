"""Synthetic, independent Carry 0.8 oracle. No application, network or database imports.

All arithmetic uses Decimal yuan. Only the JSON boundary changes amounts to fen.
Run python -I -B tests/carry_oracle08.py [--emit | --json] from chengxu.
"""
from argparse import ArgumentParser
from calendar import isleap
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal as D, ROUND_HALF_UP, localcontext
import json
from pathlib import Path

ZERO, CENT = D(0), D(".01")
START, END = "2025-01-01", "2026-01-01"
STANDARD = (("1.5", "20"), ("2", "25"), (None, "30"))
SECOND = (("1.5", "15"), ("2", "20"), (None, "25"))


def cents(x):
    return x.quantize(CENT, rounding=ROUND_HALF_UP)


def equal(got, want, label):
    if got != want:
        raise AssertionError(f"{label}: {got!r} != {want!r}")


def require(ok, label):
    if not ok:
        raise ValueError(label)


@dataclass(frozen=True)
class Terms:
    hurdle: str = "8"
    catch: str = "0"                 # GP share of the catch-up layer, in percent
    days: str = "ACT365"
    compound: bool = False
    bands: tuple = STANDARD           # cumulative MOIC cap, marginal percent
    gp: str = "G"
    waived: bool = False
    self_investment: bool = False

    def __post_init__(self):
        require(self.days in ("ACT365", "ACT360", "ACTACT"), "day count")
        require(0 <= D(self.hurdle) <= 100 and self.gp, "hurdle or beneficiary")
        require(self.bands and self.bands[-1][0] is None, "open final band")
        previous = D(1)
        for i, (cap, rate) in enumerate(self.bands):
            require(0 <= D(rate) < 100, "rate")
            if cap is None:
                require(i == len(self.bands)-1, "open intermediate band")
            else:
                require(D(cap) > previous, "increasing caps")
                previous = D(cap)
        require(D(self.catch) == 0 or D(self.bands[0][1]) < D(self.catch) <= 100, "catch share")

    def rates(self):
        return [ZERO if self.waived or self.self_investment else D(rate)/100
                for _, rate in self.bands]


def segments(a, b, convention):
    """Yield actual days and annual denominator for [a,b)."""
    a, b = date.fromisoformat(a), date.fromisoformat(b)
    require(a <= b, "decreasing dates")
    while a < b:
        end = min(b, date(a.year+1, 1, 1)) if convention == "ACTACT" else b
        denom = (366 if isleap(a.year) else 365) if convention == "ACTACT" else int(convention[3:])
        yield (end-a).days, denom
        a = end


def earned(terms, lots, paid, day):
    """Replay actual investments and actual returns only. Round earned-to-date once."""
    if terms.self_investment:
        return ZERO
    events = [(dt, n, ZERO) for dt, n in lots]
    events.extend((dt, -p, -h) for dt, p, h in paid)
    events.append((day, ZERO, ZERO))
    events.sort(key=lambda event: event[0])
    basis = unpaid = total = ZERO
    rate = D(terms.hurdle)/100
    prior = events[0][0]
    # Common denominator keeps exact half-fen ties intact even for ACT/ACT.
    common = 365*366 if terms.days == "ACTACT" else int(terms.days[3:])
    for dt, flow, pref_cash in events:
        for days, denom in segments(prior, dt, terms.days):
            if terms.compound:
                gain = (basis + max(unpaid, ZERO))*((1+rate)**(D(days)/denom)-1)
                total += gain
                unpaid += gain
            else:
                total += basis * days * (common//denom) * rate
        basis += flow
        require(basis >= 0, "negative principal")
        unpaid += pref_cash
        prior = dt
    return cents(total if terms.compound else total/common)


@dataclass
class Position:
    gross: D = ZERO
    layer: D = ZERO
    bases: tuple = ()
    paid: list = field(default_factory=list)  # (day, principal, preference) declarations
    provision: D = ZERO


def quote(t, pos, lots, day, gross):
    """Hypothetical additional gross, without changing any booked state."""
    capital = sum(n for _, n in lots)
    returned = sum((p for _, p, _ in pos.paid), ZERO)
    preferred = sum((h for _, _, h in pos.paid), ZERO)
    accrual = earned(t, lots, pos.paid, day)
    principal = min(gross, capital-returned)
    pref = min(gross-principal, max(ZERO, accrual-preferred))
    free = gross-principal-pref
    rates, share = t.rates(), D(t.catch)/100
    layer = ZERO
    if share and rates[0]:
        full = cents((preferred+pref)*rates[0]/(share-rates[0]))
        layer = min(free, max(ZERO, full-pos.layer))
    catch = cents((pos.layer+layer)*share)-cents(pos.layer*share)

    # Only residual gross earns marginal fees. Earlier layers still occupy MOIC space.
    end = pos.gross + gross
    cursor = end - (free-layer)
    old = pos.bases or (ZERO,)*len(t.bands)
    bands = []
    for (cap, _), rate, before in zip(t.bands, rates, old, strict=True):
        stop = end if cap is None else min(end, capital*D(cap))
        used = max(ZERO, stop-cursor)
        after = before + used
        prior, target = cents(before*rate), cents(after*rate)
        bands.append(dict(basisPrior=before, basis=used, basisTotal=after,
                          carryPrior=prior, carry=target-prior, carryTotal=target))
        cursor += used
    equal(cursor, end, "all residual allocated")
    fee = catch + sum(b["carry"] for b in bands)
    require(ZERO <= fee <= gross, "carry outside gross")
    return dict(invested=capital, priorGross=pos.gross, gross=gross, cumulativeGross=end,
                moic=format(end/capital, "f"), priorPrincipal=returned,
                principal=principal, outstanding=capital-returned-principal,
                earned=accrual, priorPref=preferred, preferred=pref, unpaidPref=accrual-preferred-pref,
                priorLayer=pos.layer, layer=layer, catchGP=catch, bands=bands, carry=fee,
                carryTotal=cents((pos.layer+layer)*share)+sum(b["carryTotal"] for b in bands),
                net=gross-fee, gp=t.gp)


def allocate(pool, weights):
    """Largest remainders in fen. Synthetic holder IDs break equal remainders."""
    total = sum(weights.values())
    require(total > 0 and pool >= 0 and pool == cents(pool), "invalid pool or missing funding")
    parts = {key: divmod(pool*100*w, total) for key, w in weights.items()}
    count = int(pool*100-sum(n for n, _ in parts.values()))
    extra = sorted(parts, key=lambda key: (-parts[key][1], key))[:count]
    return {key: (n + (key in extra))/100 for key, (n, _) in parts.items()}


class Book:
    """The key is (project or whole fund, interest). Terms are frozen per fixture."""

    def __init__(self, lots, terms, scope="project"):
        require(scope in ("project", "fund"), "scope")
        self.scope, self.lots, self.terms = scope, lots, terms
        self.positions, self.last = {}, {}
        for project, key, dt, n in lots:
            date.fromisoformat(dt)
            require(project and project != "*" and key in terms, "missing terms or project")
            require(D(n) > 0 and cents(D(n)) == D(n), "investment")
            require(terms[key].self_investment == (key == terms[key].gp), "beneficiary identity")

    def step(self, kind, project, day, amount):
        require((project == "*") == (self.scope == "fund"), "mixed scope")
        require(kind in ("mark", "declare", "final"), "event")
        require(day >= self.last.get(project, ""), "backdating")
        require(kind == "mark" or D(amount) > 0, "empty distribution")
        grouped = {}
        for deal, key, dt, n in self.lots:
            if (project == "*" or deal == project) and dt <= day:
                grouped.setdefault(key, []).append((dt, D(n)))
        weights = {key: sum(n for _, n in ls) for key, ls in grouped.items()}
        split = allocate(D(amount), weights)
        rows, due = {}, {}
        for key, gross in split.items():
            pos = self.positions.setdefault((project, key), Position())
            row = quote(self.terms[key], pos, grouped[key], day, gross)
            if kind == "mark":
                target = row["carry"]
            else:
                target = ZERO if kind == "final" else max(ZERO, pos.provision-row["carry"])
                pos.gross = row["cumulativeGross"]
                pos.layer += row["layer"]
                pos.bases = tuple(b["basisTotal"] for b in row["bands"])
                if row["principal"] or row["preferred"]:
                    # Interest accrues over dates, not intra-day sequence numbers.
                    # Tier bases and the row returned above still advance per event.
                    principal, pref = row["principal"], row["preferred"]
                    if pos.paid and pos.paid[-1][0] == day:
                        _, p, h = pos.paid.pop()
                        principal += p
                        pref += h
                    pos.paid.append((day, principal, pref))
            row.update(prior=pos.provision, target=target, delta=target-pos.provision)
            pos.provision = target
            rows[key] = row
            due[key] = due.get(key, ZERO)+row["net"]
            due[row["gp"]] = due.get(row["gp"], ZERO)+row["carry"]
        self.last[project] = day
        equal(sum(due.values()), D(amount), "gross = net + beneficiaries")
        return dict(rows=rows, hypotheticalDue=due if kind == "mark" else {},
                    due={} if kind == "mark" else due,
                    carry=sum(r["carry"] for r in rows.values()),
                    delta=sum(r["delta"] for r in rows.values()),
                    balance=sum(p.provision for p in self.positions.values()))

# Hand calculations. Each row has 4 priority amounts, N marginal bases, N marginal
# charges, Carry and own net. Optional suffix = prior provision, delta, target.
FULL = "100 8 0 0   42 50 50   8.40 12.50 15   35.90 214.10"
AT150 = "100 8 0 0   42 0 0   8.40 0 0   8.40 141.60"
AT175 = "100 8 0 0   42 25 0   8.40 6.25 0   14.65 160.35"
LOSS = "90 0 0 0   0 0 0   0 0 0   0 90"
DEFAULT_LOTS = (("A", "L", START, "100"),)
NO_PREF = Terms(hurdle="0")
GP = Terms(self_investment=True)


def event(pool, expected, *, kind="declare", deal="A", day=END, due=None, balance=None):
    return ((kind, deal, day, pool), {"L": expected} if isinstance(expected, str) else expected,
            due, balance)


def examples():
    cases = {}

    def add(name, *steps, terms=Terms(), lots=DEFAULT_LOTS, scope="project"):
        if isinstance(terms, Terms):
            terms = {"L": terms}
        require(name not in cases, "duplicate fixture")
        cases[name] = (scope, lots, terms, steps)

    add("full", event("250", FULL, kind="final"))
    add("parts",
        event("60", "60 0 0 0   0 0 0   0 0 0   0 60"),
        event("45", "40 5 0 0   0 0 0   0 0 0   0 45"),
        event("4", "0 3 0 0   1 0 0   .20 0 0   .20 3.80"),
        event("41", "0 0 0 0   41 0 0   8.20 0 0   8.20 32.80"),
        event("25", "0 0 0 0   0 25 0   0 6.25 0   6.25 18.75"),
        event("27", "0 0 0 0   0 25 2   0 6.25 .60   6.85 20.15"),
        event("48", "0 0 0 0   0 0 48   0 0 14.40   14.40 33.60", kind="final"))
    add("catch100", event("250", "100 8 2 2   40 50 50   8 12.50 15   37.50 212.50"),
        terms=Terms(catch="100"))
    add("catch100-parts",
        event("109", "100 8 1 1   0 0 0   0 0 0   1 108"),
        event("141", "0 0 1 1   40 50 50   8 12.50 15   36.50 104.50"),
        terms=Terms(catch="100"))
    add("catch50", event("250", "100 8 5.33 2.67   36.67 50 50   7.33 12.50 15   37.50 212.50"),
        terms=Terms(catch="50"))
    add("catch50-parts",
        event("108.01", "100 8 .01 .01   0 0 0   0 0 0   .01 108"),
        event(".01", "0 0 .01 0   0 0 0   0 0 0   0 .01"),
        event("141.98", "0 0 5.31 2.66   36.67 50 50   7.33 12.50 15   37.49 104.49"),
        terms=Terms(catch="50"))
    add("round-under",
        event("100.02", "100 0 0 0   .02 0 0   0 0 0   0 100.02"),
        event(".01", "0 0 0 0   .01 0 0   .01 0 0   .01 0"), terms=NO_PREF)
    add("round-over",
        event("100.03", "100 0 0 0   .03 0 0   .01 0 0   .01 100.02"),
        event(".03", "0 0 0 0   .03 0 0   0 0 0   0 .03"), terms=NO_PREF)
    add("bands-round-separately", event("2.02", "1 0 0 0   .50 .50 .02   .10 .13 .01   .24 1.78"),
        terms=NO_PREF, lots=(("A", "L", START, "1"),))
    add("fractional-cap", event("150.03", "100.01 0 0 0   50.005 .015 0   10 0 0   10 140.03"),
        terms=NO_PREF, lots=(("A", "L", START, "100.01"),))
    for amount, golden in (
        ("149.99", "100 8 0 0   41.99 0 0   8.40 0 0   8.40 141.59"),
        ("150.00", AT150),
        ("150.01", "100 8 0 0   42 .01 0   8.40 0 0   8.40 141.61"),
        ("150.02", "100 8 0 0   42 .02 0   8.40 .01 0   8.41 141.61"),
        ("199.99", "100 8 0 0   42 49.99 0   8.40 12.50 0   20.90 179.09"),
        ("200.00", "100 8 0 0   42 50 0   8.40 12.50 0   20.90 179.10"),
        ("200.01", "100 8 0 0   42 50 .01   8.40 12.50 0   20.90 179.11"),
        ("200.02", "100 8 0 0   42 50 .02   8.40 12.50 .01   20.91 179.11"),
    ):
        add("limit-"+amount, event(amount, golden))
    add("pref-past-cap", event("250", "100 60 0 0   0 40 50   0 10 15   25 225"),
        terms=Terms(hurdle="60"))
    add("same-day", event("120", "100 0 0 0   20 0 0   4 0 0   4 116", day=START))
    add("act360", event("120", "100 8.11 0 0   11.89 0 0   2.38 0 0   2.38 117.62"),
        terms=Terms(days="ACT360"))
    add("actact", event("12000", "10000 800.47 0 0   1199.53 0 0   239.91 0 0   239.91 11760.09",
                        day="2028-10-15"), terms=Terms(days="ACTACT"),
        lots=(("A", "L", "2027-10-15", "10000"),))
    add("later", event("60", "60 0 0 0   0 0 0   0 0 0   0 60"),
        event("100", "40 11.20 0 0   38.80 10 0   7.76 2.50 0   10.26 89.74", day="2027-01-01"))
    add("compound", event("104", "100 4 0 0   0 0 0   0 0 0   0 104"),
        event("5", "0 4.32 0 0   .68 0 0   .14 0 0   .14 4.86", day="2027-01-01"),
        terms=Terms(compound=True))

    add("mixed", event("425", {
        "L": FULL, "M": "50 1.50 0 0   23.50 25 25   3.53 5 6.25   14.78 110.22",
        "W": "10 .80 0 0   4.20 5 5   0 0 0   0 25", "G": "10 0 0 0   5 5 5   0 0 0   0 25"},
        due={"L": "214.10", "M": "110.22", "W": "25", "G": "75.68"}),
        lots=DEFAULT_LOTS+(("A", "M", "2025-07-05", "50"), ("A", "W", START, "10"),
                           ("A", "G", START, "10")),
        terms={"L": Terms(), "M": Terms("6", days="ACT360", bands=SECOND),
               "W": Terms(waived=True, catch="100"), "G": GP})
    add("lots", event("250", {
        "L": "60 4 0 0   26 30 30   5.20 7.50 9   21.70 128.30",
        "M": "40 1.60 0 0   18.40 20 20   3.68 5 6   14.68 85.32"},
        due={"L": "128.30", "M": "85.32", "G": "21.70", "G2": "14.68"}),
        lots=(("A", "L", "2025-01-06", "40"), ("A", "L", "2025-07-05", "20"),
              ("A", "M", "2025-07-05", "40"), ("B", "M", START, "100")),
        terms={"L": Terms(days="ACT360"), "M": Terms(days="ACT360", gp="G2")})
    both = DEFAULT_LOTS+(("B", "L", START, "100"),)
    add("separate", event("250", FULL, kind="final"),
        event("50", "50 0 0 0   0 0 0   0 0 0   0 50", deal="B", kind="final"), lots=both)
    add("pooled", event("300", "200 16 0 0   84 0 0   16.80 0 0   16.80 283.20",
                        deal="*", kind="final"), scope="fund", lots=both)
    add("reprice", event("250", FULL+" | 0 35.90 35.90", kind="mark"),
        event("250", FULL+" | 35.90 0 35.90", kind="mark"),
        event("175", AT175+" | 35.90 -21.25 14.65", kind="mark"),
        event("90", LOSS+" | 14.65 -14.65 0", kind="mark"))
    add("separate-marks", event("250", FULL+" | 0 35.90 35.90", kind="mark", balance="35.90"),
        event("175", AT175+" | 0 14.65 14.65", kind="mark", deal="B", balance="50.55"),
        event("90", LOSS+" | 14.65 -14.65 0", kind="mark", deal="B", balance="35.90"),
        event("250", FULL+" | 35.90 -35.90 0", kind="final", balance="0"), lots=both)
    add("crystal", event("250", FULL+" | 0 35.90 35.90", kind="mark"),
        event("150", AT150+" | 35.90 -8.40 27.50"),
        event("100", "0 0 0 0   0 50 50   0 12.50 15   27.50 72.50 | 27.50 0 27.50", kind="mark"),
        event("10", "0 0 0 0   0 10 0   0 2.50 0   2.50 7.50 | 27.50 -25 2.50", kind="mark"),
        event("0", "0 0 0 0   0 0 0   0 0 0   0 0 | 2.50 -2.50 0", kind="mark"))
    add("final-loss", event("250", FULL+" | 0 35.90 35.90", kind="mark"),
        event("150", AT150+" | 35.90 -35.90 0", kind="final"))
    # Whole-fund controls from CASES-07. Single uncapped band, no fee capital.
    harbor = dict(scope="fund", lots=(("A", "L", START, "6000000"),
                                     ("A", "M", START, "3800000"), ("A", "G", START, "200000")),
                  terms={"L": Terms(bands=((None, "20"),)), "M": Terms("6", bands=((None, "15"),)),
                         "G": Terms(self_investment=True, bands=((None, "0"),))})
    add("harbor-365", event("15000000", {
        "L": "6000000 480000 0 0   2520000   504000   504000 8496000",
        "M": "3800000 228000 0 0   1672000   250800   250800 5449200",
        "G": "200000 0 0 0   100000   0   0 300000"},
        kind="final", deal="*", due={"L": "8496000", "M": "5449200", "G": "1054800"}), **harbor)
    add("harbor-395", event("15000000", {
        "L": "6000000 519452.05 0 0   2480547.95   496109.59   496109.59 8503890.41",
        "M": "3800000 246739.73 0 0   1653260.27   247989.04   247989.04 5452010.96",
        "G": "200000 0 0 0   100000   0   0 300000"},
        kind="final", deal="*", day="2026-01-31",
        due={"L": "8503890.41", "M": "5452010.96", "G": "1044098.63"}), **harbor)
    add("four", event("375", "100 8 0 0   17 25 50 175   1.70 3.75 10 52.50   67.95 307.05"),
        terms=Terms(bands=(("1.25", "10"), ("1.5", "15"), ("2", "20"), (None, "30"))))
    add("pref-half-fen", event("1.26", "1.25 .01 0 0   0 0 0   0 0 0   0 1.26", day="2025-01-19"),
        terms=Terms(days="ACT360"), lots=(("A", "L", START, "1.25"),))
    return cases

def verify_row(row, manual, label):
    parts = manual.split("|")
    priority = [row[k] for k in ("principal", "preferred", "layer", "catchGP")]
    bases = [b["basis"] for b in row["bands"]]
    charges = [b["carry"] for b in row["bands"]]
    amounts = priority + bases + charges + [row["carry"], row["net"]]
    equal(amounts, list(map(D, parts[0].split())), label)
    change = list(map(D, parts[1].split())) if len(parts) > 1 else [ZERO]*3
    equal([row[k] for k in ("prior", "delta", "target")], change, label+" provision")
    equal(sum(priority[:3])+sum(bases), row["gross"], label+" gross")
    equal(priority[3]+sum(charges), row["carry"], label+" fee")
    equal(row["gross"], row["net"]+row["carry"], label+" net")


def golden():
    result = {}
    for name, (scope, lots, terms, steps) in examples().items():
        book = Book(lots, terms, scope)
        trail, history = [], {}
        for i, (args, want, due, balance) in enumerate(steps, 1):
            kind, deal, day, amount = args
            label = f"{name}/{i}"
            out = book.step(*args)
            equal(set(out["rows"]), set(want), label+" owners")
            for key, manual in want.items():
                row = out["rows"][key]
                verify_row(row, manual, label+"/"+key)
                old = history.get((deal, key), (ZERO, ZERO))
                equal(row["priorGross"], old[0], label+" prior gross")
                equal(row["carryTotal"], old[1]+row["carry"], label+" cumulative fee")
                if kind != "mark":
                    history[deal, key] = (row["cumulativeGross"], row["carryTotal"])
            if due is not None:
                equal(out["due"], {k: D(v) for k, v in due.items()}, label+" due by owner")
            if balance is not None:
                equal(out["balance"], D(balance), label+" book balance")
            trail.append(dict(event=kind, deal=deal, day=day, pool=D(amount), expected=out))
        result[name] = dict(scope=scope, lots=[dict(deal=p, owner=k, day=d, invested=D(n))
                                              for p, k, d, n in lots],
                            terms={k: vars(t) for k, t in terms.items()}, steps=trail)
    return result


def split_checks():
    """P=1.00, 2.50 total. Every possible two-part split and a run in single fen."""
    count = 0
    for catch, total in (("0", ".36"), ("50", ".38"), ("100", ".38")):
        def replay(fen):
            book = Book((("A", "L", START, "1"),), {"L": Terms(catch=catch)})
            totals = [ZERO]*10
            for n in fen:
                row = book.step("declare", "A", END, D(n)/100)["rows"]["L"]
                amounts = [row[key] for key in ("principal", "preferred", "layer", "catchGP")]
                amounts += [b[key] for key in ("basis", "carry") for b in row["bands"]]
                totals = [a+b for a, b in zip(totals, amounts, strict=True)]
            equal(row["carryTotal"], D(total), f"split catch {catch}")
            return totals

        base = replay([250])
        for first in range(1, 250):
            equal(replay([first, 250-first]), base, f"split {catch}/{first}")
            count += 1
        equal(replay([1]*250), base, f"one fen x 250 catch {catch}")
        count += 1
    return count


def rejection_checks():
    bad = [
        lambda: Terms(bands=()),
        lambda: Terms(bands=(("1.5", "20"),)),
        lambda: Terms(bands=((None, "20"), (None, "25"))),
        lambda: Terms(bands=(("2", "20"), ("1.5", "25"), (None, "30"))),
        lambda: Terms(bands=(("2", "20"), ("2", "25"), (None, "30"))),
        lambda: Terms(bands=((None, "-1"),)),
        lambda: Terms(catch="20"),
        lambda: Terms(catch="19"),
        lambda: Terms(days="UNKNOWN"),
        lambda: Book(DEFAULT_LOTS, {}),
        lambda: Book(DEFAULT_LOTS, {"L": Terms()}).step("declare", "*", END, "250"),
        lambda: Book(DEFAULT_LOTS, {"L": Terms()}).step("declare", "B", END, "250"),
        lambda: Book(DEFAULT_LOTS, {"L": Terms()}).step("declare", "A", "2024-01-01", "1"),
        lambda: Book(DEFAULT_LOTS, {"L": Terms()}).step("declare", "A", END, ".001"),
        lambda: Book(DEFAULT_LOTS, {"L": Terms()}).step("declare", "A", END, "-1"),
    ]
    for i, attempt in enumerate(bad):
        try:
            attempt()
        except ValueError:
            continue
        raise AssertionError(f"invalid fixture accepted: {i}")
    return len(bad)


def fen(value):
    if not isinstance(value, D):
        raise TypeError(type(value).__name__)
    scaled = value*100
    return int(scaled) if scaled == int(scaled) else format(scaled.normalize(), "f")


def main():
    parser = ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--emit", action="store_true", help="create or verify .qa/carry-oracle08/golden08.json")
    mode.add_argument("--json", action="store_true", help="write the same JSON to stdout")
    args = parser.parse_args()
    with localcontext() as ctx:
        ctx.prec = 60
        ctx.rounding = ROUND_HALF_UP
        cases = golden()
        steps = [step for case in cases.values() for step in case["steps"]]
        stats = dict(cases=len(cases), events=len(steps), rows=sum(len(s["expected"]["rows"]) for s in steps),
                     split_checks=split_checks(), invalid_inputs=rejection_checks())
        data = dict(source="independent_decimal_oracle_only", unit="fen", rates="percent",
                    fractional_basis="exact decimal fen string", checks=stats, cases=cases)
        raw = json.dumps(data, default=fen, indent=2, sort_keys=True, allow_nan=False)+"\n"
    if args.json:
        print(raw, end="")
        return
    if args.emit:
        root = Path(__file__).resolve().parents[1]
        folder = root/".qa"/"carry-oracle08"
        require(root == Path.cwd() and folder.resolve() == folder, "run inside chengxu with local QA folder")
        folder.mkdir(parents=True, exist_ok=True)
        output = folder/"golden08.json"
        require(output.resolve() == output, "unexpected output link")
        if output.exists():
            require(output.read_bytes() == raw.encode("utf-8"), "existing golden file differs; preserved")
        else:
            with output.open("xb") as f:
                f.write(raw.encode("utf-8"))
    print("Decimal oracle self-check only", stats)


if __name__ == "__main__":
    main()
