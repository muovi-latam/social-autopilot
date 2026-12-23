---
name: facebook-post
description: >-
  Write and lint a Facebook Page post in the brand's voice (text, photo,
  album, link or reel caption): the opening that survives "See more", the
  body, one call to action and the link handling, checked against Facebook's
  limits and the brand's rules.yaml. Use when asked for "a Facebook post",
  "post this on our Page", "Facebook caption", or when a Facebook slot from
  social-plan needs text.
---

# facebook-post

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform facebook --brand <brand> post.txt
```

## What works on a Page

Facebook Pages reach people through shares, comments and groups more than
through followers. Posts that start a conversation among the audience (a
local question, a before/after, a clear opinion) travel; brochure copy does
not.

## The shape

```
Opening   1 to 2 lines before "See more" (about 250 characters, an unverified
          heuristic). The hook or the news, concrete.
Body      short paragraphs; a list only if it is a real sequence.
Ask       ONE: comment with X / share with someone who / the brand's offer.
Link      if the post exists to send people somewhere, put the link at the
          end, once, on a domain `contact_data` in rules.yaml allows (the
          linter fails otherwise).
Hashtags  0 to 2; Facebook is not a hashtag platform.
```

The post limit usually cited (63,206 characters) is **unverified**: no
official page states it, so the linter only warns. Most good posts are under
80 words.

## Formats

- **Photo or album**: the brand's own photos first, with consent of anyone
  shown; alt text for each image.
- **Link post**: the preview carries the title; the text says why it is worth
  the click, never repeats the title.
- **Reel**: write it with `facebook-reel`; this skill writes its caption.
- **Event or offer**: dates, place and terms only from the sources;
  `{{fact}}` otherwise.
- **Groups**: posting in a group follows that group's rules and is done by a
  person in their own name; never auto-post into groups.

## Rules on top of the shared ones

- Engagement bait ("like if you agree", "tag 3 friends", "share to win")
  is demoted by Facebook and banned here.
- Third-party Pages or people tagged only with their agreement.
- Sponsored or partner content carries the disclosure in `rules.yaml`
  (`--sponsored`) and Facebook's branded content tag.

## Output

The copy-ready post, the image list or prompts, alt text, then:

```
FACEBOOK POST READY
opening:    212 of ~250 chars before "See more"
ask:        one, comment with your street's worst pothole
link:       at the end, a domain contact_data allows
lint:       READY
```

Review it and post it yourself.
