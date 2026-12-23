---
name: linkedin-document
description: >-
  Build a LinkedIn document post (the PDF carousel people swipe in the feed)
  for the brand: a cover that earns the swipe, one idea per page, a recap,
  one ask, the post text, and the PDF from the brand's templates within
  LinkedIn's 300-page, 100 MB limits. Use when asked for "a LinkedIn
  carousel", "a document post", "turn this checklist into a PDF post",
  "slides for LinkedIn".
---

# linkedin-document

Read `../_shared/RULES.md` first, then `voice.md` and `templates/`.

## Document or text post?

A document when the idea is a **sequence that gets saved**: a checklist, a
framework, steps, a before/after, a breakdown of sourced numbers. One claim
alone is a text post (`linkedin-post`).

## Structure

8 to 12 pages (LinkedIn allows one document per post, up to 300 pages and
100 MB; values from the help centre, read via its search excerpt).

```
1        COVER    the promise in 6 to 8 words filling a third of the page,
                  high contrast; a subtitle saying who it is for.
2        STAKES   why it matters, one sentence.
3..N     ONE IDEA per page: headline of 3 to 7 words, at most 30 words under it.
N+1      RECAP    the whole thing on one page.
LAST     ASK      one action; the brand's name and handle, no contact data of people.
```

## Design

- Page size from `templates/` (square 1080x1080 or portrait 1080x1350 are
  common); type no smaller than 32 px at that size, so it reads on a phone.
- Colours, fonts and logo only from `templates/`.
- Real screenshots of the brand's own product or work; AI images only as a
  fallback, labelled.
- Export a flattened PDF (layered PDFs can fail to upload).
- Title the document in the upload dialog: it shows on the post.

## The post text

Written with `linkedin-post`: two lines that make the swipe worth it, no
repetition of the cover, one ask.

## Output

Page copy as a numbered list first (readable in ten seconds), then the post
text, then the PDF once the copy is approved. Copy through
`social-humanize`; post text through `lint_post.py --platform linkedin`.
Review it and post it yourself.
