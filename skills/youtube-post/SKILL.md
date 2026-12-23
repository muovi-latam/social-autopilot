---
name: youtube-post
description: >-
  Write and lint the metadata for a YouTube video or Short: the title (100
  characters), the description (5,000) with its first lines, chapters, links
  and disclosures, and the thumbnail brief, checked against YouTube's limits
  and the brand's rules.yaml. Use when asked for "a YouTube title", "the
  description", "chapters", "thumbnail idea", "tags", or when a youtube-short
  or youtube-video script is approved and needs its upload text.
---

# youtube-post

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform youtube --format title --brand <brand> title.txt
python3 ../_lib/lint_post.py --platform youtube --format description --brand <brand> description.txt
```

## Title (100 characters, verified)

- One promise, kept by the video. Front-load the words people search; the
  end may be cut on small screens.
- Three options from different formulas (`../_lib/hooks.json`), scored with
  `hookscore.py`. No clickbait the video does not deliver; no ALL CAPS.

## Description (5,000 characters, verified)

```
Lines 1-2   what the viewer gets, with the search phrase; this shows in
            search and above "more" (about 150 characters, unverified).
Body        a short summary, sources for every figure, the brand's links
            (only domains contact_data allows).
Chapters    for videos with sections: the first timestamp 00:00, at least 3
            timestamps in ascending order, each chapter at least 10 seconds
            (verified, help centre).
Credits     music licences, people shown (with consent), partners.
Disclosure  paid promotion ticked in YouTube's settings and the brand's
            disclosure (--sponsored); altered or synthetic realistic content
            declared in YouTube's setting (--ai-image / --ai-video).
```

Hashtags: up to three, at the end, specific.

## Thumbnail brief (long-form; Shorts use a frame)

16:9 for videos, 9:16 for Shorts, at least 640 px wide, JPG or PNG, under
50 MB on desktop (verified). Brief: one subject, three to five words of
text at most, high contrast, readable at 160 px wide, matching the title's
promise; colours and fonts from `templates/`. No faces of people who did not
agree, no fake UI, no competitor logos. AI imagery labelled.

## Output

Title options with scores, the description, chapters, thumbnail brief,
through `social-humanize` and the linter, then:

```
YOUTUBE METADATA READY · title 58/100 · description 1,420/5,000 · 6 chapters from 00:00 · lint READY
```

Review it and upload it yourself.
