# How it works

The whole system in one page. The detailed design is in [design.md](design.md); the order of work is in [roadmap.md](roadmap.md).

## The weekly loop
- Once a week (Thursday by default): sources collect signals; the planner proposes 7–9 topics for next week, each citing its signals.
- You approve topics in the web app; only approved topics get drafted.
- Drafts: one text per platform, visuals rendered from your templates, costs shown before image/video generation.
- Checks run on every draft (rules, facts, quality, similarity to competitors); what a redraft can fix is redrafted once, the rest is flagged. Each version gets a quality score from 0 to 100, from its checks only.
- On the calendar (month or week, in the brand's time zone) you approve each post with your name, schedule it or drag it to another day, and edit it by hand or by instruction (the model proposes, you accept or discard the diff).
- You approve each post; the worker publishes at its time, or gives you file + text for manual platforms: a "To post" page (overdue, today, upcoming), a kit per post (files named for the platform, a zip for slides, each text with a copy button, short tips, the platform's own compose page where documented), "Mark as posted" with who and the link (only the approved latest version; undo within 10 minutes), "Not posted" with a reason (back to draft), and an optional signed reminder webhook with no post text in it.
- Results (reach, saves, comments) come back and weigh next week's plan.

## Plugging in LLMs
- One provider interface: text with tool calling, image, video, speech; adapters for Anthropic, Google (Gemini/Imagen/Veo), OpenAI, plus any OpenAI-compatible endpoint (local models via Ollama).
- Each step picks its model in config (plan, draft, check, image, voice); defaults favour cheap models for drafts, stronger for planning.
- Every call goes through the budget: reserve an estimate, record the real cost, refuse past the weekly cap.
- Prompts are versioned files per step; source text always sits in a marked data block, never as instructions.

## Social accounts and tokens
- A Connections page per brand. Each platform starts in manual mode and switches to API mode once its app is approved and connected. Built so far: Meta (Instagram + Facebook Page), by Facebook Login (state bound to the browser, PKCE) or a pasted long-lived Page token checked with Meta first; LinkedIn, YouTube, TikTok and X are manual only for now.
- Tokens encrypted at rest (AES-256-GCM, key from `TOKEN_ENCRYPTION_KEY`, rotatable); never returned by the API, never logged, never in an error message.
- Token health shown (scopes, expiry, last success, last error), checked daily; warnings 14 and 3 days before expiry and on revocation, on the Connections page and above the calendar. Disconnecting deletes the token.
- Publishing through APIs is off until `PUBLISHING_ENABLED=true`; a brand or a platform can be paused, and paused posts stay scheduled. Right before publishing the server checks again that the approved version is the latest, no blocking check stands, the render is done and the connection is healthy; otherwise the post fails with the reason. Each post is published once (ids saved as they are created, so a retry after a crash reuses them); transient errors are retried with backoff, permission and policy errors are not. Meta fetches the media from signed, expiring URLs, so API publishing needs the server reachable from the internet; otherwise use manual mode.

## Feeding competitors
- A list per brand: accounts per platform, tagged local/global and by audience.
- Collectors, in order of preference: official APIs (Meta Ad Library, YouTube Data, TikTok Research where eligible), your own logged-in browser export, opt-in third-party scrapers with your key.
- Store text and numbers only: format, hook, caption length, posting time, engagement vs the account's own average.
- Weekly report: what outperformed and why, turned into patterns (hook types, formats, topics), never copies.
- Similarity check refuses drafts too close to any stored competitor post; competitors never named or linked.

## News and trends
- News: RSS feeds and news APIs filtered by industry keywords and region; each item becomes a signal with its link.
- Trends: Google Trends for your keywords and region, platform trend pages where an API exists, seasonal calendar and local holidays.
- The planner only uses a claim from news if the signal carries its source; otherwise it is flagged.

## Your company's own sources (any company)
- Every company plugs in what it has; none is required. Each connector is a plugin that outputs signals.
- Product and engineering: GitHub or GitLab (releases, merged PRs, changelog), with a secret scan and public paths only by default.
- Content you already publish: your blog or website RSS, newsletter, help centre, press page.
- Sales and operations, as aggregates only: Shopify or WooCommerce (best sellers, new arrivals), Stripe (milestones), HubSpot or another CRM (deals won by segment), Google Business Profile (average rating, review count).
- Anything else: a read-only SQL query, a CSV or Google Sheet, or a webhook your system calls with an event ("we opened in a new city").
- Team notes: a form in the app for things only people know (an event, a hire, a lesson learned).
- Rules for all of them: aggregates and events only; never names, contact details or text written by your customers; each signal keeps its source so every claim in a post can be traced.
- Leads (optional, for marketplaces and service businesses): aggregated demand ("12 new requests in your area this week"), never an individual request.
- Starter packs per business type (SaaS, e-commerce, local services, agency) suggest which connectors and post types to start with.

## Visual style
- Brand kit templates: colours, fonts, logo placement, text slots with max characters, safe areas per platform.
- Rendering on the server (images, carousels, short videos with captions and voice); one consistent photo style prompt per brand.
- Real photos first (your uploads library, tagged, with the consent of the people in them), AI images as fallback, always labelled as AI. Uploads are cleaned of their metadata (GPS position, device) on the way in; a library photo a draft uses is fixed in that version, and swapping it makes a new version.
- Quality check on the rendered image: headline size readable on a phone, contrast, one idea per frame.

## Per platform
- Instagram: carousels, Reels, single images, stories; caption 2,200 chars, hook in the first lines, few hashtags.
- Facebook: same assets resized, plainer and slightly longer text, Reels up to 90 s.
- X: short post or thread from the same topic, 280 weighted chars each, manual posting first (API is paid). The kit copies each part of a thread on its own and opens X's post Web Intent with the first part filled in.
- LinkedIn: company-page voice, text post or PDF carousel, business audience; manual until the app is approved. The kit gives the text and the first comment; slides come as images (save them as a PDF for a document post).
- TikTok: vertical video script with on-screen text and beats; drafts to the inbox until the app is audited; posted by hand until then, from the MP4 and the caption.
- YouTube: Shorts from the same vertical video; long-form outline, title, description, chapters and thumbnail brief. The kit copies title, description, tags and chapters separately and links to YouTube Studio.
- Instagram and Facebook: posted by hand from the same kit while their connection is in manual mode.
- The skill pack's linter enforces each platform's verified limits before a post can be approved.

## Safety that never switches off
- A person approves topics and posts; approval lives in the database and can't be disabled by config.
- Approval is refused while a blocking check stands: platform limits, banned words and claims, forbidden contact data, a missing disclosure, a placeholder, a failed or missing render, people without consent, or a figure or quote nobody checked. A person checks each figure for that version; the check is recorded with their name.
- No invented figures or quotes; AI media labelled; no personal data in prompts or posts; kill switches per step.

## Decisions so far
- First LLM adapters: Anthropic, Google and any OpenAI-compatible endpoint (which covers OpenAI and local models). Default models per step are set in the example config and can be changed per brand.
- Self-hosted only for now; a hosted version is not planned.
