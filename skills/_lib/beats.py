#!/usr/bin/env python3
"""
beats.py - turn a short-video script (Instagram or Facebook Reel, TikTok,
YouTube Short) into a timed beat sheet before anyone records it.

One line of the script is one beat. It estimates how long each line takes to
say, stacks them into timecodes, and flags what kills a short video in the
edit: a hook past the three-second mark, a beat long enough for the viewer to
leave, a run of beats with nothing concrete, no loop back to the first line,
and a total over the platform's maximum (from platforms.json).

Speaking rate defaults to 165 words per minute (conversational English and
Spanish both land in the 150-190 band). Time yourself reading one script
aloud and pass --wpm; the brand's voice.md is the place to record it.

Method adapted from instagram-agent-skill (MIT, Jake Schincariol).

Usage
  python3 beats.py script.txt
  python3 beats.py script.txt --target 30 --platform tiktok
  python3 beats.py script.txt --wpm 180 --platform youtube
  python3 beats.py script.txt --json

Exit code 1 if the script runs past the platform's verified maximum, else 0.
Stdlib only, no network.
"""

import argparse
import json
import os
import re
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORMS_JSON = os.path.join(HERE, "platforms.json")

LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ"
WORD_RE = re.compile(rf"[{LETTERS}0-9$€£%'’-]+")
SENT_RE = re.compile(r"[^.!?]+[.!?]*")
CONCRETE_RE = re.compile(r"[$€£]\s?\d|\b\d[\d.,]*\b|(?<!^)\b[A-ZÀ-ÖØ-Þ][a-zß-öø-ÿ]{2,}\b", re.MULTILINE)
SPOKEN_CONCRETE = {
    "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "twenty",
    "fifty", "hundred", "thousand", "million", "half", "double", "dollars", "euros",
    "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez",
    "veinte", "cincuenta", "cien", "mil", "millones", "mitad", "doble", "pesos",
}
STOPWORDS = {
    "the", "a", "an", "and", "or", "but", "if", "of", "to", "in", "on", "at", "for",
    "with", "is", "are", "was", "it", "this", "that", "you", "your", "we", "i", "my",
    "be", "do", "not", "no", "so", "just", "can", "will", "have", "has",
    "el", "la", "los", "las", "un", "una", "y", "o", "pero", "si", "de", "del", "al",
    "en", "con", "por", "para", "que", "es", "son", "se", "lo", "le", "me", "te", "nos",
    "mi", "tu", "su", "yo", "vos", "ya", "mas", "muy", "como", "esto", "esta", "este",
}
HOOK_WINDOW = 3.0
MAX_BEAT = 4.0
ABSTRACT_RUN = 3
MAX_KEYS = {
    "instagram": "reel_max_seconds",
    "facebook": "reel_max_seconds",
    "tiktok": "video_max_seconds",
    "youtube": "shorts_max_seconds",
}



def _read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def norm(token):
    t = unicodedata.normalize("NFD", token.lower().strip("'’"))
    return "".join(c for c in t if unicodedata.category(c) != "Mn")


def words(text):
    return WORD_RE.findall(re.sub(r"(?<=\d)[.,](?=\d{3}(?!\d))", "", text))


def tc(seconds):
    m, s = divmod(seconds, 60)
    return f"{int(m)}:{s:04.1f}"


def concrete(text):
    return len(CONCRETE_RE.findall(text)) + sum(1 for w in words(text) if norm(w) in SPOKEN_CONCRETE)


def split_beats(raw, wps):
    beats = []
    for line in [l.strip() for l in raw.splitlines()]:
        if not line:
            continue
        if len(words(line)) / wps <= MAX_BEAT * 1.5:
            beats.append(line)
            continue
        buf = ""
        for part in [p.strip() for p in SENT_RE.findall(line) if p.strip()]:
            candidate = (buf + " " + part).strip()
            if buf and len(words(candidate)) / wps > MAX_BEAT:
                beats.append(buf)
                buf = part
            else:
                buf = candidate
        if buf:
            beats.append(buf)
    return beats


def platform_max(platform, path=PLATFORMS_JSON):
    if not platform:
        return None, False
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    p = data["platforms"].get(platform)
    if not p or platform not in MAX_KEYS:
        raise ValueError(f"no short-video maximum for {platform!r}; one of {sorted(MAX_KEYS)}")
    entry = p["media"].get(MAX_KEYS[platform]) or {}
    return entry.get("value"), bool(entry.get("verified"))


def analyse(raw, wpm=165, target=None, platform=None, platforms_path=PLATFORMS_JSON):
    wps = wpm / 60.0
    beats = split_beats(raw, wps)
    if not beats:
        return None
    rows, clock = [], 0.0
    for i, text in enumerate(beats):
        n = len(words(text))
        dur = n / wps
        rows.append({"n": i + 1, "start": round(clock, 2), "dur": round(dur, 2), "words": n,
                     "text": text, "concrete": concrete(text), "label": "", "flags": []})
        clock += dur
    total = clock
    for r in rows:
        if r["n"] == 1:
            r["label"] = "HOOK"
    rows[-1]["label"] = "CTA" if len(rows) > 1 else "HOOK/CTA"
    for r in rows:
        if not r["label"] and r["start"] <= total / 2 < r["start"] + r["dur"]:
            r["label"] = "MID"

    notes, over_max = [], False
    if rows[0]["dur"] > HOOK_WINDOW:
        rows[0]["flags"].append(f"hook runs {rows[0]['dur']:.1f}s, past {HOOK_WINDOW:.0f}s")
        notes.append(f"Beat 1 takes {rows[0]['dur']:.1f}s. Cut it to {int(HOOK_WINDOW * wps)} words or fewer.")
    if rows[0]["concrete"] == 0:
        notes.append("Beat 1 has no number, name or price. Hooks without something checkable get scrolled.")
    long_beats = [r["n"] for r in rows if r["dur"] > MAX_BEAT]
    for r in rows:
        if r["dur"] > MAX_BEAT:
            r["flags"].append(f"{r['dur']:.1f}s on one beat")
    if long_beats:
        notes.append(f"Beat(s) {', '.join(map(str, long_beats))} run past {MAX_BEAT:.0f}s: split the line "
                     "or change what is on screen inside it.")
    run, start = 0, None
    for r in rows:
        if r["concrete"] == 0:
            run += 1
            start = start if start is not None else r["n"]
            if run == ABSTRACT_RUN:
                notes.append(f"Beats {start}-{r['n']} have nothing concrete. Put a number, a name or a price in one.")
        else:
            run, start = 0, None
    first = {norm(w) for w in words(rows[0]["text"]) if norm(w) not in STOPWORDS}
    last = {norm(w) for w in words(rows[-1]["text"]) if norm(w) not in STOPWORDS}
    loop = sorted(first & last)
    notes.append(f"Loops: the last beat repeats \"{', '.join(loop[:3])}\" from the hook." if loop else
                 "No loop. Echo one word from beat 1 in the last beat for a clean replay.")
    if target:
        delta = total - target
        if abs(delta) <= target * 0.1:
            notes.append(f"Length on target ({total:.1f}s against {target:g}s).")
        elif delta > 0:
            notes.append(f"{delta:.1f}s over target. Cut about {int(delta * wps)} words.")
        else:
            notes.append(f"{-delta:.1f}s under target. Short is usually right.")
    mx, mx_ok = platform_max(platform, platforms_path)
    if mx:
        if total > mx:
            over_max = mx_ok
            notes.append(f"{total:.1f}s is over {platform}'s maximum of {mx}s"
                         + ("" if mx_ok else " (unverified)") + ".")
        else:
            notes.append(f"Within {platform}'s maximum of {mx}s.")
    return {"wpm": wpm, "target": target, "platform": platform, "total_seconds": round(total, 2),
            "total_words": sum(r["words"] for r in rows), "beats": rows, "notes": notes,
            "over_max": over_max}


def render(a, out=None):
    out = out or sys.stdout
    head = (f"BEAT SHEET  ·  {a['total_words']} words  ·  ~{a['total_seconds']:.1f}s at {a['wpm']:g} wpm"
            + (f"  ·  target {a['target']:g}s" if a["target"] else "")
            + (f"  ·  {a['platform']}" if a["platform"] else ""))
    print("\n" + head + "\n" + "=" * max(len(head), 72), file=out)
    for r in a["beats"]:
        label = f"{r['label']:<8}" if r["label"] else " " * 8
        print(f"  {tc(r['start'])}  {r['dur']:4.1f}s  {label}{r['text']}", file=out)
        for f in r["flags"]:
            print(f"  {'':>6}  {'':>5}  {'':<8}^ {f}", file=out)
    print("-" * max(len(head), 72), file=out)
    for n in a["notes"]:
        print(f"  - {n}", file=out)
    print("", file=out)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Time a short-video script into a beat sheet.")
    ap.add_argument("input", nargs="?", default="-", help="script file, or -")
    ap.add_argument("--wpm", type=float, default=165)
    ap.add_argument("--target", type=float, help="target length in seconds")
    ap.add_argument("--platform", help="instagram, facebook, tiktok or youtube: checks the maximum length")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    raw = sys.stdin.read() if args.input == "-" else _read_text(args.input)
    try:
        a = analyse(raw, wpm=args.wpm, target=args.target, platform=(args.platform or "").lower() or None)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2
    if not a:
        print("empty script", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(a, indent=2, ensure_ascii=False))
    else:
        render(a)
    return 1 if a["over_max"] else 0


if __name__ == "__main__":
    sys.exit(main())
