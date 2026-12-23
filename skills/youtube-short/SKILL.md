---
name: youtube-short
description: >-
  Write a YouTube Short for the brand: three scored hooks, the spoken script,
  on-screen text, a timed beat sheet within the three-minute Shorts limit,
  the shot list, and the title and description, optionally linking to a
  related long video. Use when asked for "a Short", "a YouTube Short script",
  "turn this into a Short", or when a YouTube Shorts slot from social-plan
  needs drafting. Writes only.
---

# youtube-short

Read `../_shared/RULES.md` and follow `../_shared/VIDEO.md`. YouTube
specifics:

```bash
python3 ../_lib/hookscore.py hooks.txt
python3 ../_lib/beats.py script.txt --target 35 --platform youtube
```

- **Length**: Shorts can be up to three minutes (verified, help centre);
  `beats.py` fails a script over 180 s. Most land at 20 to 60 seconds.
- **Frame**: vertical 9:16 (or square). Keep text clear of the bottom and
  right where title, channel name and buttons sit.
- **Search lives here too**: YouTube is a search engine. Put the phrase
  people type in the title, the first spoken line and the on-screen hook.
- **Related video**: a Short can link to one of the channel's long videos;
  use it when the Short is the teaser and the long video the answer.
- **Loop**: Shorts replay automatically; the last line echoing the hook
  pays off.
- **Sound**: original voice-over or YouTube's audio library; music with
  rights only.
- **Metadata**: title and description with `youtube-post`.
- **Altered or synthetic** realistic content: declare it in YouTube's
  upload setting and carry the brand's disclosure.

Output: the receipt from `VIDEO.md` plus the related-video choice, then
"Review it and upload it yourself."
