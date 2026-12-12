"""Check JE source parity. --pack updates only the two compressed source literals.

This intentionally does not refresh approved hashes or numeric fixtures.
Run it with Python 3.11+ from any working directory.
"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import zlib

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "app/engines/je_guard.py"
SRC = ROOT / "source/je"


def one(blob, regex):
    hits = re.findall(regex, blob, re.M)
    if len(hits) != 1:
        raise SystemExit("Expected exactly one embedded source section")
    return hits[0]


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--pack", action="store_true", help="rewrite the two embedded literals only")
    args = cli.parse_args()
    original = MODULE.read_bytes()
    packed_js = one(original, rb"^REPLAY_CODE_B64 = '([^']+)'")
    packed_rules = one(original, rb"^DEFAULT_POLICIES=json.loads\(base64.b64decode\('([^']+)'")
    js = (SRC / "replay.js").read_bytes()
    rules = (SRC / "policies.json").read_bytes()
    if not js.decode("utf-8").strip() or not json.loads(rules).get("rules"):
        raise SystemExit("Empty source or missing policies")
    if args.pack:
        bundled = original.replace(packed_js, base64.b64encode(zlib.compress(js, 9)), 1)
        bundled = bundled.replace(packed_rules, base64.b64encode(rules), 1)
        if bundled != original:
            MODULE.write_bytes(bundled)
            print("Repacked JE source. Review the diff and requalify affected paths.")
    elif js != zlib.decompress(base64.b64decode(packed_js, validate=True)) or \
            rules != base64.b64decode(packed_rules, validate=True):
        raise SystemExit("Embedded JE source is out of date")
    print("Replay source SHA-256", hashlib.sha256(js).hexdigest())
    pins = json.loads((ROOT / "je-lock.json").read_bytes())["port"]
    changed = [p for p, h in pins.items() if hashlib.sha256((ROOT / p).read_bytes()).hexdigest() != h]
    if changed:
        raise SystemExit("Unreviewed module hash changes: " + ", ".join(changed))
    print("Source and locked modules match.")


if __name__ == "__main__":
    main()
