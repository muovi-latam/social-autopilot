---
name: instagram-carousel
description: >-
  Build an Instagram carousel in the brand's voice and template: the cover
  that earns the swipe, one idea per slide, the recap slide, the call to
  action, alt text, the caption, and the 1080x1350 slide files from the
  brand's templates. Use when asked for a "carousel", "slides", "swipe post",
  or when an idea is a list, steps, a comparison or a before/after that would
  die as a single image.
---

# instagram-carousel

Read `../_shared/RULES.md` first, then `voice.md` and `templates/`.

A swipe is an interaction; a scroll is not. Instagram can show a carousel
again from a later slide to someone who did not engage, so slide 2 must also
work as a cover.

## Carousel or reel?

Carousel when the idea has a **sequence and gets re-read**: steps, a
checklist, a comparison, a price breakdown from a source, a before/after.
Reel (`instagram-reel`) when it needs motion or a payoff seen happening. One
claim alone is neither: an X post or a story frame.

## Structure

6 to 10 slides (platform maximum 20, verified; under 5 the swipe never
starts).

```
1        COVER     the hook, 6 to 8 words filling about a third of the slide,
                   high contrast, legible as a grid thumbnail; one line of promise.
2        STAKES    why it matters, one sentence; works as a second cover.
3..N     ONE IDEA  per slide: headline of 3 to 7 words, at most 25 words under it.
N+1      RECAP     the whole thing as a list: the slide people screenshot and send.
LAST     ASK       one action: save it / the brand's offer / follow for part 2.
```

## Copy and design rules

- The cover is most of the result. Score it with
  `python3 ../_lib/hookscore.py --hook "<cover>"`.
- No paragraph slides: over 25 words, split.
- Number the slides (3/8). Brand handle small on every slide, in the corner
  the template gives.
- Build at 1080x1350 (4:5, inside Instagram's 4:5 to 1.91:1, verified); keep
  text inside the template's text slots and the platform's safe area.
- Colours, fonts and logo only from `templates/`: never invent a palette.
- Photos: the brand's own work first (with consent of anyone shown); AI
  images only as a fallback, in one style, labelled (`--ai-image` / `--ai-video`), with no
  text, faces, logos, screens or numbers inside the generated image.
- Alt text on every slide, at least the cover.

## Building the files

Only after the copy is approved. Render from the brand's template (the
application renders server-side; in a session, HTML at 1080x1350 per slide
screenshotted to PNG works). Type no smaller than 32 px.

## Output

Slide copy first, as a numbered list readable in ten seconds; then the
caption through `instagram-post` (usually Job B); alt text; the image
prompts or photo list. Everything through `social-humanize` and
`lint_post.py`.

```
CAROUSEL · 8 slides · audience: riders
1  COVER   BEFORE YOU BUY A NEW CHAIN
           Check this one link first.
...
7  RECAP   The three checks, in order.
8  ASK     Save it for your next ride.
```

Review it and post it yourself.
