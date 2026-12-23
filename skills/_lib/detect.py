#!/usr/bin/env python3
"""
detect.py - a five-signal style check: does this draft read like the brand
talking to a person, or like stock copy?

It is a writing-quality check, not an AI detector and not a way to get past
one. It cannot tell who wrote a text and must never be used to claim a text
is "undetectable" or to hide that AI helped write it. Disclosure is decided
by the brand's rules.yaml and the platform's rules, not by this score.

Five local heuristics, 0-100, higher reads better:
  VARIETY      sentence-length variation (flat rhythm reads as boilerplate)
  SPECIFICITY  numbers, names, dates, money per 100 words
  STOCK        stock words and phrases from slop.json, per 100 words
  TYPOGRAPHY   invisible characters, em dashes, ellipses, hard spaces
  VOICE        personal pronouns, preferred words (--prefer, taken from
               voice.md by the skill) against the brand's banned_words
               (rules.yaml), and structural tells

Verdict: the mean weighs 60%, the weakest signal 40%. PASS needs 70+ with no
signal under 55. Exit code 0 only on PASS.

Method adapted from instagram-agent-skill (MIT, Jake Schincariol).

Usage
  python3 detect.py draft.txt
  python3 detect.py draft.txt clean.txt               # before and after
  python3 detect.py draft.txt --brand brands/example --prefer you --prefer we  # language: audiences.yaml
  python3 detect.py draft.txt --lang es --json

Stdlib only, no network, reads only.
"""

import argparse
import json
import os
import re
import statistics
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
LEX = os.path.join(HERE, "slop.json")

SENT_RE = re.compile(r"[^.!?\n]+[.!?]*")
WORD_RE = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)?")
PRONOUNS = re.compile(
    r"\b(?:i|me|my|we|us|our|you|your|yo|me|mi|mis|nosotros|nosotras|nos|nuestro|nuestra|"
    r"vos|te|tu|tus|usted|ustedes|les)\b", re.IGNORECASE)
NUMBERS = re.compile(
    r"[$€£]\s?\d|\b\d[\d.,]*%?|\b(?:two|three|four|five|six|seven|eight|nine|ten|twenty|hundred|"
    r"thousand|million|half|double|monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
    r"january|february|march|april|june|july|august|september|october|november|december|"
    r"dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|veinte|cien|mil|millones|mitad|doble|"
    r"lunes|martes|miércoles|jueves|viernes|sábado|domingo|enero|febrero|marzo|abril|mayo|"
    r"junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b", re.IGNORECASE)
PROPER = re.compile(r"(?<![.!?]\s)(?<![¿¡])(?<!^)\b[A-ZÀ-ÖØ-Þ][a-zß-öø-ÿ]{2,}\b", re.MULTILINE)
CONTRACTION = re.compile(r"\b\w+'(?:s|re|ve|ll|d|t|m)\b", re.IGNORECASE)


def clamp(n):
    return max(0.0, min(100.0, n))


def scale(value, good, bad):
    if good == bad:
        return 50.0
    return clamp((value - bad) / (good - bad) * 100)


def sentences(text):
    return [s.strip() for s in SENT_RE.findall(text) if len(s.split()) > 2]


def words(text):
    return WORD_RE.findall(text)


def _pattern(find):
    return re.compile(r"(?<![\w-])" + re.escape(find).replace(r"\ ", " ").replace(" ", r"\s+") + r"(?![\w-])",
                      re.IGNORECASE)


def check_variety(text):
    lens = [len(s.split()) for s in sentences(text)]
    if len(lens) < 4:
        return 50.0, "too short to judge"
    mean = statistics.mean(lens)
    cv = statistics.pstdev(lens) / mean if mean else 0
    return scale(cv, 0.70, 0.22), f"variation {cv:.2f} across {len(lens)} sentences (want 0.55+)"


def check_specificity(text):
    w = words(text)
    if len(w) < 25:
        return 50.0, "too short to judge"
    hits = len(NUMBERS.findall(text)) + len(set(PROPER.findall(text)))
    density = hits * 100 / len(w)
    return scale(density, 6.0, 0.5), f"{hits} concrete markers, {density:.1f} per 100 words (want 4+)"


def check_stock(text, lex, lang):
    w = words(text)
    if not w:
        return 50.0, "empty"
    hits, found = 0, []
    for e in lex["words"] + lex["phrases"]:
        if e.get("lang", "any") not in ("any", lang) and lang != "all":
            continue
        n = len(_pattern(e["find"]).findall(text))
        if n:
            hits += n
            found.append(e["find"])
    density = hits * 100 / len(w)
    detail = f"{hits} stock terms, {density:.1f} per 100 words"
    if found:
        detail += " (" + ", ".join(sorted(found)[:4]) + (", ..." if len(found) > 4 else "") + ")"
    return scale(density, 0.0, 4.0), detail


def check_typography(text):
    invisible = sum(1 for c in text if unicodedata.category(c) == "Cf")
    em = text.count("—")
    curly = sum(text.count(c) for c in "‘’“”")
    ellip = text.count("…")
    nbsp = sum(text.count(c) for c in "\u00a0\u202f\u2007\u2009")
    total = invisible * 4 + em * 2 + curly * 0.25 + ellip + nbsp
    per1k = total * 1000 / max(len(text), 1)
    return scale(per1k, 0.0, 12.0), (f"{invisible} invisible, {em} em dash, {curly} curly quote, "
                                     f"{ellip} ellipsis, {nbsp} hard space")


def check_voice(text, lex, lang, prefer, avoid):
    w = words(text)
    if len(w) < 25:
        return 50.0, "too short to judge"
    per100 = 100 / len(w)
    person = len(PRONOUNS.findall(text)) * per100
    contractions = len(CONTRACTION.findall(text)) * per100 if lang in ("en", "all") else 0.0
    pref = sum(len(_pattern(p).findall(text)) for p in prefer) * per100
    avd = sum(len(_pattern(a).findall(text)) for a in avoid)
    tells, names = 0, []
    for s in lex["structures"]:
        if s.get("lang", "any") not in ("any", lang) and lang != "all":
            continue
        try:
            n = len(re.compile(s["regex"], re.MULTILINE).findall(text))
        except re.error:
            continue
        if n:
            tells += n
            names.append(s["id"])
    score = (scale(person + contractions + pref * 0.5, 9.0, 1.0) * 0.6
             + clamp(100 - tells * 22) * 0.4 - avd * 10)
    detail = (f"{person:.1f} personal pronouns per 100 words, {tells} structural tell(s), "
              f"{avd} avoided brand word(s)")
    if names:
        detail += " [" + ", ".join(names[:4]) + "]"
    return clamp(score), detail


CHECKS = ["VARIETY", "SPECIFICITY", "STOCK", "TYPOGRAPHY", "VOICE"]


def run(text, lex, lang="en", prefer=(), avoid=()):
    results = {
        "VARIETY": check_variety(text),
        "SPECIFICITY": check_specificity(text),
        "STOCK": check_stock(text, lex, lang),
        "TYPOGRAPHY": check_typography(text),
        "VOICE": check_voice(text, lex, lang, prefer, avoid),
    }
    scores = [results[c][0] for c in CHECKS]
    overall = statistics.mean(scores) * 0.6 + min(scores) * 0.4
    verdict = "PASS" if overall >= 70 and min(scores) >= 55 else ("REVIEW" if overall >= 50 else "REWRITE")
    return results, overall, verdict


def bar(score, width=24):
    filled = round(score / 100 * width)
    return "#" * filled + "." * (width - filled)


def render(results, overall, verdict, label=None, out=None):
    out = out or sys.stdout
    title = "STYLE CHECK" + (f"  -  {label}" if label else "")
    print("\n" + title + "\n" + "=" * max(len(title), 62), file=out)
    for name in CHECKS:
        score, detail = results[name]
        print(f"  {name:<12} {bar(score)} {score:5.1f}\n  {'':<12} {detail}", file=out)
    print("-" * 62, file=out)
    print(f"  {'STYLE':<12} {bar(overall)} {overall:5.1f}   {verdict}", file=out)
    if verdict != "PASS":
        print(f"\n  Weakest signal: {min(CHECKS, key=lambda c: results[c][0])}. Fix that first.", file=out)
    print("", file=out)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Five-signal style check for a draft (not an AI detector).")
    ap.add_argument("input", nargs="?", default="-")
    ap.add_argument("compare", nargs="?", help="second file, to show before/after")
    ap.add_argument("--lang", help="en, es or all (default: the brand's language, else en)")
    ap.add_argument("--brand", help="brand kit folder: language (audiences.yaml) and banned_words (rules.yaml)")
    ap.add_argument("--platform", help="with --brand: use the language of the audience on this platform")
    ap.add_argument("--prefer", action="append", default=[], help="a word or phrase voice.md asks for (repeatable)")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--lexicon", default=LEX)
    args = ap.parse_args(argv)

    with open(args.lexicon, encoding="utf-8") as fh:
        lex = json.load(fh)
    prefer, avoid, lang = list(args.prefer), [], (args.lang or "en").lower()
    if args.brand:
        from brandkit import language_for, load_brand
        brand = load_brand(args.brand)
        avoid = list(brand["rules"]["banned_words"])
        if not args.lang:
            lang = language_for(brand, args.platform)

    def read(p):
        if p == "-":
            return sys.stdin.read()
        with open(p, encoding="utf-8") as fh:
            return fh.read()

    targets = [(args.input, read(args.input))] + ([(args.compare, read(args.compare))] if args.compare else [])
    payload = []
    for name, text in targets:
        results, overall, verdict = run(text, lex, lang, prefer, avoid)
        payload.append({"source": name, "lang": lang,
                        "checks": {k: {"score": round(v[0], 1), "detail": v[1]} for k, v in results.items()},
                        "style_score": round(overall, 1), "verdict": verdict})
        if not args.json:
            render(results, overall, verdict, label=os.path.basename(name) if args.compare else None)
    if args.json:
        print(json.dumps(payload if args.compare else payload[0], indent=2, ensure_ascii=False))
    elif args.compare:
        a, b = payload
        print(f"  {a['style_score']:.1f} {a['verdict']}  ->  {b['style_score']:.1f} {b['verdict']}   "
              f"({b['style_score'] - a['style_score']:+.1f})\n")
    return 0 if payload[-1]["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
