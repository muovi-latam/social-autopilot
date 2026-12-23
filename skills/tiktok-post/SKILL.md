---
name: tiktok-post
description: >-
  Write and lint the TikTok caption for a video or photo post in the brand's
  voice: the first line people see over the video, search phrases TikTok
  reads, a few specific hashtags and one ask, checked against TikTok's
  limits (2,200 UTF-16 units for video captions; 90 and 4,000 for photo
  title and description) and the brand's rules.yaml. Use when asked for "a
  TikTok caption", "TikTok description", "hashtags for TikTok", or when a
  TikTok video or photo post needs text.
---

# tiktok-post

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform tiktok --brand <brand> caption.txt                    # video
python3 ../_lib/lint_post.py --platform tiktok --format photo_title --brand <brand> title.txt
python3 ../_lib/lint_post.py --platform tiktok --format photo_description --brand <brand> desc.txt
```

Limits come from TikTok's Content Posting API reference (verified): video
caption 2,200 UTF-16 units, photo title 90, photo description 4,000. The
linter counts UTF-16 units, so emoji count double.

## The job of a TikTok caption

The video carries the hook. The caption is read over the video in one or two
lines (about 100 characters show before "more", an unverified heuristic), and
**TikTok search reads it**. So:

```
Line 1     what the video is, in the words people search ("squeaky brakes after rain fix").
Line 2     optional: context or the one ask (save it / part 2 tomorrow / the brand's offer).
Hashtags   3 to 5 specific ones (topic, niche, place); never #fyp, #viral, #foryou.
```

Captions are not where links work: point to the profile link.

## Rules on top of the shared ones

- On-screen text and spoken words matter more for search than the caption:
  the main phrase appears in all three.
- Tag other creators only with their agreement; duets and stitches follow
  `tiktok-video`.
- Branded or paid content: the brand's disclosure (`--sponsored`) and
  TikTok's content disclosure setting switched on.
- AI-generated or significantly edited realistic content: TikTok's AI label
  and the brand's disclosure (`--ai-image` / `--ai-video`).

## Output

The caption, through `social-humanize` and the linter, then:

```
TIKTOK CAPTION READY · line 1: 64 chars · 4 hashtags · search phrase in caption, on screen and spoken · lint READY
```

Review it and post it yourself.
