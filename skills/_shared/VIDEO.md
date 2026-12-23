# Short vertical video (Reels, TikTok, Shorts, Facebook Reels)

The video skills (`instagram-reel`, `facebook-reel`, `tiktok-video`,
`youtube-short`) follow this method and add their platform's norms. Read
`RULES.md` first.

```bash
L=../_lib
python3 $L/hookscore.py hooks.txt --terms terms.txt   # rank hook options; terms.txt: the brand's own nouns from voice.md, one per line
python3 $L/beats.py script.txt --target 30 --platform <p>     # timed beat sheet
```

## Before writing

1. **One audience** from `audiences.yaml`. Never two in one video.
2. **Voice** from `voice.md`: language, register, who (if anyone) is on
   camera, speaking rate (`--wpm`).
3. **Formulas** from `../_lib/hooks.json`; **evidence** from
   `.social/research.md` outranks the defaults; the slot from
   `.social/plan.md` gives angle, formula and source.
4. **Thin idea?** Ask one batched question: what happened, where, what it
   cost or saved. A video needs one specific true thing.

## The shape

```
0:00-0:02   HOOK     the claim. Spoken line and on-screen line written separately.
                     Motion in the first frame.
0:02-0:07   STAKES   why it matters to the viewer, one line.
0:07-...    BODY     one idea per beat; the frame changes every beat.
LAST 3 s    PAYOFF   deliver what the hook promised, then the single ask.
LAST LINE   LOOP     echo one word from the hook.
```

## The loop

1. **Three hooks** from three formulas that fit; spoken and on-screen line for
   each.
2. **Score** with `hookscore.py`; show the ranking. Top under 50: no hook yet.
3. **Script** the winner in short spoken lines, the way the audience talks.
4. **Time** it with `beats.py --platform <p>`: fix every flag (hook past 3 s,
   beats over 4 s, three abstract beats in a row, no loop, over the
   platform's maximum).
5. **Humanize** (`social-humanize`), then the caption through the platform's
   post skill and `lint_post.py`.
6. **Print** the script, the on-screen cards with timings, the shot list, then
   a receipt: audience, hook and score, length, open `{{fact}}`s, caption
   status, and "Review it and post it yourself."

## On-screen text

Six words or fewer per card, readable at arm's length by someone not
listening yet; hook card up at frame 1; subtitles burned in (most people
watch muted first); keep inside the platform's safe area, at the template's size from `templates/` (captions,
buttons and the action rail sit on top of the edges).

## Visuals

Real footage of the brand's own work first. AI-generated visuals only as a
fallback, in the brand's template style, labelled (`RULES.md` section 7):
no faces, readable text, logos, app screens, ratings or prices inside the
generated image. Show the cost of any generation before running it.

## Rules that make the difference

One idea per video (two ideas: two videos). Numbers over adjectives, from
sources. No intro, no greeting, no logo sting. Change the frame every beat.
One ask.
