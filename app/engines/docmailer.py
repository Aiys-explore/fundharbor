# Local snapshot SHA-256: 33b34de4c5992221300835b966920a37e8d6bc67a6c09b755916738bba9cce22

from datetime import date

BUILTIN_ALIASES = {
    "name": ("name", "client_name", "名称", "收件人名称", "lp名称", "lp_name", "lpname"),
    "wm": ("wm", "水印", "水印名称", "wm_name"),
    "open_pw": ("open_pw", "打开口令", "打开密码", "openpw"),
    "date": ("date", "日期"),
}

FORBIDDEN_FIELD_KEYS = ("owner_pw", "owner_password", "ownerpw",
                         "权限口令", "权限密码", "owner")

def _is_forbidden_key(key):
    k = str(key).strip().strip("{}").strip().lower()
    return k in [x.lower() for x in FORBIDDEN_FIELD_KEYS]

def build_field_map(recipient, event=None, sheet_row=None):
    """返回 {占位符: 值}。

    铁律：权限口令绝不进入映射（键名与值都不进）。
    """
    rec = recipient or {}
    opts = (event or {}).get("options") or {}
    consts = opts.get("constants") or {}
    out = {}
    name = rec.get("name", "")
    base = {
        "name": name,
        "wm": rec.get("wm") or name,
        "open_pw": rec.get("open_pw", ""),
        "date": date.today().strftime("%Y年%m月%d日"),
    }
    for group, keys in BUILTIN_ALIASES.items():
        for k in keys:
            out["{{%s}}" % k] = base[group]
    for k, v in (rec.get("fields") or {}).items():
        if _is_forbidden_key(k):
            continue          # 权限口令类的自定义列一律不映射
        out["{{%s}}" % k] = "" if v is None else str(v)
        out["{{fields.%s}}" % k] = "" if v is None else str(v)
    for k, v in consts.items():
        if _is_forbidden_key(k):
            continue
        out["{{%s}}" % k] = "" if v is None else str(v)
        out["{{constants.%s}}" % k] = "" if v is None else str(v)
    for k, v in (sheet_row or {}).items():
        if _is_forbidden_key(k):
            continue
        out["{{%s}}" % k] = "" if v is None else str(v)
        out["{{sheet.%s}}" % k] = "" if v is None else str(v)
    return out

def scrub_owner_password(text, owner_pw):
    """兜底：把权限口令明文从任何将进入邮件/文档的文本里抹掉。"""
    if not owner_pw:
        return text
    return text.replace(owner_pw, "【权限口令已屏蔽】")

def render_with_fields(tpl, field_map, owner_pw="", escape=False):
    """按字段映射渲染模板（支持 {{字段}} 与 ?字段? 两种写法）。"""
    import html as _h
    out = tpl or ""
    repl = dict(field_map or {})
    for key, val in list(repl.items()):
        if key.startswith("{{") and key.endswith("}}"):
            repl["?" + key[2:-2] + "?"] = val
    for k in sorted(repl, key=len, reverse=True):
        v = repl[k]
        if v is None:
            v = ""
        if escape:
            v = _h.escape(str(v), quote=True)
        out = out.replace(k, str(v))
    return scrub_owner_password(out, owner_pw)
