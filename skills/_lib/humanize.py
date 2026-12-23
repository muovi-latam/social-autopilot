#!/usr/bin/env python3
"""
humanize.py - clean a draft of stock phrasing and typographic artefacts so it
reads in the brand's voice.

This is an editing aid, not a way to disguise AI-written text. Posts made with
AI help still carry every disclosure the brand's rules.yaml requires, and a
person still approves them. What it removes is what makes any draft worse to
read, whoever wrote it: invisible characters, typographic noise, and stock
phrases ("in today's fast-paced world", "leverage", "en la era digital").

Three passes, in order:
  1. INVISIBLE    delete zero-width characters, soft hyphens, BOMs, tag
                  characters; normalise non-breaking and narrow spaces.
  2. TYPOGRAPHIC  em dash -> comma, en dash -> hyphen, curly quotes -> straight,
                  ellipsis -> three dots, bullet -> hyphen (skip with
                  --keep-typography if the brand style uses them).
                  ¿ ¡ « » are never touched.
  3. LEXICAL      replace stock words and phrases from slop.json for the
                  draft's language, keeping capitalisation. URLs, emails,
                  @mentions, #hashtags and {{placeholders}} are never rewritten.

Structural tells ("It's not just X, it's Y", triads, staged reveals) are
REPORTED, never rewritten: changing a sentence's shape needs judgement.

Method adapted from instagram-agent-skill (MIT, Jake Schincariol).

Usage
  python3 humanize.py draft.txt --report
  python3 humanize.py draft.txt --lang es -o clean.txt
  python3 humanize.py draft.txt --brand brands/example --report   # language from audiences.yaml
  python3 humanize.py draft.txt --json

Stdlib only, no network. Writes only with -o.
"""

import argparse
import json
import os
import re
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
LEX = os.path.join(HERE, "slop.json")

PROTECT_RE = re.compile(r"https?://\S+|www\.\S+|\S+@\S+\.\S+|\{\{[^}]*\}\}|(?<!\w)[@#][\w.]+")
SENT_RE = re.compile(r"[^.!?\n]+[.!?]*")



def _read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def load_lexicon(path=LEX):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def brand_language(folder, platform=None):
    """The language of the brand's audience on `platform` (audiences.yaml), as en, es, ..."""
    from brandkit import language_for, load_brand
    return language_for(load_brand(folder), platform)


def entries_for(lex, key, lang):
    return [e for e in lex[key] if e.get("lang", "any") in ("any", lang) or lang == "all"]


def _cp(spec):
    if "-" in spec:
        a, b = spec.split("-")
        return (int(a[2:], 16), int(b[2:], 16))
    return int(spec[2:], 16)


def protect(text):
    found = []

    def stash(m):
        found.append(m.group(0))
        return f"\x00P{len(found) - 1}\x00"

    return PROTECT_RE.sub(stash, text), found


def restore(text, found):
    for i, span in enumerate(found):
        text = text.replace(f"\x00P{i}\x00", span)
    return text


def pass_invisible(text, lex):
    hits = []
    for entry in lex["invisible"]:
        cp = _cp(entry["cp"])
        pattern = ("[" + re.escape(chr(cp[0])) + "-" + re.escape(chr(cp[1])) + "]"
                   if isinstance(cp, tuple) else re.escape(chr(cp)))
        n = len(re.findall(pattern, text))
        if n:
            hits.append({"name": entry["cp"] + " " + entry["name"], "count": n, "action": entry["action"]})
            text = re.sub(pattern, "" if entry["action"] == "delete" else " ", text)
    stray = [c for c in text if unicodedata.category(c) == "Cf"]
    if stray:
        hits.append({"name": "other invisible format chars", "count": len(stray), "action": "delete"})
        text = "".join(c for c in text if unicodedata.category(c) != "Cf")
    return text, hits


def pass_typographic(text, lex):
    hits = []
    for entry in lex["typographic"]:
        ch = entry["from"]
        n = text.count(ch)
        if not n:
            continue
        hits.append({"name": f"{ch} {entry['name']}", "count": n, "to": entry["to"].strip() or "(space)"})
        if ch == "—":
            text = re.sub(r"\s*—\s*", ", ", text)
        elif ch == "–":
            text = re.sub(r"\s*–\s*(?=\d)", "-", text)
            text = re.sub(r"\s+–\s+", ", ", text)
            text = text.replace("–", "-")
        else:
            text = text.replace(ch, entry["to"])
    text = re.sub(r",\s*([,.;:!?])", r"\1", text)
    text = re.sub(r",\s*\n", "\n", text)
    return text, hits


def _match_case(src, repl):
    if not repl:
        return repl
    if src.isupper() and len(src) > 1:
        return repl.upper()
    if src[0].isupper():
        return repl[0].upper() + repl[1:]
    return repl


def _pattern(find):
    return re.compile(r"(?<![\w-])" + re.escape(find).replace(r"\ ", " ").replace(" ", r"\s+") + r"(?![\w-])",
                      re.IGNORECASE)


def pass_lexical(text, lex, lang):
    hits = []
    entries = sorted(entries_for(lex, "phrases", lang) + entries_for(lex, "words", lang),
                     key=lambda e: len(e["find"]), reverse=True)
    for entry in entries:
        pattern = _pattern(entry["find"])
        found = pattern.findall(text)
        if not found:
            continue
        hits.append({"find": entry["find"], "replace": entry["replace"] or "(deleted)",
                     "count": len(found), "family": entry.get("family", "")})
        text = pattern.sub(lambda m: _match_case(m.group(0), entry["replace"]), text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"(?m)^[ \t]*(?:[,.;:]+[ \t]*)+", "", text)
    text = re.sub(r"[ \t]+([,.;:!?])", r"\1", text)
    text = re.sub(r",\s*([,.;:!?])", r"\1", text)
    text = re.sub(r"([.!?])[ \t]*,[ \t]*", r"\1 ", text)
    text = re.sub(r"([¿¡])[ \t]*,[ \t]*", r"\1", text)
    text = text.replace("...", "\x01ELL\x01")
    text = re.sub(r"\.\s*\.+", ".", text)
    text = text.replace("\x01ELL\x01", "...")
    text = re.sub(r"(?m)^[ \t]+$", "", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text, hits


def scan_structures(text, lex, lang):
    flags = []
    for s in entries_for(lex, "structures", lang):
        try:
            found = re.compile(s["regex"], re.MULTILINE).findall(text)
        except re.error:
            continue
        if found:
            flags.append({"id": s["id"], "name": s["name"], "count": len(found), "fix": s["fix"]})
    lens = [len(s.split()) for s in SENT_RE.findall(text) if len(s.split()) > 2]
    if len(lens) >= 4:
        mean = sum(lens) / len(lens)
        cv = ((sum((n - mean) ** 2 for n in lens) / len(lens)) ** 0.5) / mean if mean else 0
        if cv < 0.35:
            flags.append({"id": "even-length", "name": f"Even sentence length (variation {cv:.2f})",
                          "count": len(lens), "fix": "Split one sentence. Leave another long."})
    return flags


def restore_capitals(original, text):
    starts = re.findall(r"(?:^|[.!?]\s+|\n)\s*[¿¡]?([^\W\d_])", original)
    if not starts or sum(1 for c in starts if c.isupper()) * 2 < len(starts):
        return text
    return re.sub(r"(?:^|(?<=[.!?] )|(?<=[.!?]\n)|(?<=\n))(\s*[¿¡]?)([a-zà-öø-ÿ])",
                  lambda m: m.group(1) + m.group(2).upper(), text)


def humanize(text, lex, lang="en", keep_typography=False):
    original = text
    text, inv = pass_invisible(text, lex)
    text, spans = protect(text)
    typo = []
    if not keep_typography:
        text, typo = pass_typographic(text, lex)
    text, lexi = pass_lexical(text, lex, lang)
    text = restore_capitals(original, text)
    text = restore(text, spans)
    return text.strip() + "\n", {"invisible": inv, "typographic": typo, "lexical": lexi,
                                 "structures": scan_structures(text, lex, lang)}


def render_report(report, out=None):
    out = out or sys.stderr
    def head(title):
        print(f"\n{title}\n" + "-" * len(title), file=out)

    total = sum(h["count"] for k in ("invisible", "typographic", "lexical") for h in report[k])
    head("HUMANIZE REPORT")
    print(f"{total} artefacts removed, {len(report['structures'])} structural tells flagged", file=out)
    for key, title in (("invisible", "1. INVISIBLE CHARACTERS"), ("typographic", "2. TYPOGRAPHY")):
        if report[key]:
            head(title)
            for h in report[key]:
                print(f"  {h['count']:>3}x  {h['name']}  -> {h.get('action') or h.get('to')}", file=out)
    if report["lexical"]:
        head("3. STOCK PHRASING")
        for h in report["lexical"]:
            print(f"  {h['count']:>3}x  {h['find']}  -> {h['replace']}   [{h['family']}]", file=out)
    if report["structures"]:
        head("4. STRUCTURAL TELLS (not auto-fixed: rewrite these yourself)")
        for h in report["structures"]:
            print(f"  {h['count']:>3}x  {h['name']}\n        {h['fix']}", file=out)
    print("", file=out)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Clean stock phrasing and artefacts from a draft.")
    ap.add_argument("input", nargs="?", default="-")
    ap.add_argument("-o", "--out", help="write the cleaned text here")
    ap.add_argument("--lang", help="en, es, or all (default: the brand's language, else en)")
    ap.add_argument("--brand", help="brand kit folder; the language comes from audiences.yaml")
    ap.add_argument("--platform", help="with --brand: use the language of the audience on this platform")
    ap.add_argument("--keep-typography", action="store_true", help="leave dashes and curly quotes alone")
    ap.add_argument("--report", action="store_true", help="print what changed, to stderr")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--lexicon", default=LEX)
    args = ap.parse_args(argv)

    raw = sys.stdin.read() if args.input == "-" else _read_text(args.input)
    lang = (args.lang or (brand_language(args.brand, args.platform) if args.brand else "en")).lower()
    clean, report = humanize(raw, load_lexicon(args.lexicon), lang, args.keep_typography)
    if args.json:
        print(json.dumps({"lang": lang, "text": clean, "report": report}, indent=2, ensure_ascii=False))
        return 0
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(clean)
        print(f"wrote {args.out}", file=sys.stderr)
    else:
        sys.stdout.write(clean)
    if args.report:
        render_report(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
