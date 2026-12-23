---
name: x-profile
description: >-
  Score the brand's X profile out of 100 against a 9-item rubric
  covering name, handle, bio, link, header, pinned post, recent posts, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "fix our X profile", "score our X bio", "what should we pin on X", or when social-profile
  or social-audit points here.
---

# x-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 9 items, 100 points, with full marks and the usual failure
for each.

```bash
python3 ../_lib/lint_post.py --platform x --format bio --brand <brand> field.txt
```

## Specifics

- Bio within 160 characters and name within 50 (help centre); lint with `--format bio` and `--format name`.
- Pin the post or thread that best shows the account's value, and refresh it when it goes stale.

## Output

```
SCORE  41/100
  name                3/10   Emoji strings or a campaign slogan.
  handle              3/6   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
