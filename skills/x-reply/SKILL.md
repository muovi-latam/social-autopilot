---
name: x-reply
description: >-
  Handle replies and mentions of the brand on X: triage them (complaint,
  lead, substance, question, support, noise), draft answers that fit one
  post, move complaints to private messages and support, and decide when not
  to answer. Use when the owner pastes X replies or mentions and says "answer
  these", "what do we reply", "someone is complaining about us on X".
---

# x-reply

Read `../_shared/RULES.md` and follow `../_shared/REPLY.md`. X specifics:

- **Everything is public and quotable.** A reply can be screenshotted out of
  context: write each one so it reads well alone.
- **One post per reply**, inside 280 weighted characters (lint with
  `--platform x`).
- **Complaints**: one public reply moving it to private messages ("Sorry
  about this. Can you send us a DM so we can look at it?"), then the support
  channel. Never argue in public, never quote order details.
- **Pile-ons**: when many accounts reply about one issue, one public post from
  the brand (approved by the owner) beats fifty replies.
- **Mentions that are not addressed to the brand** (people talking about it):
  answer only if it adds something the person would want; never insert the
  brand into conversations to sell.
- **Quote posts** of the brand: answer the quote only for substance; ignore
  dunks.
- **Mute or block** for abuse and spam is the owner's decision; say which and
  why.
- Never reply to or about anyone in `never_mention`.

Output as in `REPLY.md`, each reply with its weighted count, through
`social-humanize`. The owner posts them.
