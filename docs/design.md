# Design

This is a proposal. Each section ends with the decisions still open.

## 1. The weekly loop

```
sources ──▶ signals ──▶ plan (topics) ──▶ drafts ──▶ checks ──▶ approval ──▶ publish ──▶ results
   ▲                       │ person approves             │ person approves                    │
   └───────────────────────┴─────────────────────────────┴──────────── feedback ◀──────────────┘
```

1. **Collect.** Each source connector turns raw input into *signals*: short, dated, attributed facts ("v2.3 shipped offline mode", "a competitor's checklist carousel did 6× its usual reach", "heat wave forecast for next week").
2. **Plan.** The planner reads the week's signals, the brand kit, the calendar of the past weeks and the results of past posts, and proposes topics. Each topic names the signals it came from.
3. **Topic approval.** A person keeps, edits or drops topics. Only approved topics are drafted.
4. **Draft.** For each topic: one text per platform, a layout from the brand's templates, the images or video it needs (with their cost shown before anything is generated).
5. **Check.** Rule checks (banned words, required disclosures, contact data, length, hashtags), fact checks (every figure and quote traced to a signal, or flagged), a quality score (hook readable at phone size, one idea, caption length) and a similarity check against collected competitor posts.
6. **Post approval.** Nothing is scheduled until a person approves the post. Editing a post after approval sends it back to draft.
7. **Publish** at the scheduled time per platform; posting by hand where a platform has no API access.
8. **Learn.** Reach and engagement per post feed the next week's planner, together with the reasons a person gave for rejecting a topic or a post.

## 2. Sources

Each source is a plugin with the same contract: `collect(since) → Signal[]`, its own credentials and its own cost reporting.

| Source | What it reads | Notes |
|---|---|---|
| Repository | Merged pull requests, releases, changelog | Public paths only; a secret scanner runs on everything it reads; private repos opt-in. |
| Business data | Counts and events from your own database or API (new demand by category, milestones, average rating) | Read-only, aggregates only. Never names, contact data or free text written by your customers. |
| Leads | Open demand worth sharing ("12 new cleaning requests in your area this week") | Aggregated and anonymised; never an individual customer's request. |
| Competitors | Public posts of a list of accounts: format, hook, caption, cadence, engagement | Official APIs first (e.g. Meta Ad Library, YouTube Data API). Third-party collectors are opt-in, use your own account and key, and store text and numbers only, never media. |
| News | RSS feeds and news APIs filtered by your industry and region | Every claim links back to its article in the signal. |
| Trends | Search and platform trend data for your keywords and region | |
| Calendar | Holidays, seasons, local events | |
| Discoveries | Notes a person adds by hand ("we learned X this week") | |

Open: which news and trends providers ship first; how competitor accounts are discovered (a fixed list, or suggested).

## 3. Brand kit

One folder per brand, versioned with the deployment:

- `voice.md`: tone, vocabulary, language and dialect, examples of good and bad posts.
- `rules.yaml`: banned words and claims, required disclosures (for example "AI-generated image"), contact-data policy, topics that are off-limits, competitor names never to mention.
- `templates/`: layouts for single images, carousels and short videos (fonts, colours, logo placement, safe zones per platform).
- `audiences.yaml`: who the posts speak to, per platform.

The rules are enforced by the checks in step 5, not only described to the model.

## 4. Platforms

| Platform | Publishing | Requirement |
|---|---|---|
| Instagram | API (Graph API with Facebook Login, professional account linked to a Page): built | A Meta app with `instagram_basic`, `instagram_content_publish`, `pages_read_engagement`; a Page token. 100 API posts per 24 h. |
| Facebook | API (Pages API): built | Same Meta app, with `pages_manage_posts` and `publish_video`. |
| X | By hand first; API optional | The API needs a paid tier for posting at volume. |
| YouTube (Shorts) | API (Data API) | A Google OAuth app; uploads stay private until Google audits the app. |
| LinkedIn | By hand first; API after approval | Company-page posting needs LinkedIn's approval of the app. |
| TikTok | Drafts to the app's inbox first | Public posting needs TikTok's audit of the app. |

"By hand" means the post is fully prepared, and the calendar gives a download, a copy-text button and a "mark as posted" action.

## 5. Models and cost

- The text model and the image model are configurable per step; any provider with tool calling works for text.
- Every call records model, tokens or units, and cost. A weekly budget stops AI and paid data calls when reached; editing and publishing keep working.
- Each step has a kill switch.

## 6. Shape of the system

Proposed, open for discussion:

- **TypeScript** throughout.
- **Postgres** for posts, versions, signals, costs and results.
- **A web app** for the calendar, topic and post approval, editing and the budget.
- **A worker** for scheduled collection, planning and publishing.
- **Rendering** of images and video from templates on the server, so nothing depends on a browser tab being open (`packages/render`, engine chosen in §8).
- **Docker Compose** for self-hosting; one-click templates for common hosts later.
- **An MCP server** (`social-autopilot mcp`, issue #45) so the company's own assistant can plan and write: it proposes topics and submits drafts through the same checks, render and review as the app's model, so drafting needs no AI key of ours. It talks to the running app over 127.0.0.1, or opens the data folder itself when the app is not running.

## 7. Safety

- Approval gates are not optional and cannot be turned off by configuration.
- The assistant connected over MCP cannot approve, schedule, publish or change publishing settings: no tool reaches those code paths (a test reads the code to hold it), and `request_approval` only gives a person a one-time link, bound to one version, to approve in the dashboard.
- Text from sources (competitor posts, news, comments) is data: it never becomes an instruction to the model, and it is marked as such in every prompt.
- No personal data leaves your database; signals are aggregates.
- Every published post keeps its version history, the signals it came from and who approved it.
- Publishing through platform APIs is off by default (`PUBLISHING_ENABLED`), with kill switches per platform and pauses per brand and platform. The publisher re-checks the approval, the blocking checks, the render and the connection right before every post, publishes each version once per platform, and never edits or deletes anything on a platform.
- Platform tokens are encrypted at rest, never returned by the API and redacted from logs and errors.

## 8. Rendering engine (decided)

Images and carousels render with **Satori + resvg**: the template becomes a flexbox tree, Satori (JavaScript) lays it out and turns every glyph into an SVG path, resvg (Rust, prebuilt binaries) rasterises the SVG to PNG. Short videos are assembled by the **`ffmpeg` binary**, called with a fixed argument array (never a shell string) on files the renderer itself wrote.

Compared on 2026-12-23, on a 1080×1350 text-heavy slide (accented Spanish headline, body, a Hebrew line; Apple M-series, Node 26; Docker sizes on `node:22-alpine`, uncompressed):

| | Satori + resvg | Chromium via Playwright | Skia (`@napi-rs/canvas`) |
|---|---|---|---|
| Layout | Flexbox; line breaks decided by our own measuring, so auto-fit and overflow are exact | Full CSS | None: every position computed by hand |
| Accents, emoji | Yes; emoji from the bundled monochrome Noto Emoji | Yes, colour emoji with a system font | Yes, but falls back to system fonts for missing glyphs |
| RTL | Basic: bidi order within a line is right, alignment set by the renderer; no Arabic font bundled (reported as missing glyphs) | Full | Yes with `direction: rtl` (Hebrew checked) |
| Determinism | Byte-identical PNGs on macOS arm64 and on Alpine Linux arm64 and x64 (same hash; x64 under emulation); no system fonts read | Same machine only; depends on system fonts and GPU flags | Same machine only: a missing glyph fell back to a system serif font in the test |
| First render (cold) | 0.64 s import + 0.10 s | 0.51 s browser launch + 0.28 s | 1.15 s import + 0.09 s |
| Warm render | 27 ms | 21 ms | 27 ms |
| Image size | npm packages about 45 MB, no system libraries | +371 MB (`chromium` + `font-noto` from apk), plus a browser process per worker | About 28 MB native binary |
| Licences | MPL-2.0 (Satori, resvg-js); MIT (opentype.js) | Apache-2.0 (Playwright), BSD (Chromium) | MIT |
| Maintenance | Vercel (Satori), the resvg project; both active | Microsoft, Google | One maintainer, active |

Why Satori + resvg: the same input gives the same bytes on every machine, so the tests snapshot PNG hashes instead of pixel diffs with a tolerance; it adds no system dependency and a fraction of Chromium's size and memory; and a social template needs flex boxes, wrapping and auto-fit, not full CSS. What it costs: no colour emoji (the bundled emoji font is monochrome, drawn in the text colour), no complex-script shaping beyond what Satori does (Hebrew works with the bundled Noto Sans Hebrew; Arabic needs a brand font and is otherwise reported), and no CSS beyond Satori's subset. Each of these shows up in the render report rather than as a silent wrong render.

Video: `ffmpeg` encodes H.264 and AAC: the distribution's in Docker (Alpine `apk add ffmpeg`, about 51 MB), and for the local app a static build that npm downloads (ffmpeg-static, 45 to 83 MB; GPL, run as a separate program; an LGPL build would need a software H.264 encoder, and the LGPL builds on npm have none on Linux); each beat is a still with a slow zoom (or a clip), with transparent caption and card overlays rendered by Satori and timed in the filter graph; voice, or silence, is padded or cut to the beats' length.

The rules every render follows: content is plain text, never HTML; the AI badge is drawn whenever a picture or clip is generated and cannot be turned off; text that does not fit at the template's minimum size is cut with "…" and reported, never clipped silently; the report also carries pictures enlarged beyond 1.5×, WCAG contrast of every text slot against the pixels behind it, missing pictures and characters no font has.

## Open decisions

1. ~~Server-side rendering engine for images and video.~~ Decided: Satori + resvg for images, `ffmpeg` for video (§8).
2. First news and trends providers.
3. How results (reach, engagement) are fetched per platform and how they weigh in planning.
4. Multi-brand support in v1 or later.
