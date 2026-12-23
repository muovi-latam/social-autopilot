---
name: youtube-profile
description: >-
  Score the brand's YouTube channel out of 100 against a 10-item rubric
  covering name, handle, picture, banner, description, links, trailer, sections, playlists, Shorts, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "audit our YouTube channel", "channel description", "channel banner and trailer", or when social-profile
  or social-audit points here.
---

# youtube-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 10 items, 100 points, with full marks and the usual failure
for each.

```bash
python3 ../_lib/lint_post.py --platform youtube --format channel_description --brand <brand> field.txt
```

## Specifics

- Channel description limit (1,000 characters) is unverified: the linter only warns.
- Trailer for non-subscribers, featured video for returning viewers, playlists titled in viewers' words.

## Output

```
SCORE  41/100
  name_handle         2/8   A handle nobody can say.
  picture_banner      5/10   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
