---
name: facebook-dm
description: >-
  Write the brand's Messenger replies from its Facebook Page: answers to
  people who wrote first, support hand-offs for complaints, replies to
  comment-to-message flows, and partnership messages to local businesses or
  groups, with at most two follow-ups. Use when asked "answer this Messenger
  message", "what do we reply in the Page inbox", "message this business",
  or when a Page message is a complaint.
---

# facebook-dm

Read `../_shared/RULES.md` and follow `../_shared/DM.md`. Facebook
specifics:

- **Who wrote first**: Page messages are almost always raised hands. Answer
  the question in the first reply; do not open with a menu.
- **Messaging windows**: Meta restricts when and how a Page may message a
  person after their last message, and what automated messages may contain.
  Automation only through Meta's own tools or an approved partner, inside
  those rules; a person handles anything outside them.
- **Saved replies** in the Page inbox are fine for the first line of common
  answers; personalise the rest.
- **Support hand-off**: the official support channel, no order or payment
  details in Messenger unless that is the brand's official support channel.
- **Partnership messages** to other Pages: four lines as in `DM.md`; never to
  Pages that did not interact unless the owner decides, and never in bulk.
- Never share anyone's contact details; never move a conversation to a
  personal number.

Output: the message, its length, the two follow-ups with their days, through
`social-humanize`. A person sends each one.
