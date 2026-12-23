---
name: instagram-story
description: >-
  Write the day's Instagram Stories for the brand: the frame-by-frame
  sequence, which sticker goes where (poll, question box, quiz, link,
  countdown), and how answers turn into content or support. Use when asked
  for "stories", "what do we put in stories today", "story sequence", "poll
  idea", "question box", or to promote something without a feed post.
---

# instagram-story

Read `../_shared/RULES.md` first. The feed is how strangers find the brand;
stories are how people who already follow decide it is useful, and the one
surface where a tap becomes a conversation. Only followers see them, so the
job is depth, not reach.

## The daily shape

Three to seven frames; past seven, the last frames play to nobody.

```
1      OPEN    something happening today: hands, tools, a real screen.
2-3    MIDDLE  the content: a tip, a before/after, a how-to, a sourced figure.
4      ASK     one sticker.
5      CLOSE   the answer, the result, or tomorrow's setup.
```

Ask at frame 4, not 7.

## Stickers

| sticker | job |
| --- | --- |
| poll | the cheapest tap |
| question box | the audience's exact words; every answer is a hook (`hooks.json` #9) |
| quiz | teaching by being wrong |
| link | the only clickable surface besides the profile; point to the brand's own pages |
| countdown | a date people subscribe to: a launch, an event |
| "add yours" | reach beyond followers, occasionally |

## Rules on top of the shared ones

- Frame 1 shows something real; text on a flat colour gets tapped through.
- One idea per frame; talk to one person.
- Safe area on 1080x1920 from `templates/`: keep stickers and text away from
  the top and bottom edges. Stories video: up to 60 seconds per frame via the
  API (verified).
- Never repost a feed post without saying why it is worth going back.
- Question-box answers can carry complaints or personal data: never reshare
  one that does; complaints go to support (`instagram-dm`).
- Do not screenshot real customer messages or orders.
- Reply to each person who answered a sticker: they moved first. Never
  bulk-message people who did not interact.

## Output

```
STORIES · Tuesday · 5 frames · audience: riders
1  [hands spinning a wheel]       "Does yours wobble?"
2  [close-up of the rim]          "Spin it, watch the brake pad gap."
3  [text over photo]              "A wobble over 2 mm needs truing."   {{fact: source}}
4  [quiz] "Fix it yourself?"      Yes / Only small ones / No
5  [link sticker]                 "The full guide" -> brand page
After: answer each quiz reply; log question-box answers as angles.
```

Through `social-humanize`; any text over 125 characters through
`lint_post.py`. Review it and post it yourself.
