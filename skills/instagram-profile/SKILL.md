---
name: instagram-profile
description: >-
  Score the brand's Instagram profile out of 100 against a 12-item rubric
  covering name field, bio, link, highlights, pinned posts, grid, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "optimize our Instagram", "fix the bio", "score our profile", "why don't people follow us on Instagram", or when social-profile
  or social-audit points here.
---

# instagram-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 12 items, 100 points, with full marks and the usual failure
for each.

```bash
python3 ../_lib/lint_post.py --platform instagram --format bio --brand <brand> field.txt
```

## Specifics

- The name field (not the handle) is indexed by Instagram search: three options of the form `Brand | what people search for`.
- Bio within 150 characters (help centre).
- Highlights named after real questions; the link at most two destinations.
- Pinned three: what the brand does, how it works, the best proof.

## Output

```
SCORE  41/100
  name_field          4/12   Only the brand name, or the name with an emoji.
  bio_first_line      6/12   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
