---
name: instagram-reel
description: >-
  Write an Instagram Reel from a raw idea in the brand's voice: three scored
  hooks, the spoken script, the on-screen text, a timed beat sheet, the shot
  list and the caption. Use when asked for "a reel", "a script for a video",
  "a hook", "what do I say in this video", "write a reel about X", or when an
  Instagram reel slot from social-plan needs drafting. Writes only.
---

# instagram-reel

Read `../_shared/RULES.md` and follow `../_shared/VIDEO.md` (the shape, the
three-hook loop, on-screen text, visuals). This file adds Instagram's norms.

```bash
python3 ../_lib/hookscore.py hooks.txt
python3 ../_lib/beats.py script.txt --target 30 --platform instagram
```

## Instagram specifics

- **Length**: 15 to 45 seconds for most reels; the API accepts 3 seconds to
  15 minutes (verified). Under 7 seconds only inflates loops.
- **Frame**: 9:16, 1080x1920. Keep text out of the top and bottom bands and
  the right-hand action rail; the template in `templates/` sets the size.
- **Cover**: choose a frame or upload one with four words of text; the grid
  shows it cropped to 4:5 or 3:4, so keep the text centred.
- **Sends and saves** are the signals worth designing for: a reel someone
  sends to a friend says "this is you" or "we need this".
- **Audio**: original voice-over or licensed audio from Instagram's library.
  Trending audio only if it fits; never music the brand has no right to.
- **Collab**: a reel with a partner can be posted as a collaboration on both
  profiles, with that partner's agreement.
- **Caption**: Job A in `instagram-post`.
- **AI**: if any shot is AI-generated or materially altered, Instagram's AI
  label and the brand's disclosure apply (`--ai-image` / `--ai-video`).

## Output

```
REEL READY
audience:   riders
hook:       #3 Before you, 86 STRONG
length:     27.9 s in 9 beats at 165 wpm
on screen:  6 cards
open:       {{fact: price of a chain}} in beat 4
caption:    instagram-post, Job A, lint READY

Reply "yes" to log it, or tell me what to change. Review it and post it yourself.
```

On "yes", append to `.social/log.md`.
