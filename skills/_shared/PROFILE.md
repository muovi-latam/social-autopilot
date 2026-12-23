# Scoring a profile

Platform profile skills (`*-profile`) follow this method with their own
`rubric.json`. Read `RULES.md` first.

1. **Input**: screenshots or pasted text of every field the rubric lists. Do
   not log in or open the profile on the owner's behalf.
2. **Score** every rubric item, show the table and the total out of 100.
   Most first passes land in the 30s or 40s: a generous score is useless.
3. **Rewrite in fix-first order**, most points lost first, because the owner
   changes each field by hand. Three options for the most visible field.
4. **Check** each rewritten field with
   `python3 ../_lib/lint_post.py --platform <p> --format <field> --brand <brand>`
   where `platforms.json` has a format for that field, and through
   `social-humanize`.
5. **Re-score** and show the delta honestly: if it reaches 78, say 78 and
   what the rest needs (usually a habit, not a field).

Rules: the bio says who it is for and what changes, in the words of
`voice.md`; no claims `rules.yaml` bans; the contact button goes to official
support, never a personal number; no competitor mentions; internal numbers
only if the owner approves them. Nothing is saved to the platform here.
