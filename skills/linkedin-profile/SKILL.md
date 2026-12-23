---
name: linkedin-profile
description: >-
  Score the brand's LinkedIn Page out of 100 against a 10-item rubric
  covering logo, tagline, about, cover, button, featured, posts, people, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "fix our LinkedIn Page", "write our LinkedIn tagline", "score our company page", or when social-profile
  or social-audit points here.
---

# linkedin-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 10 items, 100 points, with full marks and the usual failure
for each.

```bash
python3 ../_lib/lint_post.py --platform linkedin --format page_tagline --brand <brand> field.txt
```

## Specifics

- Tagline and about limits (120 and 2,000 characters) are unverified: the linter only warns on them (`--format page_tagline`, `--format page_description`).
- Never add or ask people to list the Page as their workplace on their behalf.

## Output

```
SCORE  41/100
  tagline             4/14   Buzzwords, or the company's legal name repeated.
  about               6/12   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
