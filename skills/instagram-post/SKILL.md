---
name: instagram-post
description: >-
  Write and lint the Instagram caption for a reel, carousel or photo in the
  brand's voice: the line that survives the "more" cut, the body, one call to
  action, search phrases and a few specific hashtags, checked against
  Instagram's limits and the brand's rules.yaml. Use when asked to "write the
  caption", "Instagram caption", "hashtags for this", when an Instagram slot
  from social-plan needs text, or before any Instagram caption is shown as
  final.
---

# instagram-post

Read `../_shared/RULES.md` first. One linter, and it runs:

```bash
python3 ../_lib/lint_post.py --platform instagram --brand <brand> caption.txt
python3 ../_lib/lint_post.py --platform instagram --brand <brand> --ai-image caption.txt  # or --ai-video, --sponsored
```

It prints what the feed shows before "more" (about 125 characters, an
unverified heuristic) and every check. Read the box first.

## Decide which job the caption has

- **Job A, the media already hooked them** (a reel, whose hook is in its
  first two seconds): the caption carries the ask, the context that makes the
  ask make sense, and the words people search. It is not a second hook.
- **Job B, the caption is the content** (a photo, a carousel cover that opens
  a loop): line one is the hook, concrete and short, cut at a cliff, not
  mid-clause.

Say which one and why.

## The shape

```
Line 1     ~125 visible chars. A: the ask, plainly. B: the hook.
           Never a greeting, a hashtag or an emoji first.
Body       2 to 6 short paragraphs, a blank line between each.
           Search phrases live here, as a person would type them.
Ask        ONE: save it / comment a WORD / link in profile / the brand's offer.
Hashtags   3 to 5 specific ones on their own last line, or none.
```

Limits (`../_lib/platforms.json`): 2,200 characters, 30 hashtags and 20
mentions per the Graph API (verified); Instagram announced a five-hashtag cap
in December 2025 (unverified on an official page; the linter warns above 5);
a lower habit in `voice.md` wins (the brand kit has no hashtag field, so the
linter does not enforce it). Most captions land at 300
to 600 characters.

## Hashtags and search

Hashtags are labels, not reach: topic plus place or niche, never `#viral`,
`#fyp`, `#explore`. Instagram search reads caption text, so put the phrase
the brand wants to be found for in a normal sentence.

## Rules on top of the shared ones

- Links in captions are not clickable: "link in profile" instead.
- Any handle other than the brand's own needs that account's consent.
- Alt text for photos and carousels: one or two plain sentences.
- A keyword ask is one sayable word with no spaces, and only if the brand
  can deliver it (an auto-reply set up in Instagram's own tools, or a person).

## The loop

1. Decide Job A or B. 2. Draft in the voice of `voice.md`. 3.
`social-humanize`. 4. `lint_post.py`: fix every FAIL, decide every WARN out
loud. 5. Print the copy-ready caption, then:

```
CAPTION READY
job:        A, the reel carries the hook
visible:    118 of ~125 chars before the cut
ask:        one, save it
hashtags:   3
lint:       READY
```

Review it and post it yourself.
