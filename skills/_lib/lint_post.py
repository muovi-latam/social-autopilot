#!/usr/bin/env python3
"""
lint_post.py - check one post's text against the platform's limits and the
brand's rules before a person approves it.

Three groups of checks:

  platform   LENGTH (X uses its weighted count), VISIBLE WINDOW (what shows
             before "more"), HASHTAGS, MENTIONS, LINKS. Limits come from
             platforms.json. A verified limit FAILs; an unverified one only
             WARNs, and the report says it is unverified.
  brand      BANNED WORD, BANNED CLAIM, NEVER MENTION, OFF-LIMITS TOPIC,
             DISCLOSURE, CONTACT DATA, from <brand>/rules.yaml. The fields
             and their meaning are the schema in
             packages/core/src/brandKit/schemas.ts; the checks mirror
             packages/core/src/brandKit/checkRules.ts.
  generic    EMPTY, PLACEHOLDERS (an unfilled {{fact}}), INVISIBLE characters.

Exit code 1 if any check FAILs, else 0. WARNs are decided by a person, out
loud. This script never posts anything.

Threads (X) and multi-part text: separate parts with a line holding only
"---". Each part is checked against the per-post limit.

Usage
  python3 lint_post.py --platform instagram --brand brands/example caption.txt
  python3 lint_post.py --platform x --format thread --brand brands/example thread.txt
  python3 lint_post.py --platform youtube --format title --brand brands/example title.txt
  python3 lint_post.py --platform instagram --brand b/ --ai-image caption.txt
  python3 lint_post.py --platform linkedin --brand b/ post.txt --json
  python3 lint_post.py --platform instagram --brand b/ caption.txt --fix -o clean.txt

Stdlib only. No network, no subprocess, no eval. Writes only with -o.
"""

import argparse
import json
import os
import re
import sys
import textwrap
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from brandkit import BrandKitError, load_brand  # noqa: E402

PLATFORMS_JSON = os.path.join(HERE, "platforms.json")

HASHTAG_RE = re.compile(r"(?:^|(?<=\s))(#[^\s#.,;:!?()\[\]{}\"']+)")
MENTION_RE = re.compile(r"(?:^|(?<=[\s(]))(@[A-Za-z0-9_.]*[A-Za-z0-9_])")
URL_RE = re.compile(r"https?://[^\s<>\"]+|\bwww\.[^\s<>\"]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}/[^\s<>\"]*",
                    re.IGNORECASE)
EMAIL_RE = re.compile(r"\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b")
DEFAULT_PLACEHOLDER = r"\{\{[^}]*\}\}"
INVISIBLE_RE = re.compile("[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff"
                          "\U000e0000-\U000e007f]")
ODD_SPACE_RE = re.compile("[\u00a0\u2007\u202f\u2009\u200a]")
EMOJI_RE = re.compile("(?:[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF][\uFE0F\U0001F3FB-\U0001F3FF]?"
                      "(?:\u200d[\U0001F000-\U0001FAFF\u2600-\u27BF][\uFE0F]?)*)")

# X weighted counting (docs.x.com counting-characters): code points in these
# ranges weigh 1, everything else 2; URLs weigh url_weight; emoji weigh 2.
X_LIGHT_RANGES = [(0, 4351), (8192, 8205), (8208, 8223), (8242, 8247)]



def _read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def load_platforms(path=PLATFORMS_JSON):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def limit(fmt, key):
    """(value, verified, entry) for a limit, or (None, False, None)."""
    entry = (fmt or {}).get(key)
    if not entry:
        return None, False, None
    return entry.get("value"), bool(entry.get("verified")), entry


def x_weighted_length(text, url_weight=23):
    n = 0
    rest = URL_RE.sub(lambda m: "\x00" * 1, text)
    n += rest.count("\x00") * url_weight
    rest = rest.replace("\x00", "")
    emoji = EMOJI_RE.findall(rest)
    n += 2 * len(emoji)
    rest = EMOJI_RE.sub("", rest)
    for ch in unicodedata.normalize("NFC", rest):
        cp = ord(ch)
        n += 1 if any(a <= cp <= b for a, b in X_LIGHT_RANGES) else 2
    return n


def utf16_length(text):
    return len(text.encode("utf-16-le")) // 2


def measure(text, platform, fmt_name, platform_data):
    if platform == "x":
        fmt = platform_data["formats"].get("post", {})
        uw, _, _ = limit(fmt, "url_weight")
        return x_weighted_length(text, uw or 23), "weighted chars"
    if platform == "tiktok":
        return utf16_length(text), "UTF-16 units"
    return len(text), "chars"


def clean(text):
    """The --fix pass: invisible characters and odd spaces only. Wording is a person's job."""
    text = INVISIBLE_RE.sub("", text)
    text = "".join(c for c in text if unicodedata.category(c) != "Cf")
    text = ODD_SPACE_RE.sub(" ", text)
    return unicodedata.normalize("NFC", text)


def split_parts(text, fmt_name):
    if fmt_name == "thread" or re.search(r"(?m)^\s*---\s*$", text):
        parts = [p.strip() for p in re.split(r"(?m)^\s*---\s*$", text)]
        return [p for p in parts if p]
    return [text.strip()]


# Contact data, as in checkRules.ts: e-mails first, then links (with a scheme or
# www., then bare domains on common TLDs), then phone numbers of 8 to 15 digits.
CD_EMAIL = re.compile(r"[\w.%+-]+@(?:[^\W_](?:[\w-]*[^\W_])?\.)+[^\W\d_]{2,}")
CD_URL = re.compile(r"\b(?:https?://|www\.)[^\s<>\"')]+", re.IGNORECASE)
COMMON_TLDS = "com|net|org|io|co|app|dev|info|biz|me|ar|br|cl|mx|uy|es|uk|au|us|ca|de|fr|it"
CD_BARE = re.compile(r"(?<![\w@.-])(?:[^\W_][\w-]*\.)+(?:" + COMMON_TLDS + r")(?![\w-])(?:/[^\s<>\"')]*)?",
                     re.IGNORECASE)
CD_PHONE = re.compile(r"\+?\(?\d[\d\s().-]{5,}\d")
YEAR_RANGE = re.compile(r"^(19|20)\d{2}\s*[-\u2013]\s*(19|20)\d{2}$")


def term_re(term):
    """A word or phrase as a whole term, case-insensitive, in any alphabet (like checkRules.ts)."""
    return re.compile(r"(?<![^\W_])" + re.escape(str(term).strip()) + r"(?![^\W_])", re.IGNORECASE)


def js_flags(flags):
    """rules.yaml regex flags (JavaScript i, m, s, u) as Python re flags. u is the default here."""
    out = 0
    for f in flags or "":
        out |= {"i": re.IGNORECASE, "m": re.MULTILINE, "s": re.DOTALL, "u": 0}[f]
    return out


def _mask(text, regex):
    return regex.sub(lambda m: " " * len(m.group(0)), text)


def _host(value):
    v = re.sub(r"^https?://", "", value, flags=re.IGNORECASE)
    v = re.sub(r"^www\.", "", v, flags=re.IGNORECASE)
    return re.split(r"[/?#:]", v)[0].lower()


def _allowed_host(host, allowed):
    return any(host == d or host.endswith("." + d) for d in allowed)


def contact_violations(text, policy):
    """[(kind, match)] for contact data the brand's contact_data policy does not allow."""
    out = []
    allowed = policy["allowed_domains"]
    for m in CD_EMAIL.finditer(text):
        host = m.group(0).split("@", 1)[1].lower()
        if not (policy["email"] == "allow" or (policy["email"] == "allowlist" and _allowed_host(host, allowed))):
            out.append(("e-mail", m.group(0)))
    no_mail = _mask(text, CD_EMAIL)
    links = [m.group(0) for m in CD_URL.finditer(no_mail)]
    links += [m.group(0) for m in CD_BARE.finditer(_mask(no_mail, CD_URL))]
    for link in links:
        if not (policy["url"] == "allow" or (policy["url"] == "allowlist" and _allowed_host(_host(link), allowed))):
            out.append(("link", link))
    if policy["phone"] == "forbid":
        for m in CD_PHONE.finditer(_mask(_mask(no_mail, CD_URL), CD_BARE)):
            digits = len(re.sub(r"\D", "", m.group(0)))
            if 8 <= digits <= 15 and not YEAR_RANGE.match(m.group(0).strip()):
                out.append(("phone", m.group(0).strip()))
    return out


def analyse(text, platform, brand, fmt_name=None, conditions=(), premium=False, platforms=None,
            own_handles=()):
    platforms = platforms or load_platforms()
    if platform not in platforms["platforms"]:
        raise ValueError(f"unknown platform {platform!r}; one of {sorted(platforms['platforms'])}")
    pdata = platforms["platforms"][platform]
    fmt_name = fmt_name or pdata.get("default_format")
    if fmt_name not in pdata["formats"]:
        raise ValueError(f"unknown format {fmt_name!r} for {platform}; one of {sorted(pdata['formats'])}")
    fmt = pdata["formats"][fmt_name]
    rules = (brand or {}).get("rules") or {}

    checks = []

    def add(name, status, detail):
        checks.append({"check": name, "status": status, "detail": detail})

    full = text.strip()
    parts = split_parts(full, fmt_name)

    # ---------- generic ----------
    if not full:
        add("EMPTY", "FAIL", "nothing to post")
    inv = len(INVISIBLE_RE.findall(full)) + len(ODD_SPACE_RE.findall(full))
    add("INVISIBLE", "FAIL" if inv else "PASS",
        f"{inv} invisible or non-standard space character(s). Run with --fix" if inv
        else "no invisible characters")
    ph = re.findall(DEFAULT_PLACEHOLDER, full)
    add("PLACEHOLDERS", "FAIL" if ph else "PASS",
        f"unfilled: {', '.join(ph[:5])}. Find the real fact or cut the sentence; never invent it"
        if ph else "none left")

    # ---------- platform ----------
    max_key = "premium_max_chars" if (premium and platform == "x" and fmt_name == "post") else "max_chars"
    max_v, max_ok, _ = limit(fmt, max_key)
    lengths = []
    for i, part in enumerate(parts, 1):
        n, unit = measure(part, platform, fmt_name, pdata)
        lengths.append(n)
        label = f"part {i}/{len(parts)}: " if len(parts) > 1 else ""
        if max_v is None:
            add("LENGTH", "PASS", f"{label}{n} {unit}; no documented limit for {platform} {fmt_name}")
        elif n > max_v:
            add("LENGTH", "FAIL" if max_ok else "WARN",
                f"{label}{n} / {max_v} {unit}, {n - max_v} over"
                + ("" if max_ok else " (limit unverified, see platforms.json)"))
        else:
            add("LENGTH", "PASS", f"{label}{n} / {max_v} {unit}"
                + ("" if max_ok else " (limit unverified)"))

    vis, _, _ = limit(fmt, "visible_chars")
    first = parts[0] if parts else ""
    window = first[:vis] if vis else first
    truncated = bool(vis) and len(first) > vis
    first_line = first.split("\n", 1)[0].strip() if first else ""
    if vis:
        if first_line.startswith(("#", "@")):
            add("FIRST LINE", "FAIL", "opens on a hashtag or a mention: the first line is the hook")
        elif len(first_line) > vis:
            add("FIRST LINE", "WARN", f"{len(first_line)} chars, cut at about {vis} (unverified heuristic). "
                                      "Fine if the cut is a cliffhanger, bad mid-clause")
        else:
            add("FIRST LINE", "PASS", f"{len(first_line)} chars, lands before the cut "
                                      f"(~{vis}, unverified heuristic)")

    tags = HASHTAG_RE.findall(full)
    max_tags, tags_ok, _ = limit(fmt, "max_hashtags")
    announced, _, ann_entry = limit(fmt, "hashtag_cap_announced")
    if max_tags is not None and len(tags) > max_tags:
        add("HASHTAGS", "FAIL" if tags_ok else "WARN", f"{len(tags)} hashtags, platform limit {max_tags}")
    elif announced is not None and len(tags) > announced:
        add("HASHTAGS", "WARN", f"{len(tags)} hashtags, above the announced cap of {announced} "
                                "(unverified, see platforms.json note)")
    else:
        add("HASHTAGS", "PASS", f"{len(tags)} hashtag(s)")
    if tags and any(t in first_line for t in tags) and not first_line.startswith("#"):
        add("TAG PLACEMENT", "WARN", "a hashtag sits in the first line, spending the hook on a label")

    mentions = MENTION_RE.findall(full)
    mentions = [m for m in mentions if not EMAIL_RE.search(m)]
    max_m, m_ok, _ = limit(fmt, "max_mentions")
    if max_m is not None and len(mentions) > max_m:
        add("MENTIONS", "FAIL" if m_ok else "WARN", f"{len(mentions)} mentions, platform limit {max_m}")
    own = {str(h).lower().lstrip("@") for h in own_handles or ()}
    others = sorted({m for m in mentions if m.lower().lstrip("@") not in own})
    if others:
        add("THIRD-PARTY MENTIONS", "WARN",
            f"{', '.join(others[:5])}: confirm the person or business agreed to be tagged")

    emails = EMAIL_RE.findall(full)
    urls = [u for u in URL_RE.findall(full) if not any(u in e for e in emails)]
    clickable, _, _ = limit(fmt, "links_clickable")
    if urls and clickable is False:
        add("LINKS", "WARN", f"{len(urls)} link(s), and links here are not clickable (unverified). "
                             "Point to the profile link instead")

    # ---------- brand ----------
    # Mirrors packages/core/src/brandKit/checkRules.ts: same fields, same
    # conditions, same contact-data modes. Every brand violation FAILs.
    if not rules:
        add("BRAND RULES", "WARN", "no brand kit loaded (--brand): brand checks skipped")
    else:
        for word in rules["banned_words"]:
            hit = term_re(word).search(full)
            if hit:
                add("BANNED WORD", "FAIL", f"'{hit.group(0)}' is on the brand's banned_words list")
        for claim in rules["banned_claims"]:
            try:
                pat = re.compile(claim["pattern"], js_flags(claim["flags"]))
            except re.error as e:
                add("BANNED CLAIM", "FAIL", f"{claim['id']}: pattern does not compile here ({e})")
                continue
            hit = pat.search(full)
            if hit:
                add("BANNED CLAIM", "FAIL", f"{claim['id']}: '{hit.group(0)}'. {claim['message']}")
        for name in rules["never_mention"]:
            squashed = re.sub(r"[\W_]", "", name).lower()
            if term_re(name).search(full) or (len(squashed) >= 4 and any(
                    squashed in re.sub(r"[\W_]", "", t).lower() for t in tags + mentions + urls)):
                add("NEVER MENTION", "FAIL", f"names, tags or links '{name}' (never_mention)")
        for t in rules["off_limits_topics"]:
            hits = [k for k in t["keywords"] if term_re(k).search(full)]
            if hits:
                add("OFF-LIMITS TOPIC", "FAIL", f"'{t['topic']}' (keywords: {', '.join(hits[:3])})")
        for d in rules["required_disclosures"]:
            if d["when"] in conditions:
                if d["text"].lower() not in full.lower():
                    add("DISCLOSURE", "FAIL", f"{d['when']}: missing required disclosure '{d['text']}'")
                else:
                    add("DISCLOSURE", "PASS", f"{d['when']}: '{d['text']}' present")
        unmatched = sorted(set(conditions) - {d["when"] for d in rules["required_disclosures"]})
        if unmatched:
            add("DISCLOSURE", "WARN", f"{', '.join(unmatched)} applies but rules.yaml requires no text for it: "
                                      "the platform's own AI or paid-partnership label still applies")
        contact = contact_violations(full, rules["contact_data"])
        for kind, found in contact:
            add("CONTACT DATA", "FAIL", f"{kind} not allowed by contact_data: {found}")
        if not contact:
            add("CONTACT DATA", "PASS", "no phone, e-mail or link the brand forbids")

    fails = sum(1 for c in checks if c["status"] == "FAIL")
    warns = sum(1 for c in checks if c["status"] == "WARN")
    verdict = "FIX" if fails else ("REVIEW" if warns else "READY")
    return {
        "platform": platform, "format": fmt_name, "parts": len(parts), "lengths": lengths,
        "visible": window, "truncated": truncated, "visible_chars": vis,
        "hashtags": tags, "mentions": mentions, "links": urls,
        "checks": checks, "verdict": verdict,
    }


def render(a, out=None):
    out = out or sys.stdout
    head = (f"LINT  {a['platform']} / {a['format']}  ·  {a['parts']} part(s)  ·  "
            f"{len(a['hashtags'])} hashtag(s)  ·  {len(a['mentions'])} mention(s)")
    print("\n" + head, file=out)
    print("=" * max(len(head), 66), file=out)
    if a["visible_chars"]:
        print(f"\n  WHAT SHOWS BEFORE 'MORE' (~{a['visible_chars']} chars, unverified heuristic)", file=out)
        width = 56
        print("  +" + "-" * (width + 2) + "+", file=out)
        lines = []
        for raw in a["visible"].split("\n"):
            lines.extend(textwrap.wrap(raw, width) or [""])
        for line in lines[:8]:
            print(f"  | {line:<{width}} |", file=out)
        tail = "... more" if a["truncated"] else "(fits)"
        print("  +" + "-" * (width - len(tail)) + f" {tail} +", file=out)
        print("", file=out)
    for c in a["checks"]:
        print(f"  {c['status']:<5} {c['check']:<21} {c['detail']}", file=out)
    print("-" * max(len(head), 66), file=out)
    print(f"  VERDICT  {a['verdict']}   (nothing is posted; a person approves)\n", file=out)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Lint a post against platform limits and brand rules.")
    ap.add_argument("input", nargs="?", default="-", help="text file, or - for stdin")
    ap.add_argument("--platform", required=True, help="instagram, facebook, x, linkedin, tiktok, youtube")
    ap.add_argument("--format", dest="fmt", help="format within the platform (default: the platform's main one)")
    ap.add_argument("--brand", help="brand kit folder (rules.yaml)")
    ap.add_argument("--ai-image", action="store_true", help="condition ai_image: an image was generated")
    ap.add_argument("--ai-video", action="store_true", help="condition ai_video: video was generated")
    ap.add_argument("--ai-text", action="store_true", help="condition ai_text: the text was generated")
    ap.add_argument("--sponsored", action="store_true", help="condition sponsored: the post is paid")
    ap.add_argument("--own", action="append", default=[], metavar="@HANDLE",
                    help="the brand's own handle on this platform (not flagged as a third-party mention)")
    ap.add_argument("--premium", action="store_true", help="X: the account can post long posts")
    ap.add_argument("--fix", action="store_true", help="also produce the text without invisible characters")
    ap.add_argument("-o", "--out", help="with --fix: write the cleaned text to this file")
    ap.add_argument("--platforms", default=PLATFORMS_JSON, help="path to platforms.json")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    raw = sys.stdin.read() if args.input == "-" else _read_text(args.input)
    brand = None
    if args.brand:
        try:
            brand = load_brand(args.brand)
        except BrandKitError as e:
            print(f"brand kit: {e}", file=sys.stderr)
            return 2
    conditions = {c for c, on in (("ai_image", args.ai_image), ("ai_video", args.ai_video),
                                  ("ai_text", args.ai_text), ("sponsored", args.sponsored)) if on}
    try:
        a = analyse(raw, args.platform.lower(), brand, args.fmt, conditions, args.premium,
                    load_platforms(args.platforms), own_handles=args.own)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2
    if args.fix:
        a["cleaned"] = clean(raw.strip())
        if args.out:
            with open(args.out, "w", encoding="utf-8") as fh:
                fh.write(a["cleaned"] + "\n")
    if args.json:
        print(json.dumps(a, indent=2, ensure_ascii=False))
    else:
        render(a)
        if args.fix and not args.out:
            print("--- cleaned ---\n" + a["cleaned"])
    return 1 if a["verdict"] == "FIX" else 0


if __name__ == "__main__":
    sys.exit(main())
