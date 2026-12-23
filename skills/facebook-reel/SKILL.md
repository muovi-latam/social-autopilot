---
name: facebook-reel
description: >-
  Write a Facebook Reel for the brand's Page: three scored hooks, the spoken
  script, on-screen text, a timed beat sheet within Facebook's 90-second
  Reels limit, the shot list and the caption. Use when asked for "a Facebook
  reel", "a video for our Page", "adapt this reel for Facebook", or when a
  Facebook reel slot from social-plan needs drafting. Writes only.
---

# facebook-reel

Read `../_shared/RULES.md` and follow `../_shared/VIDEO.md`. Facebook
specifics:

```bash
python3 ../_lib/hookscore.py hooks.txt
python3 ../_lib/beats.py script.txt --target 30 --platform facebook
```

- **Length**: the Reels API accepts 3 to 90 seconds (verified); `beats.py`
  fails a script over 90 s. Aim for 15 to 45.
- **Frame**: 9:16, 1080x1920 recommended, 540x960 minimum (verified).
- **Audience**: Facebook's audience for a brand is often older and more local
  than on TikTok or Instagram: check `audiences.yaml` and say the place, the
  situation and the number plainly.
- **Cross-posting**: an Instagram reel can be shared to Facebook, but a
  watermark from another app is not reused; export clean files.
- **Captions on**: most Facebook video plays muted; subtitles burned in.
- **Caption**: written with `facebook-post` (the reel already hooked them:
  the caption carries the context and the one ask).
- **A reel published as a Page story** cannot exceed 60 seconds (verified);
  see `facebook-story`.
- AI-generated or altered footage: the brand's disclosure (`--ai-image` / `--ai-video`) and
  Facebook's AI label.

Output: the receipt from `VIDEO.md`, then "Review it and post it yourself."
