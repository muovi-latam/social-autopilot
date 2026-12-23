---
name: tiktok-video
description: >-
  Write a TikTok video script for the brand: three scored hooks, the spoken
  lines, on-screen text, timed beats, a shot list, sound choice and the
  caption, for one audience and one idea, including reply-to-comment videos,
  duets and stitches. Use when asked for "a TikTok", "a TikTok script",
  "what do we say in this TikTok", "reply to this comment with a video", or
  when a TikTok slot from social-plan needs drafting. Writes only.
---

# tiktok-video

Read `../_shared/RULES.md` and follow `../_shared/VIDEO.md`. TikTok
specifics:

```bash
python3 ../_lib/hookscore.py hooks.txt
python3 ../_lib/beats.py script.txt --target 25 --platform tiktok
```

- **Length**: the API accepts up to 10 minutes (verified; individual
  creators' limits vary). Most brand videos work at 15 to 40 seconds; longer
  only when every beat earns its place.
- **Hook**: TikTok audiences decide in the first second. Spoken line,
  on-screen line and first-frame motion all land in 0 to 2 seconds.
- **Native look**: filmed on a phone, vertical 9:16, a real person's hands
  or voice, captions on. A polished ad reads as an ad.
- **Series**: recurring formats ("Fix it in 60 seconds, part 4") build
  return viewers; name the series in the on-screen hook.
- **Reply videos**: a comment answered with a video shows the comment as a
  sticker. Take questions from `tiktok-reply` (formula #9).
- **Duet and stitch** only with content whose creator allows it, adding
  something real, never mocking; never with anyone in `never_mention`.
- **Sound**: original voice-over, or sounds from TikTok's commercial library
  for business accounts. Never music the brand has no rights to.
- **Search**: the phrase people type appears spoken, on screen and in the
  caption (`tiktok-post`).
- **Disclosure**: paid partnerships use TikTok's content disclosure setting;
  AI-generated realistic content carries TikTok's AI label and the brand's
  disclosure.

Output: the receipt from `VIDEO.md` plus the sound choice, then "Review it
and post it yourself."
