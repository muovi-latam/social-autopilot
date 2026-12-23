#!/usr/bin/env python3
"""
hookscore.py - score the first line of a short video (Instagram and Facebook
Reels, TikTok, YouTube Shorts), a carousel cover or a post's first line on
five properties strong hooks share, and rank a batch against each other.

Method adapted from instagram-agent-skill (MIT, Jake Schincariol); the word
lists are generic English and Spanish, with no industry vocabulary. Accents
are optional everywhere.

The five checks, each 0-100:
  LENGTH       sayable in about three seconds (5-13 words)
  SPECIFICITY  a number, a name, money, a date: something checkable
  STAKES       something the viewer could lose, a tension word
  FRONTLOAD    the payload in the first four words, no throat-clearing
  ADDRESS      aimed at one viewer (second person or an imperative)

What this is NOT: a view predictor. It is a filter for weak hooks: greetings,
preambles, abstract lines and lines that take five seconds to say. Trust the
retention graph over this script. It has not been validated on a corpus.

Usage
  python3 hookscore.py hooks.txt                 # one hook per line, ranked
  python3 hookscore.py --hook "Don't oil a dirty chain. Clean it first."
  python3 hookscore.py hooks.txt --lang es
  python3 hookscore.py hooks.txt --terms brand_terms.txt   # extra concrete nouns, one per line
  python3 hookscore.py hooks.txt --json

Exit code 0 if the best hook is 70 or more, else 1. Stdlib only, no network.
"""

import argparse
import json
import re
import statistics
import sys
import unicodedata

WPM = 165
LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ"
WORD_RE = re.compile(rf"[{LETTERS}0-9$€£%'’-]+")
NUMBER_RE = re.compile(
    r"[$€£]\s?\d[\d.,]*"
    r"|\b\d[\d.,]*\s?(?:%|k\b|m\b|x\b|hrs?\b|hours?\b|horas?\b|min\b|minutes?\b|minutos?\b"
    r"|sec\b|seconds?\b|segundos?\b|days?\b|d[ií]as?\b|weeks?\b|semanas?\b|months?\b|mes(?:es)?\b"
    r"|years?\b|a[nñ]os?\b|times\b|veces\b)?",
    re.IGNORECASE)
PROPER_RE = re.compile(r"(?<!^)(?<![.!?]\s)\b[A-ZÀ-ÖØ-Þ][a-zß-öø-ÿ]{2,}\b")
HASHTAG_RE = re.compile(r"(?:^|\s)#\w+")
EMOJI_RE = re.compile("[\U0001F300-\U0001FAFF\u2600-\u27BF]")



def _read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def norm(token):
    t = unicodedata.normalize("NFD", token.lower().strip("'’"))
    return "".join(c for c in t if unicodedata.category(c) != "Mn")


SPOKEN_NUMBERS = {
    # en
    "zero", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "fifteen", "twenty", "thirty", "forty", "fifty", "hundred",
    "thousand", "million", "half", "double", "triple", "dozen", "twice",
    # es
    "cero", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez",
    "once", "doce", "quince", "veinte", "treinta", "cuarenta", "cincuenta", "cien",
    "ciento", "mil", "millon", "millones", "mitad", "doble", "triple", "docena",
}
MONEY_WORDS = {
    "dollars", "dollar", "euros", "euro", "pounds", "price", "cost", "costs", "fee",
    "fees", "invoice", "budget", "quote", "rent", "salary", "bill",
    "pesos", "dolares", "precio", "costo", "factura", "presupuesto", "alquiler", "sueldo", "cuota",
}
STAKES = {
    # en
    "never", "nobody", "no", "not", "nothing", "wrong", "mistake", "mistakes", "lost",
    "lose", "losing", "cost", "costs", "expensive", "broke", "broken", "risk", "danger",
    "dangerous", "careful", "truth", "lie", "secret", "hidden", "free", "paid", "pay",
    "saved", "save", "before", "until", "without", "but", "except", "problem", "fine",
    "worse", "worst", "hate", "regret", "should", "only", "still", "already", "vs",
    "versus", "really", "stop", "late", "urgent", "fail", "failed", "twice",
    "don't", "dont", "won't", "wont", "can't", "cant", "isn't", "isnt", "doesn't", "doesnt",
    # es
    "nunca", "jamas", "nadie", "ninguno", "ninguna", "ni", "mal", "error", "errores",
    "perdi", "perder", "pierde", "costo", "cuesta", "caro", "cara", "roto", "rota",
    "riesgo", "peligro", "cuidado", "ojo", "verdad", "mentira", "secreto", "gratis",
    "pague", "pagaste", "ahorrar", "antes", "hasta", "sin", "pero", "salvo", "problema",
    "multa", "peor", "deberias", "solo", "todavia", "ya", "tarde", "urgente",
}
WEAK_OPENERS = [
    "so", "hi", "hello", "hey", "ok", "okay", "well", "today", "basically", "honestly",
    "um", "uh", "i want to", "i wanted to", "let me", "lets talk", "in this video",
    "in today's", "this is", "there is", "there are", "did you know", "have you ever",
    "one of", "what is", "here is",
    "bueno", "hola", "buenas", "buen dia", "gente", "hoy", "basicamente", "sinceramente",
    "eh", "a ver", "quiero", "les quiero", "vamos a", "les cuento", "te cuento",
    "en este", "esto es", "hay", "sabias que", "una de", "lo que", "la verdad", "entonces",
]
IMPERATIVES = {
    "stop", "check", "look", "watch", "save", "try", "use", "copy", "ask", "compare",
    "never", "don't", "dont", "do", "start", "skip", "avoid", "read", "write", "clean",
    "fix", "turn", "open", "close", "call", "keep", "remember", "pick", "choose",
    "revisa", "mira", "guarda", "fijate", "proba", "usa", "copia", "pregunta", "compara",
    "evita", "abri", "cerra", "limpia", "llama", "elegi", "deja", "nunca", "no",
}
AMBIGUOUS_IMPERATIVES = {"no", "nunca", "never", "do", "turn", "keep", "pregunta"}
SECOND_PERSON = {
    "you", "your", "you're", "youre", "yours", "yourself",
    "vos", "te", "tu", "tus", "tenes", "tienes", "sos", "eres", "usted", "ustedes",
    "podes", "puedes", "sabes", "necesitas", "queres", "quieres", "deberias",
}
FIRST_PERSON = {"i", "i'm", "im", "my", "we", "we're", "our", "us",
                "yo", "me", "mi", "mis", "nosotros", "nos", "nuestro", "nuestra"}

DEALBREAKERS = [
    (re.compile(r"(?i)^\s*[¡!]?\s*(?:hi|hello|hey (?:guys|everyone|there)|hola|buenas|buen d[ií]a|qu[eé] tal)\b"),
     "Greeting. Nobody opened the app to be greeted."),
    (re.compile(r"(?i)\b(?:in (?:this|today'?s) (?:video|reel|post)|today i(?:'m| am) going to|i want to (?:talk|show|tell)|"
                r"en (?:este|el) (?:video|reel|post)|hoy (?:les|te) (?:traigo|quiero)|(?:les|te) voy a (?:contar|mostrar))\b"),
     "Preamble. Delete it and start with what you promise."),
    (re.compile(r"(?i)^\s*(?:don'?t scroll|stop scrolling|wait for it|watch (?:till|until) the end|"
                r"no scrollees|no deslices|quedate hasta el final)"),
     "Begs for attention instead of earning it."),
    (HASHTAG_RE, "Hashtag in the hook. Hashtags go at the end of the caption, if anywhere."),
    (EMOJI_RE, "Emoji in the hook. The on-screen line has room for words or an emoji, not both."),
]


def clamp(n):
    return max(0.0, min(100.0, n))


def words(text):
    return WORD_RE.findall(re.sub(r"(?<=\d)[.,](?=\d{3}(?!\d))", "", text))


def tokens(text):
    return [norm(w) for w in words(text)]


def check_length(text):
    n = len(words(text))
    secs = n / (WPM / 60.0)
    chars = len(text.strip())
    if 5 <= n <= 13:
        score = 100.0
    elif n < 5:
        score = clamp(100 - (5 - n) * 20)
    else:
        score = clamp(100 - (n - 13) * 11)
    if chars > 65:
        score -= 12
    return clamp(score), f"{n} words, {chars} chars, ~{secs:.1f}s spoken (want 5-13 words)"


def check_specificity(text, terms):
    nums = [n.strip() for n in NUMBER_RE.findall(text) if n.strip()]
    propers = set(PROPER_RE.findall(text))
    low = tokens(text)
    in_nums = {norm(t) for n in nums for t in words(n)}
    spoken = [w for w in low if (w in SPOKEN_NUMBERS or w in MONEY_WORDS) and w not in in_nums]
    nouns = sorted({w for w in low if w in terms})
    hits = len(nums) + len(propers) + len(spoken) + min(len(nouns), 1)
    score = 15.0 if hits == 0 else clamp(45 + hits * 30)
    found = ", ".join(nums[:2] + sorted(propers)[:2] + spoken[:2] + nouns[:1])
    return score, (f"{hits} concrete marker(s)" + (f": {found}" if found
                   else " - no number, no name, nothing checkable"))


def check_stakes(text):
    markers = sorted({x for x in tokens(text) if x in STAKES})
    if re.search(r"[$€£]\s?\d", text):
        markers.append("a price")
    n = len(markers)
    score = {0: 20.0, 1: 70.0}.get(n, 100.0)
    return score, f"{n} tension marker(s)" + (f": {', '.join(markers[:4])}" if markers
                                              else " - nothing is at stake in this line")


def check_frontload(text, terms):
    w = words(text)
    if not w:
        return 0.0, "empty"
    low = [norm(x) for x in w]
    head = " ".join(low[:4]) + " "
    penalty, hit = 0, None
    for weak in WEAK_OPENERS:
        if head.startswith(norm(weak) + " "):
            penalty, hit = 30, weak
            break
    payload = None
    for i, token in enumerate(low):
        if (token in STAKES or token in SPOKEN_NUMBERS or token in MONEY_WORDS or token in terms
                or NUMBER_RE.match(w[i]) or (i and PROPER_RE.match(w[i]))):
            payload = i
            break
    if payload is None:
        base, where = 30.0, "no payload word anywhere in the line"
    elif payload <= 3:
        base, where = 100.0, f"payload at word {payload + 1}"
    elif payload <= 6:
        base, where = 70.0, f"payload at word {payload + 1}, could move forward"
    else:
        base, where = 40.0, f"payload at word {payload + 1}, too late"
    return clamp(base - penalty), where + (f"; weak opener \"{hit}\"" if hit else "")


def check_address(text):
    low = tokens(text)
    if any(x in SECOND_PERSON for x in low):
        return 100.0, "speaks to the viewer"
    if low and low[0] in IMPERATIVES:
        return 90.0, f"imperative opener (\"{low[0]}\")"
    later = [x for x in low[1:] if x in IMPERATIVES and x not in AMBIGUOUS_IMPERATIVES]
    if later:
        return 90.0, f"imperative (\"{later[0]}\")"
    if any(x in FIRST_PERSON for x in low):
        return 70.0, "first person, no viewer named"
    return 35.0, "third person, nobody in the room"


CHECKS = ["LENGTH", "SPECIFICITY", "STAKES", "FRONTLOAD", "ADDRESS"]


def run(text, terms=frozenset()):
    results = {
        "LENGTH": check_length(text),
        "SPECIFICITY": check_specificity(text, terms),
        "STAKES": check_stakes(text),
        "FRONTLOAD": check_frontload(text, terms),
        "ADDRESS": check_address(text),
    }
    flags = [msg for pattern, msg in DEALBREAKERS if pattern.search(text)]
    scores = [results[c][0] for c in CHECKS]
    overall = clamp(statistics.mean(scores) * 0.6 + min(scores) * 0.4 - len(flags) * 15)
    verdict = "STRONG" if overall >= 70 and min(scores) >= 55 and not flags else (
        "OK" if overall >= 50 else "WEAK")
    return results, overall, verdict, flags


def score_lines(lines, terms=frozenset()):
    payload = []
    for line in lines:
        results, overall, verdict, flags = run(line, terms)
        payload.append({
            "hook": line,
            "checks": {k: {"score": round(v[0], 1), "detail": v[1]} for k, v in results.items()},
            "weakest": min(CHECKS, key=lambda c: results[c][0]),
            "flags": flags, "score": round(overall, 1), "verdict": verdict,
        })
    return payload


def bar(score, width=24):
    filled = round(score / 100 * width)
    return "#" * filled + "." * (width - filled)


def render_one(p, out=None):
    out = out or sys.stdout
    print("\nHOOK SCORE\n" + "=" * 62, file=out)
    print(f"  \"{p['hook']}\"\n", file=out)
    for name in CHECKS:
        c = p["checks"][name]
        print(f"  {name:<13} {bar(c['score'])} {c['score']:5.1f}\n  {'':<13} {c['detail']}", file=out)
    print("-" * 62, file=out)
    print(f"  {'HOOK SCORE':<13} {bar(p['score'])} {p['score']:5.1f}   {p['verdict']}", file=out)
    for f in p["flags"]:
        print(f"\n  DEALBREAKER  {f}", file=out)
    if p["verdict"] != "STRONG":
        print(f"\n  Weakest property: {p['weakest']}. Fix that one and re-run.", file=out)
    print("", file=out)


def render_table(rows, out=None):
    out = out or sys.stdout
    print("\nHOOK RANKING\n" + "=" * 78, file=out)
    for i, r in enumerate(rows, 1):
        hook = r["hook"] if len(r["hook"]) <= 62 else r["hook"][:59] + "..."
        print(f"{'->' if i == 1 else '  '} {r['score']:5.1f} {r['verdict']:<7} {hook}", file=out)
        print(f"        weakest: {r['weakest']} ({r['checks'][r['weakest']]['score']:.0f})", file=out)
        for f in r["flags"]:
            print(f"        dealbreaker: {f}", file=out)
    print("\nUse the top one. If the top one is under 50, none of these is the hook yet.\n", file=out)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Score hooks on five properties (English and Spanish).")
    ap.add_argument("input", nargs="?", default="-", help="file with one hook per line, or -")
    ap.add_argument("--hook", help="score one hook given on the command line")
    ap.add_argument("--lang", default="auto", help="en, es or auto (word lists cover both; kept for clarity)")
    ap.add_argument("--terms", help="file with extra concrete nouns for this brand, one per line")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    terms = frozenset()
    if args.terms:
        with open(args.terms, encoding="utf-8") as fh:
            terms = frozenset(norm(t.strip()) for t in fh if t.strip() and not t.startswith("#"))
    if args.hook:
        lines = [args.hook]
    else:
        raw = sys.stdin.read() if args.input == "-" else _read_text(args.input)
        lines = [l.strip() for l in raw.splitlines() if l.strip()]
    if not lines:
        print("nothing to score", file=sys.stderr)
        return 2
    payload = score_lines(lines, terms)
    if args.json:
        print(json.dumps(payload if len(payload) > 1 else payload[0], indent=2, ensure_ascii=False))
    elif len(payload) == 1:
        render_one(payload[0])
    else:
        render_table(sorted(payload, key=lambda r: -r["score"]))
    return 0 if max(p["score"] for p in payload) >= 70 else 1


if __name__ == "__main__":
    sys.exit(main())
