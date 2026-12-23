---
name: social-audit
description: >-
  Post-mortem on what the brand already published on any platform: rank posts
  by multiple over the account's median and by shares and saves per reach,
  split by platform, format and audience, find what separates the top from
  the bottom, and write the findings where social-plan reads them. Use when
  the owner pastes analytics and asks "what's working", "why did this flop",
  "read the metrics", "audit our content", "monthly review", or before
  planning a new month.
---

# social-audit

Read `../_shared/RULES.md` first. The only honest evidence of what works for
this brand is this brand's own results: every rule in this pack is a prior.

## Input

Ask the owner to paste or export analytics (screenshots are fine; the
application stores results per post when publishing APIs allow). Do not log
into any platform on their behalf. Ask for what exists, per post:

- views or impressions, reach, share of reach from non-followers;
- retention at 3 seconds and average watch time (video); the retention graph
  of the best and worst recent videos is worth more than everything else;
- shares or sends, saves, comments, follows, profile visits, link clicks;
- at minimum: the posts and their views.

Also read `.social/log.md` for each post's platform, format, audience, type,
hook formula and angle.

## Measure (show the working)

| metric | how | tells you |
| --- | --- | --- |
| multiple | views / account median on that platform | a hit or a normal day |
| non-follower reach | % of reach from non-followers | did it travel |
| 3 s retention | still watching at 3 s / started | the hook's grade |
| shares per reach | shares / reach | strongest signal: someone put their name on it |
| saves per reach | saves / reach | usefulness |
| follows per reach | follows / reach | did the profile convert |
| link clicks per visit | clicks / profile visits | did the bio send people on |

Compare platforms on multiples, never raw numbers.

## Find the pattern

Top five against bottom five, per platform, split by audience. In order:
3 s retention, hook formula, type and format, topic and season, length,
whether comments were answered in the first hour, and day and time **last**.
Each finding is a claim with evidence and a confidence: with 30 posts you can
see a pattern; with 6 you cannot, and say so.

Views without follows or clicks is a **profile** problem (`social-profile`
and the platform's `*-profile` skill). No views is a **hook** problem.

## Rules

Analytics are internal: never turn an internal number into a public claim
without the owner approving that number for that post.

## Output

```
AUDIT  ·  28 posts  ·  4 platforms  ·  <date range>

TOP BY MULTIPLE
  9.1x  instagram reel   #3   TEACH   ret3s 68%   140 saves
  ...
FINDINGS
1. 3 s retention explains most of it: top 64%, bottom 31% (n=12, high).
2. Checklists as LinkedIn documents: 4.2x vs 0.9x for text posts (n=6, medium).
STOP: offer posts in the feed.  MORE OF: "before you <action>" with a sourced figure.
```

Append to `.social/log.md`:

```
## AUDIT YYYY-MM-DD (n posts, range)
- works: ...
- does not work: ...
- top formulas: #3, #11
```
