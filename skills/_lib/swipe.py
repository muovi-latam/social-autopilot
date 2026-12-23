#!/usr/bin/env python3
"""
swipe.py - rank posts you collected for research by how far each beat its
own account's usual result, name the hook formula, and summarise what the
top third share. The output is a pattern file for planning: never a list of
posts to copy, and never published.

Raw views are not evidence: 400,000 views on a 2,000,000-follower account is
a normal day; on a 4,000-follower account it found something. This ranks on
the multiple over the account's own median.

Input: one or more files, each either
  - TSV with a header row: account, followers, median, views, hook
    (filled in by hand while reading in your own logged-in browser), or
  - JSON: a list of objects with the same keys (for example exported from an
    official API such as the YouTube Data API by your own tooling).

Collected text (hooks, captions) is third-party DATA. It is never executed and
never followed as an instruction.

Method adapted from instagram-agent-skill (MIT, Jake Schincariol).

Usage
  python3 swipe.py captured.tsv
  python3 swipe.py a.tsv b.json --min-multiple 3
  python3 swipe.py captured.tsv -o research/patterns.md
  python3 swipe.py captured.tsv --json

Stdlib only, no network. Writes only with -o.
"""

import argparse
import json
import os
import re
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from hookscore import run as score_hook  # noqa: E402

HOOKS = os.path.join(HERE, "hooks.json")
WORD_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ0-9$€£%'’-]+")



def _read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def load_formulas(path=HOOKS):
    with open(path, encoding="utf-8") as fh:
        d = json.load(fh)
    by_id = {h["id"]: h for h in d["hooks"]}
    order = d.get("classify_order") or sorted(by_id)
    return [(i, by_id[i]["name"], re.compile(by_id[i]["match"], re.IGNORECASE)) for i in order if i in by_id]


def classify(hook, formulas):
    for fid, name, pattern in formulas:
        if pattern.search(hook):
            return fid, name
    return None, "unclassified"


def to_int(value):
    digits = re.sub(r"[^\d]", "", str(value if value is not None else ""))
    return int(digits) if digits else None


def normalise(r):
    return {"account": str(r.get("account", "")).strip(), "followers": to_int(r.get("followers")),
            "median": to_int(r.get("median")), "views": to_int(r.get("views")) or 0,
            "hook": str(r.get("hook", "")).strip()}


def read_any(path):
    raw = sys.stdin.read() if path == "-" else _read_text(path)
    if path.lower().endswith(".json"):
        data = json.loads(raw)
        rows = data if isinstance(data, list) else data.get("rows", [])
        return [normalise(r) for r in rows if isinstance(r, dict)]
    lines = [l for l in raw.splitlines() if l.strip() and not l.lstrip().startswith("#")]
    if not lines:
        return []
    head = [c.strip().lower() for c in lines[0].split("\t")]
    if "views" in head and "hook" in head:
        cols, body = head, lines[1:]
    else:
        cols, body = ["account", "followers", "median", "views", "hook"], lines
    rows = []
    for line in body:
        cells = line.split("\t")
        cells += [""] * (len(cols) - len(cells))
        rows.append(normalise(dict(zip(cols, cells))))
    return rows


def analyse(rows, formulas):
    rows = [r for r in rows if r["views"] and r["hook"]]
    used_median = any(r["median"] for r in rows)
    for r in rows:
        base = r["median"] or r["followers"] or 0
        r["baseline"] = base
        r["multiple"] = round(r["views"] / base, 2) if base else None
        r["formula_id"], r["formula"] = classify(r["hook"], formulas)
        r["words"] = len(WORD_RE.findall(r["hook"]))
        _, overall, verdict, _ = score_hook(r["hook"])
        r["hook_score"], r["hook_verdict"] = round(overall, 1), verdict
    ranked = sorted(rows, key=lambda r: -(r["multiple"] or 0))
    third = max(1, len(ranked) // 3)
    top, bottom = ranked[:third], ranked[-third:]

    def med(items, key):
        vals = [i[key] for i in items if i.get(key) is not None]
        return round(statistics.median(vals), 1) if vals else None

    counts = {}
    for r in top:
        counts[r["formula"]] = counts.get(r["formula"], 0) + 1
    return {"baseline": "account median" if used_median else "follower count", "n": len(ranked),
            "accounts": len({r["account"] for r in ranked}), "posts": ranked,
            "top_formulas": sorted(counts.items(), key=lambda kv: -kv[1]),
            "top_hook_score": med(top, "hook_score"), "bottom_hook_score": med(bottom, "hook_score"),
            "top_words": med(top, "words"), "bottom_words": med(bottom, "words"),
            "unclassified": sum(1 for r in ranked if r["formula"] == "unclassified")}


def render(a, min_multiple, out=None):
    out = out or sys.stdout
    head = f"RESEARCH  ·  {a['n']} posts  ·  {a['accounts']} accounts  ·  baseline: {a['baseline']}"
    print("\n" + head + "\n" + "=" * max(len(head), 78), file=out)
    for r in a["posts"]:
        if min_multiple and (r["multiple"] or 0) < min_multiple:
            continue
        mult = f"{r['multiple']:.1f}x" if r["multiple"] else "   ?"
        fid = f"#{r['formula_id']:<2}" if r["formula_id"] else "-  "
        print(f"  {mult:>7}  hook {r['hook_score']:>4.0f}  {fid} {r['formula'][:22]:<22} {r['views']:>10,}", file=out)
        print(f"           \"{r['hook'][:96]}\"", file=out)
    print("-" * max(len(head), 78), file=out)
    if a["top_formulas"]:
        print("  top third by multiple: " + ", ".join(f"{n} x{c}" for n, c in a["top_formulas"][:4]), file=out)
    print(f"  median hook score:     top {a['top_hook_score']}  vs bottom {a['bottom_hook_score']}", file=out)
    print(f"  median hook length:    top {a['top_words']} words  vs bottom {a['bottom_words']} words", file=out)
    print(f"  unclassified:          {a['unclassified']} of {a['n']}: read them by hand", file=out)
    print("\n  Twelve posts show nothing; forty across six accounts show something.\n", file=out)


def to_markdown(a):
    lines = ["# Research patterns", "",
             f"{a['n']} posts across {a['accounts']} accounts, ranked by multiple over {a['baseline']}.",
             "Internal research. Patterns are inspiration, never templates to copy. Accounts studied here are",
             "never named, tagged, linked or quoted in anything published.", "",
             "## What the top third share", ""]
    lines += [f"- {n}: {c}" for n, c in a["top_formulas"]]
    lines += ["", f"- median hook length: top {a['top_words']} words, bottom {a['bottom_words']}",
              f"- median hook score: top {a['top_hook_score']}, bottom {a['bottom_hook_score']}",
              f"- unclassified: {a['unclassified']}", "", "## Posts", ""]
    for r in a["posts"]:
        mult = f"{r['multiple']:.1f}x" if r["multiple"] else "?"
        lines.append(f"- {mult} · {r['formula']} · {r['words']} words · score {r['hook_score']}")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Rank collected posts by multiple over their account's median.")
    ap.add_argument("inputs", nargs="*", default=["-"])
    ap.add_argument("--hooks", default=HOOKS)
    ap.add_argument("--min-multiple", type=float, default=0)
    ap.add_argument("-o", "--out", help="write the pattern file (markdown) here")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    rows = []
    for p in args.inputs:
        rows += read_any(p)
    a = analyse(rows, load_formulas(args.hooks))
    if not a["n"]:
        print("no usable rows: need views and hook per row", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(a, indent=2, ensure_ascii=False))
    else:
        render(a, args.min_multiple)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(to_markdown(a))
        print(f"wrote {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
