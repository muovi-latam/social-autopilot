---
name: facebook-profile
description: >-
  Score the brand's Facebook Page out of 100 against a 10-item rubric
  covering name, profile and cover image, intro, buttons, pinned post, recent posts, reviews, then rewrite the parts that lose the most points in the brand's
  voice, in fix-first order. Use when asked "fix our Facebook Page", "score our Page", "improve the Page intro", or when social-profile
  or social-audit points here.
---

# facebook-profile

Read `../_shared/RULES.md` and follow `../_shared/PROFILE.md` (input,
scoring, fix-first rewrites, re-score). The rubric is `rubric.json` in this
folder: 10 items, 100 points, with full marks and the usual failure
for each.

Facebook has no profile-field format in `platforms.json`; lint the intro as a post (`--platform facebook`).

## Specifics

- Page names follow Facebook's naming rules: no keyword stuffing.
- The action button goes to an official channel that is answered.
- Reviews or recommendations: answer them; never incentivise or fabricate them.

## Output

```
SCORE  41/100
  page_name           3/10   Keyword stuffing or a different name from the brand's site.
  profile_cover       5/10   ...
```

Then copy-ready rewrites, most points lost first, each through
`social-humanize` and the linter where a format exists. Re-score and show the
delta honestly. Nothing is saved to the platform; the owner edits each field.
