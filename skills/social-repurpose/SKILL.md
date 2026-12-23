---
name: social-repurpose
description: >-
  Turn one piece of the brand's own material (a blog article, a release note,
  a guide, a talk, a long video, an approved topic) into native variants for
  each platform: Instagram carousel or reel, Facebook post, X thread,
  LinkedIn post or document, TikTok video, YouTube Short or community post.
  Use when asked to "repurpose this", "turn this article into posts", "make
  this work on every platform", "cross-post this", or when one approved topic
  should run on several platforms.
---

# social-repurpose

Read `../_shared/RULES.md` first. One good source holds four to six posts;
the job is to extract what stands alone and give each piece the format its
platform rewards. Never paste the same text everywhere.

## Input

The brand's own material only: its articles, docs, release notes, talks,
videos, or a topic approved in `.social/plan.md`. Read the whole source
first. Skip any part that names or compares against a competitor: published
posts never name one (`never_mention` in `rules.yaml`).

## Extract, do not summarise

| pull | what it is | goes best to |
| --- | --- | --- |
| claims | a sentence that would start an argument | short video, X post, LinkedIn post |
| numbers | figures with their source | carousel or document, X post |
| situations | a scene with a cost | short video, Facebook post |
| mechanisms | "what actually happens is..." | carousel, LinkedIn document, YouTube long-form |
| steps / checklists | a sequence | carousel, TikTok photo carousel, X thread |
| mistakes | what people get wrong | short video |
| quotable lines | sentences that already land | story frame, X post |
| FAQs | each one a candidate answer video | Shorts, TikTok, reels |

List the finds with counts before writing. Under four: the source is thin,
say so.

## Map to platforms

For each find, propose the platform and format, the audience from
`audiences.yaml`, and a hook formula from `../_lib/hooks.json` (all
different). Each post stands alone: the viewer never read the source, so no
"as we wrote in the blog". The call to action can point to the source through
the platform's link surface (profile link, description, first comment where
the brand allows it).

Respect the week: repurposed posts replace slots in `.social/plan.md`, they
do not add extra ones.

## Output

```
SOURCE  <title> (1,100 words, 7 FAQs, published <date>)
FOUND   3 claims, 5 numbers (all sourced), 1 situation, 2 mechanisms, 7 FAQs

instagram carousel   #11  five questions before choosing A or B
x         thread     #8   A or B: it depends on one number
linkedin  document   #11  the checklist, one step per page
youtube   short      #9   "How much does it cost?" (figure from the source, dated)
```

Draft on request, one at a time, through the platform skill named in each
line (`instagram-carousel`, `x-thread`, ...). Do not dump all drafts at once.
Append each planned post to `.social/log.md`.
