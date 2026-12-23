#!/usr/bin/env python3
"""
brandkit.py - read a brand kit folder for the skill scripts.

A brand kit is the folder described in docs/design.md section 3:

    brands/<id>/
      voice.md          tone, vocabulary, examples (read by people and models)
      rules.yaml        banned_words, banned_claims, required_disclosures,
                        contact_data, off_limits_topics, never_mention
      audiences.yaml    audiences: id, description, platforms, language
      templates/*.json  layouts: sizes per platform, text slots, colours,
                        font, logo, slides, max video duration

The schema of record is packages/core/src/brandKit/schemas.ts (zod), loaded
by packages/core/src/brandKit/loader.ts. This file is a small stdlib-only
mirror so the Python scripts run without installing anything: it applies the
same keys, defaults and main checks (unknown keys in rules.yaml are an
error, as in the strict zod schema). When the two disagree, the TypeScript
loader wins.

It understands the YAML subset brand kits use: block mappings, block lists
(of scalars or of mappings), flow lists and mappings, comments, and plain,
'single' or "double" quoted scalars. Write regular expressions in 'single
quotes' so backslashes stay literal.

No network, no subprocess, no eval. Reads only.
"""

import json
import os
import re

KEY_RE = re.compile(r"""^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^'"\s#][^:#]*?)\s*:(?:\s+(.*))?$""")


class BrandKitError(ValueError):
    pass


def _strip_comment(line):
    out, quote = [], None
    for i, ch in enumerate(line):
        if quote:
            out.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"') and (i == 0 or line[i - 1] in " \t:-[,{"):
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1] in " \t"):
            break
        out.append(ch)
    return "".join(out)


def _unescape_double(s):
    table = {"n": "\n", "t": "\t", '"': '"', "\\": "\\", "/": "/", "0": "\0"}
    out, i = [], 0
    while i < len(s):
        ch = s[i]
        if ch == "\\" and i + 1 < len(s):
            nxt = s[i + 1]
            out.append(table.get(nxt, "\\" + nxt))
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _split_flow(s):
    parts, buf, quote = [], [], None
    for ch in s:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
            buf.append(ch)
        elif ch == ",":
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if "".join(buf).strip():
        parts.append("".join(buf).strip())
    return parts


def scalar(s):
    s = s.strip()
    if s == "":
        return None
    if s.startswith('"') and s.endswith('"') and len(s) >= 2:
        return _unescape_double(s[1:-1])
    if s.startswith("'") and s.endswith("'") and len(s) >= 2:
        return s[1:-1].replace("''", "'")
    if s.startswith("[") and s.endswith("]"):
        return [scalar(p) for p in _split_flow(s[1:-1])]
    if s.startswith("{") and s.endswith("}"):
        out = {}
        for part in _split_flow(s[1:-1]):
            m = KEY_RE.match(part)
            if not m:
                raise BrandKitError(f"cannot parse flow mapping entry: {part!r}")
            out[scalar(m.group(1))] = scalar(m.group(2) or "")
        return out
    low = s.lower()
    if low in ("true", "yes"):
        return True
    if low in ("false", "no"):
        return False
    if low in ("null", "~"):
        return None
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    if re.fullmatch(r"-?\d+\.\d+", s):
        return float(s)
    return s


def _is_item(content):
    return content == "-" or content.startswith("- ")


def _parse_block(lines, i, indent):
    if _is_item(lines[i][1]):
        return _parse_list(lines, i, indent)
    return _parse_map(lines, i, indent)


def _parse_list(lines, i, indent):
    out = []
    while i < len(lines) and lines[i][0] == indent and _is_item(lines[i][1]):
        rest = lines[i][1][1:].strip()
        if rest == "":
            if i + 1 < len(lines) and lines[i + 1][0] > indent:
                val, i = _parse_block(lines, i + 1, lines[i + 1][0])
            else:
                val, i = None, i + 1
            out.append(val)
        elif KEY_RE.match(rest) and not rest.startswith(("'", '"', "[")):
            lines[i] = (indent + 2, rest)
            val, i = _parse_map(lines, i, indent + 2)
            out.append(val)
        else:
            out.append(scalar(rest))
            i += 1
    return out, i


def _parse_map(lines, i, indent):
    out = {}
    while i < len(lines) and lines[i][0] == indent and not _is_item(lines[i][1]):
        m = KEY_RE.match(lines[i][1])
        if not m:
            raise BrandKitError(f"cannot parse line: {lines[i][1]!r}")
        key = scalar(m.group(1))
        rest = (m.group(2) or "").strip()
        if rest:
            out[key] = scalar(rest)
            i += 1
            continue
        i += 1
        if i < len(lines) and lines[i][0] > indent:
            out[key], i = _parse_block(lines, i, lines[i][0])
        elif i < len(lines) and lines[i][0] == indent and _is_item(lines[i][1]):
            out[key], i = _parse_list(lines, i, indent)
        else:
            out[key] = None
    return out, i


def parse_yaml(text):
    """Parse the YAML subset described in the module docstring."""
    lines = []
    for raw in text.splitlines():
        if "\t" in raw[: len(raw) - len(raw.lstrip())]:
            raise BrandKitError("tabs are not allowed for indentation")
        s = _strip_comment(raw).rstrip()
        if not s.strip() or s.strip() in ("---", "..."):
            continue
        lines.append((len(s) - len(s.lstrip(" ")), s.strip()))
    if not lines:
        return {}
    val, i = _parse_block(lines, 0, lines[0][0])
    if i != len(lines):
        raise BrandKitError(f"unexpected indentation near: {lines[i][1]!r}")
    return val


PLATFORMS = ("instagram", "facebook", "x", "youtube", "linkedin", "tiktok")
DISCLOSURE_CONDITIONS = ("ai_image", "ai_video", "ai_text", "sponsored")
RULE_KEYS = ("banned_words", "banned_claims", "required_disclosures", "contact_data",
             "off_limits_topics", "never_mention")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
FLAGS_RE = re.compile(r"^[imsu]*$")


def _read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _strs(value, where, issues):
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() for v in value):
        issues.append(f"{where}: must be a list of non-empty strings")
        return []
    return value


def validate_rules(raw, issues):
    """Apply brandRulesSchema's keys and defaults. Appends problems to issues."""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        issues.append("rules.yaml: must be a mapping")
        return None
    for key in raw:
        if key not in RULE_KEYS:
            issues.append(f"rules.yaml ({key}): unknown key; allowed: {', '.join(RULE_KEYS)}")
    rules = {
        "banned_words": _strs(raw.get("banned_words"), "rules.yaml (banned_words)", issues),
        "never_mention": _strs(raw.get("never_mention"), "rules.yaml (never_mention)", issues),
        "banned_claims": [],
        "required_disclosures": [],
        "off_limits_topics": [],
    }
    for i, c in enumerate(raw.get("banned_claims") or []):
        where = f"rules.yaml (banned_claims.{i})"
        if not isinstance(c, dict) or not all(isinstance(c.get(k), str) and c.get(k) for k in ("id", "pattern", "message")):
            issues.append(f"{where}: needs id, pattern and message")
            continue
        flags = c.get("flags", "i")
        if not isinstance(flags, str) or not FLAGS_RE.match(flags):
            issues.append(f"{where} flags: only the flags i, m, s and u are allowed")
            continue
        rules["banned_claims"].append({"id": c["id"], "pattern": c["pattern"], "flags": flags,
                                       "message": c["message"]})
    for i, d in enumerate(raw.get("required_disclosures") or []):
        where = f"rules.yaml (required_disclosures.{i})"
        if not isinstance(d, dict) or d.get("when") not in DISCLOSURE_CONDITIONS or not d.get("text"):
            issues.append(f"{where}: needs when (one of {', '.join(DISCLOSURE_CONDITIONS)}) and text")
            continue
        rules["required_disclosures"].append({"when": d["when"], "text": str(d["text"])})
    cd = raw.get("contact_data") or {}
    if not isinstance(cd, dict):
        issues.append("rules.yaml (contact_data): must be a mapping")
        cd = {}
    policy = {
        "phone": cd.get("phone", "forbid"),
        "email": cd.get("email", "forbid"),
        "url": cd.get("url", "forbid"),
        "allowed_domains": [str(d).lower() for d in _strs(cd.get("allowed_domains"),
                                                           "rules.yaml (contact_data.allowed_domains)", issues)],
    }
    if policy["phone"] not in ("allow", "forbid"):
        issues.append("rules.yaml (contact_data.phone): allow or forbid")
    for k in ("email", "url"):
        if policy[k] not in ("allow", "forbid", "allowlist"):
            issues.append(f"rules.yaml (contact_data.{k}): allow, forbid or allowlist")
    if "allowlist" in (policy["email"], policy["url"]) and not policy["allowed_domains"]:
        issues.append("rules.yaml (contact_data.allowed_domains): allowlist mode needs at least one allowed domain")
    rules["contact_data"] = policy
    for i, t in enumerate(raw.get("off_limits_topics") or []):
        where = f"rules.yaml (off_limits_topics.{i})"
        if not isinstance(t, dict) or not t.get("topic"):
            issues.append(f"{where}: needs topic (and optional keywords)")
            continue
        rules["off_limits_topics"].append({"topic": str(t["topic"]),
                                           "keywords": _strs(t.get("keywords"), where + " keywords", issues)})
    return rules


def validate_audiences(raw, issues):
    if not isinstance(raw, dict) or set(raw) != {"audiences"} or not isinstance(raw["audiences"], list) \
            or not raw["audiences"]:
        issues.append("audiences.yaml: must hold only 'audiences', a non-empty list")
        return []
    out, seen = [], set()
    for i, a in enumerate(raw["audiences"]):
        where = f"audiences.yaml (audiences.{i})"
        if not isinstance(a, dict):
            issues.append(f"{where}: must be a mapping")
            continue
        aid = a.get("id")
        if not isinstance(aid, str) or not ID_RE.match(aid):
            issues.append(f"{where} id: lowercase letters, digits and dashes")
        elif aid in seen:
            issues.append(f'{where} id: duplicate audience id "{aid}"')
        seen.add(aid)
        plats = a.get("platforms")
        if not isinstance(plats, list) or not plats or any(p not in PLATFORMS for p in plats):
            issues.append(f"{where} platforms: a non-empty list of {', '.join(PLATFORMS)}")
        if not isinstance(a.get("description"), str) or not a.get("description"):
            issues.append(f"{where} description: required")
        if not isinstance(a.get("language"), str) or len(a.get("language", "")) < 2:
            issues.append(f"{where} language: required, e.g. en-US")
        out.append(a)
    return out


def load_templates(folder, issues):
    tdir = os.path.join(folder, "templates")
    names = sorted(n for n in os.listdir(tdir) if n.endswith(".json")) if os.path.isdir(tdir) else []
    if not names:
        issues.append("templates/: needs at least one template (*.json)")
    out = []
    for name in names:
        try:
            t = json.loads(_read(os.path.join(tdir, name)))
        except ValueError as e:
            issues.append(f"templates/{name}: not valid JSON: {e}")
            continue
        if not isinstance(t, dict) or f"{t.get('id')}.json" != name:
            issues.append(f"templates/{name} (id): must match the file name")
            continue
        if t.get("format") not in ("image", "carousel", "video"):
            issues.append(f"templates/{name} (format): image, carousel or video")
        if not isinstance(t.get("sizes"), dict) or not t["sizes"] or any(p not in PLATFORMS for p in t["sizes"]):
            issues.append(f"templates/{name} (sizes): a size for at least one platform")
        out.append(t)
    return out


def load_brand(folder):
    """Read and check a brand folder. Returns {id, folder, voice, voice_path, rules, audiences, templates}.

    Raises BrandKitError listing every problem found, like the TypeScript loader.
    """
    if not folder or not os.path.isdir(folder):
        raise BrandKitError(f"brand kit folder not found: {folder}")
    issues = []
    voice_path = os.path.join(folder, "voice.md")
    voice = _read(voice_path) if os.path.isfile(voice_path) else None
    if voice is None:
        issues.append("voice.md: file is missing")
    elif not voice.strip():
        issues.append("voice.md: file is empty")

    def parsed(name):
        p = os.path.join(folder, name)
        if not os.path.isfile(p):
            issues.append(f"{name}: file is missing")
            return None
        try:
            return parse_yaml(_read(p))
        except BrandKitError as e:
            issues.append(f"{name}: not valid YAML (subset): {e}")
            return None

    has_rules = os.path.isfile(os.path.join(folder, "rules.yaml"))
    raw_rules = parsed("rules.yaml")
    rules = validate_rules(raw_rules, issues) if has_rules else None
    raw_aud = parsed("audiences.yaml")
    audiences = validate_audiences(raw_aud, issues) if raw_aud is not None else []
    templates = load_templates(folder, issues)
    if issues:
        raise BrandKitError(f"invalid brand kit at {folder}:\n  " + "\n  ".join(issues))
    return {"id": os.path.basename(os.path.abspath(folder)), "folder": folder, "voice": voice,
            "voice_path": voice_path, "rules": rules, "audiences": audiences, "templates": templates}


def language_for(brand, platform=None):
    """The primary language subtag of the first audience on `platform` (else the first audience)."""
    auds = (brand or {}).get("audiences") or []
    pick = next((a for a in auds if platform and platform in (a.get("platforms") or [])), None)
    pick = pick or (auds[0] if auds else None)
    return str((pick or {}).get("language") or "en").split("-")[0].lower()


if __name__ == "__main__":
    import sys

    if len(sys.argv) != 2:
        print("usage: brandkit.py <brand-folder>", file=sys.stderr)
        sys.exit(2)
    try:
        print(json.dumps(load_brand(sys.argv[1]), indent=2, ensure_ascii=False))
    except BrandKitError as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
