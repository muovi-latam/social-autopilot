---
name: social-plan
description: >-
  Plan a brand's social media week across Instagram, Facebook, X, LinkedIn,
  TikTok and YouTube: read the week's signals (shipped work, aggregated
  business data, discoveries, news, trends, research, past results), propose
  topics for a person to approve, then assign each approved topic a platform,
  format, audience, day and hook. Use when asked to "plan the week", "what do
  we post this week", "content calendar", "weekly plan", "topics for next
  week", or before drafting any post. Plans only: never posts or schedules.
---

# social-plan

The control room of the pack: this decides, the platform skills draft.
Read `../_shared/RULES.md` first; every rule there applies.

## Step 1: inputs

- The brand kit: `voice.md`, `rules.yaml`, `audiences.yaml` (which audience
  each platform speaks to, and in which language). A topic in
  `off_limits_topics` is never proposed, and its `keywords` never lead a
  pitch.
- `.social/log.md`: the last two weeks of angles and the latest
  `social-audit` block. Do not repeat an angle from the last 14 days; lean on
  what the audit says over-performs.
- `.social/research.md` (from `social-research`), if present: hook formulas
  and formats working in the niche now. It outranks the defaults here.
- The week's **signals**, each a short, dated, attributed fact. In the
  application they come from the source connectors; in a session, ask for
  them or read them from the files the person points to:
  - repository: merged work, releases, changelog (public paths only);
  - business data: **aggregates only** (demand by category, milestones,
    average rating). Never names, contact data or customer free text;
  - discoveries: what the team learned this week;
  - news and trends for the brand's industry and region, each with its link;
  - calendar: holidays, seasons, local events.

Then ask one question, once: **"Did anything happen this week worth
telling?"** If skipped, plan from the signals alone.

## Step 2: propose topics, get approval

Propose 4 to 7 topics. Each names the signal(s) it came from, the audience,
and the **angle**: a specific situation, not a subject ("the quote that
doubled because nobody wrote it down", not "pricing"). Mark any figure the
topic needs and whether a source has it.

Stop here until a person keeps, edits or drops each topic. Record the reasons
for drops in `.social/log.md`: the planner learns from them.

## Step 3: build the week from approved topics

- **Types**, about one each: *Proof* (a real outcome), *Teach* (one thing the
  viewer can do today), *Opinion* (a position from `voice.md` some disagree
  with), *Behind the work* (what shipped, how it is made), *Offer* (what the
  brand does, said plainly; at most every other week).
- **Platforms**: one topic can serve several, each in its native format
  (hand it to `social-repurpose`). Do not post the same text everywhere.
- **Formats per platform**: see the platform skills (`instagram-*`,
  `facebook-*`, `x-*`, `linkedin-*`, `tiktok-*`, `youtube-*`).
- Never two posts of the same type back to back on one platform.
- For each slot: platform, format, audience, type, angle, hook formula id from
  `../_lib/hooks.json`, the signal it came from, and any `{{fact}}` still open.
- Times: from the brand's own results if the audit has them; otherwise say
  plainly that the first two seconds matter far more than the hour.

## Step 4: output

```
WEEK OF <date>   signals: 3 shipped, 1 milestone (aggregate), 2 news, 1 discovery

MON  linkedin  document  clubs   TEACH    #11  three checks before an event ride
TUE  instagram reel      riders  PROOF    #1   the repair we did twice   {{fact: cost}}
WED  x         thread    riders  BEHIND   #13  why tune-ups now take one day
THU  tiktok    video     riders  TEACH    #15  squeal after rain: two-minute fix
SAT  youtube   short     riders  OPINION  #18  you don't need a new bike
```

Write it to `.social/plan.md`; append one line per slot to `.social/log.md`.
Then: "Say 'draft Tuesday' and I will write it." Each slot is drafted by its
platform skill and passes the quality gate in `../_shared/RULES.md` section
10 before it is shown as final. Nothing is scheduled here.
