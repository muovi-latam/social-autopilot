---
name: x-thread
description: >-
  Write an X thread for the brand: a first post that stands alone and earns
  the click, one idea per post, numbered when it is a sequence, a recap and
  one ask at the end, each post checked against the 280 weighted-character
  limit. Use when asked for "a thread", "turn this into a thread", "explain
  this on X", or when an article, release or checklist needs more than one
  post on X.
---

# x-thread

Read `../_shared/RULES.md` first. Write the parts in one file separated by a
line holding only `---`; the linter checks each part:

```bash
python3 ../_lib/lint_post.py --platform x --format thread --brand <brand> thread.txt
```

## Thread or post?

A thread when the idea has a **sequence** (steps, a story with turns, a
breakdown) and each part adds something. If it fits in one post, it is one
post (`x-post`). Five to nine posts is the usual range; past twelve, the end
plays to nobody.

## Structure

```
1      HOOK      stands alone: the claim or the result, concrete, no "A thread".
                 It is the only post most people read.
2      STAKES    why it matters to the reader.
3..N   ONE IDEA  per post; a number ("3/") only when it is a real sequence.
N+1    RECAP     the whole thing in one post: the one people repost.
LAST   ASK       one: follow for the next one / the brand's page / reply with X.
```

Links go in the last post (or a reply to the first), not the first, unless
the link is the point.

## Rules on top of the shared ones

- Each post makes sense quoted alone: no "as I said above".
- Images where they explain (a chart from a sourced figure, a screenshot of
  the brand's own product), with alt text.
- Figures from sources, with the source named in the post or the recap.
- AI images labelled (`--ai-image` / `--ai-video`).

## Output

The thread as numbered posts with each weighted count, through
`social-humanize` and the linter, then:

```
THREAD READY · 7 posts · longest 268 / 280 weighted · link in post 7 · lint READY
```

Review it and post it yourself.
