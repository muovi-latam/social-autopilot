---
name: social-profile
description: >-
  Score the brand's profiles across every platform for consistency and
  clarity (name, handle, bio, link, picture, pinned content, recent activity)
  and decide which platform profile to fix first; then hand off to the
  platform's own profile skill for the rubric and rewrites. Use when asked to
  "audit our profiles", "are our accounts consistent", "fix our bios
  everywhere", "why don't people follow us", or when social-audit finds views
  without follows.
---

# social-profile

Read `../_shared/RULES.md` first. A profile is a **decision screen**: someone
arrives from one post and has about three seconds to decide whether there is
more of this and whether it is for them.

## Input

Screenshots or pasted text of each profile: name field, handle, bio, link,
picture, pinned or featured content, highlights or sections, and the first
row or grid of recent posts. Do not log in or open the profiles on the
owner's behalf.

## Cross-platform checks (score each 0-2, show the table)

| check | 2 points when |
| --- | --- |
| same name | the brand name reads the same everywhere |
| handle | the same handle, or a difference that is explained |
| picture | the same mark, legible at 40 px |
| one-line promise | every bio says who it is for and what changes, in the brand's words from `voice.md` |
| link | each profile link goes where its bio promises; at most two destinations |
| contact | contact buttons go to the brand's official support, never a personal number |
| recent activity | posted in the last 7 days on each platform the brand keeps |
| audiences | each platform speaks to the audience `audiences.yaml` gives it |
| rules | nothing in any bio breaks `rules.yaml` (run `lint_post.py --format bio` where the platform has one) |
| dormant accounts | none left looking active with old content; archive or say so |

## Decide the order

Fix first the platform that sends the most traffic (from `social-audit`), or
the one with the lowest score. Then hand off: `instagram-profile`,
`facebook-profile`, `x-profile`, `linkedin-profile`, `tiktok-profile`,
`youtube-profile`. Each has its own rubric and limits.

## Output

The table, the total out of 20, the order of fixes, and for each platform one
line saying what loses the most points. Scores are honest: most first passes
land around half. Nothing is changed on any platform; the owner edits each
field by hand.
