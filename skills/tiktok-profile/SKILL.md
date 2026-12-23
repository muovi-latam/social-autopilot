---
name: tiktok-profile
description: >-
  Score the brand's TikTok profile out of 100 against a 10-item rubric
  covering name, handle, bio, link, picture, pinned videos, grid, activity, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "fix our TikTok profile", "TikTok bio", "what should we pin on TikTok", or when social-profile
  or social-audit points here.
---

# tiktok-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 10 items, 100 points, with full marks and the usual failure
for each.

```bash
python3 ../_lib/lint_post.py --platform tiktok --format bio --brand <brand> field.txt
```

## Specifics

- Bio within 80 characters (help centre; some accounts report more).
- Pinned three and grid covers with four to six words decide whether a visitor follows.

## Output

```
SCORE  41/100
  name                3/10   Only the brand name with emoji.
  bio                 7/14   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
