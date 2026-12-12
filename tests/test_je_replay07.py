"""JE 0092 合成验收。由 je_engine_numbers07.cjs 传入内存候选，或直接运行本文件。"""
import base64
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest


REPO = Path(__file__).resolve().parents[1]
NODE_SHA = "9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de"
GUARD_SHA = "a727db31d4dd8f5e9bcee46634cee5c6ed47f6b1fe01a0053acc9a72cb8a902f"
PROGRAM_SHA = "a796e99d53fa7879de4a04204cb3a3f34f6cfde3cd9efc3ae7fc95f6510ea9d2"


def checked(path, expected):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"0092 指纹不匹配 {path.name}")
    return path


def load_guard(root):
    checked(root / "runtime/je-node.exe", NODE_SHA)
    path = checked(root / "app/engines/je_guard.py", GUARD_SHA)
    spec = importlib.util.spec_from_file_location("je_guard_numbers07", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if hashlib.sha256(module.replay_program().encode()).hexdigest() != PROGRAM_SHA:
        raise ValueError("0092 内嵌复算程序指纹不匹配")
    return module


def outcome(je, fn, *args):
    try:
        fn(*args)
    except je.RequestError as exc:
        return [exc.code, exc.message]
    except ValueError as exc:
        return ["ValueError", str(exc)]
    return [0, ""]


def origin_cases(je):
    raw = b"QA-row-seven"
    sha = hashlib.sha256(raw).hexdigest()
    source = dict(id=sha, sha256=sha, name="QA.txt", size=len(raw),
                  content_b64=base64.b64encode(raw).decode())
    results = {}
    for key, row in (
        ("valid", source),
        ("size", dict(source, size=len(raw) + 1)),
        ("bytes", dict(source, content_b64=base64.b64encode(raw[:-1] + b"X").decode())),
    ):
        results[key] = outcome(je, je.validate_database, {"_ver": 4, "stores": {"sources": [row]}})
    original = dict(sha256=sha, file=source["name"], row="007", page="2", leg_id="L1")
    a = dict(id=3, book_id="qa-a", source_id=sha, source_row=3, origin_evidence=original)
    b = dict(a, id=4, source_id=hashlib.sha256(b"QA reimport").hexdigest(), source_row=4,
             origin_evidence=dict(sha256=sha, file=source["name"], row="7"))

    def snap(flows, checkpoints=()):
        return {"stores": {"flows": flows, "checkpoints": list(checkpoints)}}

    for key, candidate in (
        ("overlap", snap([a, b])),
        ("checkpoint", snap([a], [b])),
        ("separate", snap([a, dict(b, origin_evidence=dict(original, leg_id="L2"))])),
        ("identity", snap([dict(a, origin_evidence=dict(original, row="8"))])),
        ("other_book", snap([a, dict(b, book_id="qa-b")])),
        ("transport", snap([a, dict(a, id=8, origin_evidence=dict(original, leg_id="L2"))])),
    ):
        results[key] = outcome(je, je.guard_origin_rows, snap([a]), candidate, None)
    return results


def authority_cases(je, current, candidate, scope):
    # 先验证正常候选，防止错误的上游输入让负例意外通过。
    je.validate_database(current)
    je.validate_database(candidate)
    before = copy.deepcopy(current)
    changed = copy.deepcopy(candidate)
    for line in changed["stores"]["vouchers"][0]["lines"]:
        line["usd_cents"] += 1
        line["amount_cents"] += 1
    omitted = copy.deepcopy(candidate)
    removed = omitted["stores"]["vouchers"].pop()
    rows = {f["id"]: f for f in current["stores"]["flows"]}
    omitted["stores"]["flows"] = [
        rows[f["id"]] if f["id"] in removed["source_ids"] else f
        for f in omitted["stores"]["flows"]
    ]
    results = {}
    for key, old, new, period in (
        ("valid", current, candidate, scope),
        ("penny", current, changed, scope),
        ("omitted", current, omitted, scope),
        ("rewrite", candidate, changed, None),
        ("unscoped", current, candidate, None),
    ):
        results[key] = outcome(je, je.guard_posting_authority, old, new, period, None, {})
    results["unchanged"] = before == current
    return results


def bridge():
    je = load_guard(Path.cwd())
    msg = json.load(sys.stdin.buffer)
    if msg["mode"] == "guard":
        result = {"source": origin_cases(je), "posting": authority_cases(
            je, msg["data"], msg["candidate"], msg["scope"])}
    elif msg["mode"] == "replay":
        je.validate_database(msg["data"])
        result = je.replay_accounting(msg["data"], msg["control"], msg["request"])
    else:
        raise ValueError("未知测试模式")
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode())


def run_suite(root):
    node = checked(root / "runtime/je-node.exe", NODE_SHA)
    subprocess.run([str(node), str(REPO / "tests/je_engine_numbers07.cjs"), str(root)],
                   cwd=REPO, check=True, timeout=300,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


class TestReplay07(unittest.TestCase):
    def test_synthetic_0092(self):
        run_suite(REPO)


if __name__ == "__main__":
    if sys.argv[1:] == ["--bridge"]:
        bridge()
    else:
        run_suite(Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else REPO)
