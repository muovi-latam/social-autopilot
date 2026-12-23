---
name: tiktok-photo
description: >-
  Build a TikTok photo carousel for the brand (swipeable images with music):
  a cover that stops the scroll, one idea per image, a recap, the title and
  description within TikTok's 90 and 4,000-character limits, up to 35
  images, from the brand's templates. Use when asked for "a TikTok
  carousel", "photo mode post", "slideshow for TikTok", or when a checklist
  or before/after should run on TikTok.
---

# tiktok-photo

Read `../_shared/RULES.md` first, then `voice.md` and `templates/`.

## Photo carousel or video?

Photo carousel when the idea is **steps, a list or a before/after** that
people swipe at their own pace and save. Video (`tiktok-video`) when it needs
motion or a voice.

## Structure

5 to 10 images (the API accepts up to 35, verified).

```
1        COVER    6 to 8 words, big, high contrast, inside the safe area
                  (the caption and buttons cover the bottom and right edges).
2..N     ONE IDEA per image: a short headline, at most 20 words.
N+1      RECAP    the list on one image.
LAST     ASK      save it / follow for part 2 / the brand's offer.
```

## Design

- 9:16 at 1080x1920 is the safest frame; photos up to 1080p and 20 MB each,
  WebP or JPEG (verified, media requirements).
- Colours, fonts, logo from `templates/`.
- The brand's own photos first; AI images only as a fallback, labelled with
  TikTok's AI label and the brand's disclosure.
- Music from TikTok's commercial library for business accounts.

## Title and description

Write them with `tiktok-post`:

```bash
python3 ../_lib/lint_post.py --platform tiktok --format photo_title --brand <brand> title.txt         # 90
python3 ../_lib/lint_post.py --platform tiktok --format photo_description --brand <brand> desc.txt   # 4,000
```

## Output

Image copy as a numbered list first, then title and description, then the
files after approval. Through `social-humanize` and the linter. Review it and
post it yourself.
