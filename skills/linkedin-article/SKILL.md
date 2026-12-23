---
name: linkedin-article
description: >-
  Write a LinkedIn article (or newsletter edition) for the brand's Page or a
  founder: a title and subtitle that promise one thing, a lede with the
  situation, sections with evidence from the brand's own work, a clear
  takeaway, and the short post that shares it, within LinkedIn's
  125,000-character article limit. Use when asked for "a LinkedIn article",
  "a newsletter issue", "a long-form post on LinkedIn", or when a post would
  run past 3,000 characters.
---

# linkedin-article

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform linkedin --format article --brand <brand> article.md
python3 ../_lib/lint_post.py --platform linkedin --brand <brand> share-post.txt
```

## When an article

When the idea needs more than 3,000 characters to be useful: a case study, a
method, a post-mortem, a guide. Articles are limited to 125,000 characters
(verified, help centre); most good ones are 800 to 2,000 words.

## Structure

```
Title      one promise, plain words, under about 70 characters so it is not cut
           in previews (a heuristic). Score it with hookscore.py.
Subtitle   who it is for and what they get.
Cover      from templates/; no AI image of real people or readable text.
Lede       the situation, concrete, in three or four sentences.
Sections   3 to 6, each with a heading that says its point; evidence from the
           brand's sources; one example per section.
Takeaway   what the reader can do on Monday.
About      one line on the brand; no sales pitch.
```

## Rules on top of the shared ones

- Every figure, quote and claim traceable to a source, named in the text or
  linked. Unknowns stay `{{fact}}` until the person fills them.
- A founder's article is in their voice and about what they did; drafted at
  their request and approved by them.
- Customer stories only with written consent, no names otherwise.
- Competitors never named, even in comparisons; compare against "the usual
  way" instead.

## The share post

A separate `linkedin-post`: the most useful line from the article as the
opening, why it matters, the link. Not the article's first paragraph pasted.

## Output

Outline first for approval, then the full draft through `social-humanize`
and `detect.py`, then the share post through the linter. Review it and
publish it yourself.
