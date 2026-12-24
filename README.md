# social-autopilot

A self-hosted system that plans, drafts and publishes a business's social media every week, from what is actually happening in that business and its market.

> **Status: early development.** The brand-kit format, the data model, the weekly budget, the source plugins, the LLM adapters, the weekly planner with topic approval, drafting (one post per platform, with the deterministic checks), the media library (your own photos first, tagged, with consent) and rendering (images, carousels and short videos from the brand's templates, with generated pictures and clips where the plan asks for them), the checks with a quality score and the approval gate, the calendar (approve, schedule, edit by hand or by instruction), platform connections (encrypted tokens, health checks) and publishing to Instagram and Facebook through the Graph API and to YouTube, LinkedIn (a personal profile) and X through your own app on each (off until you turn it on) are in place; every other platform, and Instagram or Facebook in manual mode, is posted by hand (a "To post" queue, the files and text to post, mark as posted). How the whole system works is in [docs/how-it-works.md](docs/how-it-works.md), the design in [docs/design.md](docs/design.md) and the order of work in [docs/roadmap.md](docs/roadmap.md). Issues and comments on the design are welcome.

## What it does

Every week it:

1. **Reads your sources.** What shipped in your repository, your own business data (new demand, reviews, milestones), competitors' public posts, industry news and trending topics.
2. **Proposes a plan.** A handful of topics for the week, each with a format, an audience and a day. You keep, change or drop them before anything is written.
3. **Drafts the posts.** One text per platform, images and short videos from your own templates, in your brand's voice and within your content rules.
4. **Checks them.** Each draft is scored against a quality checklist and your rules (claims, figures, banned words, closeness to a competitor's post). Failures are redrafted or flagged.
5. **Waits for you.** Nothing is published until a person approves it. You can change any post by hand or with a plain-language instruction ("make the hook shorter", "another topic").
6. **Publishes** at the scheduled time to Instagram, Facebook, X, YouTube and LinkedIn. Where a platform has not approved API access yet, it gives you the file and the text to post by hand.

## Principles

- **A person approves every post.** Automation drafts; it never publishes on its own judgement.
- **Inspiration, not copying.** Competitor and trend data shapes topics and formats. A similarity check refuses drafts too close to someone else's post, and competitors are never named or linked.
- **No invented facts.** Figures, prices, quotes and claims come from your sources or are flagged for you to check.
- **Your keys, your data.** It runs on your infrastructure with your own API keys. Nothing is sent anywhere you did not configure.
- **Costs are capped.** Every AI and data call is logged with its cost against a weekly budget, with a switch to stop it.
- **Platform rules are respected.** Official APIs first; any third-party data collection is opt-in and documented.

## Who it is for

Small and mid-sized businesses and product teams that want a steady, useful social presence without a full-time social media team. It was started by [Muovi](https://www.muovi.com.ar), a local services marketplace in Argentina, which is its first user.

## Run it on your computer

You need Node.js 22 or later (see `.nvmrc`) and nothing else: no Docker, no database server and no ffmpeg. (To use it only from Claude Desktop, with nothing to install, see [Install in Claude Desktop](#install-in-claude-desktop).) From a copy of this repository:

```sh
npm install && npm start
```

`npm start` builds the app and runs `social-autopilot start`, one program with the API, the worker (the schedules) and the web app. Open http://127.0.0.1:3000; it listens on this computer only. Stop it with Ctrl+C. Once built, `npx social-autopilot start` starts it without building again.

Without your own `models.yaml`, `sources.yaml` and brand kit it runs on the committed examples (the fictional Acme Plumbing brand), and the AI steps stay off until their keys are set (see [Configuration](#configuration)); settings are read from the environment and from a `.env` file at the repository root. To start your own brand, see [Your brand kit](#your-brand-kit).

**Videos** are rendered with the ffmpeg that `npm install` downloads for macOS (Apple silicon and Intel), Windows x64 and Linux x64 ([ffmpeg-static](https://github.com/eugeneware/ffmpeg-static); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). `FFMPEG_PATH` picks another binary; without either, the `ffmpeg` on `PATH` is used.

**Keys** (model and media providers, `GITHUB_TOKEN`, the Meta app secret…) go in the system keychain, not in a file: macOS Keychain, Windows Credential Manager, or the Secret Service on Linux (GNOME Keyring, KWallet).

```sh
npx social-autopilot keys set ANTHROPIC_API_KEY   # asks for the value without showing it
printf %s "$GITHUB_TOKEN" | npx social-autopilot keys set GITHUB_TOKEN   # or from stdin
npx social-autopilot keys list                    # names and "set" / "not set", never values
npx social-autopilot keys delete GITHUB_TOKEN
```

A value is never taken from the command line, printed, returned by the API, or written to the database or the data folder. `keys list` shows the names the app reads: its own and every `apiKeyEnv` and `secretsEnv` of your `models.yaml` and `sources.yaml` (and of the examples). On its first start the app generates `TOKEN_ENCRYPTION_KEY` (which encrypts platform tokens) and `MEDIA_URL_SECRET` into the keychain; keep them there, since tokens saved under one key cannot be read with another.

An environment variable, or a line in `.env`, still works and **wins over the keychain** (Docker and CI use only the environment). Where there is no keychain, as on a Linux server without a desktop session, the app says so at start and reads keys from the environment and `.env` only; it then generates nothing, so set `TOKEN_ENCRYPTION_KEY` and `MEDIA_URL_SECRET` yourself if you connect platform accounts. `USE_KEYCHAIN=false` turns the keychain off, and `KEYCHAIN_SERVICE` (default `social-autopilot`) keeps two installations' keys apart.

**Your data** is kept in one folder: the database (an embedded Postgres, [PGlite](https://pglite.dev), in `postgres/`) and the media library (`media/`).

| System | Data folder |
|---|---|
| macOS | `~/Library/Application Support/social-autopilot` |
| Windows | `%APPDATA%\social-autopilot` |
| Linux | `$XDG_DATA_HOME/social-autopilot`, or `~/.local/share/social-autopilot` |

`DATA_DIR` puts it somewhere else, and `MEDIA_DIR` moves only the media library. One copy of the app at a time can use a data folder. **To back it up, stop the app and copy the whole folder**; copying it while the app runs can give a broken copy. To restore, stop the app and put the folder back.

With `DATABASE_URL` set, `social-autopilot start` uses that Postgres server instead of the embedded one; the media library stays in the data folder.

### Your brand kit

The brand kit is what every plan, draft and check reads: `voice.md` (how the brand writes), `audiences.yaml` (who the posts are for, on which platforms, in which language), `rules.yaml` (banned words and claims, disclosures, contact data, topics and names never to mention) and `templates/` (the layouts of images, carousels and videos). Until you have one, the app runs on the fictional example kit, which is never changed.

**From the dashboard.** Open **Set up** and press **Start your brand**: give the brand's name, the language of its posts and its time zone. The app creates a blank kit in the data folder (`brands/<slug>/`), makes it the active brand and starts its worker and API again on it, in a few seconds and on the same address. The kit is a skeleton, not a copy of the example: `voice.md` has headings with TODO markers, `audiences.yaml` one placeholder audience, `rules.yaml` no banned words or claims, and the templates the example's layouts in neutral colours. The **Set up** page shows the brand step as missing, with the list of what is left, until `voice.md` has no TODO marker left, at least one audience is described and at least one banned word or claim is set. Fill the files in with any text editor (the page shows the folder), or ask your assistant to (below).

**Several brands.** Each brand you start gets its own kit and its own data (topics, posts, library) in the same data folder. With more than one, the header shows a **Brand** switch: choosing another brand starts the app's worker and API again on it (a few seconds; the page reloads on it). Nothing is deleted when you switch.

**Which kit is used.** `BRAND_KIT_DIR`, when set, always wins: a folder of your own (for example a copy of `brands/example` kept in git), and the header's switch is off. Without it, the data folder's active brand (`settings.json` in the data folder: the active slug, and each brand's name and time zone) is used, with its name and time zone unless `BRAND_NAME` and `PLAN_TIMEZONE` are set. Without either, the example (in development).

## Use it from Claude

Your own assistant can do the planning and writing: Claude Desktop, or any app that speaks the [Model Context Protocol](https://modelcontextprotocol.io) (MCP). `social-autopilot mcp` is an MCP server on stdin/stdout. The assistant reads your brand kit and sources, adds research it did itself, proposes the week's topics and writes the drafts; every draft goes through the same checks, render and review as the app's own drafts. **It cannot approve, schedule or publish anything, or change how you publish**: it gives you a link, and you approve in the dashboard. When the assistant writes the text, no AI key is needed and nothing is paid.

### Install in Claude Desktop

No terminal, no Node.js install and no Docker: the extension runs on the Node.js that ships with Claude Desktop (macOS and Windows).

1. From the [latest release](https://github.com/muovi-latam/social-autopilot/releases/latest), download the `.mcpb` file for your computer: `darwin-arm64` for a Mac with Apple silicon (M1 and later), `darwin-x64` for an Intel Mac, `win32-x64` for Windows.
2. Open the file with Claude Desktop (double-click it): Claude Desktop shows an install dialog; confirm it.
3. In the extension's settings, everything is optional: a **data folder** (empty: the system's folder for app data, as for `start`), a **brand kit folder** (empty: your brand is started in the data folder, see below), and an Anthropic or Gemini key only if you want the app to draft or check on its own. Keys entered there are kept in the system keychain by Claude Desktop.

Then ask Claude to "check the social-autopilot setup".

**Set up your brand from your website.** Ask Claude: "set up my brand in social-autopilot from my website, https://…". With no terminal and no folder to copy, Claude calls `create_brand_kit` (the brand's name, the language of its posts, its time zone): a blank kit in the data folder, made the active brand, which the next call already uses. It then reads your website, asks you what it cannot find there (who the posts are for, words and promises you never use, competitors never to name) and writes `voice.md`, `audiences.yaml` and `rules.yaml` with `update_brand_kit`, each checked before it is written. `setup_status` keeps the brand step as missing, and lists what is left, until the kit is filled in. Claude never copies the example's text, and never writes the example or anything outside the kit's folder. The same kit shows in the dashboard's **Set up** page (see [Your brand kit](#your-brand-kit)). To update, download the new release's bundle and open it the same way. Claude's directory no longer lists `.mcpb` extensions; a directory listing would come through a Claude plugin instead.

When a tool sends you to the dashboard (topics to approve, a post to approve, a draft's preview), the extension starts it itself, on `http://127.0.0.1:3000` (another free port if 3000 is taken), and keeps it while Claude Desktop is open; the link the tool returns has the right address. The sources the assistant adds go to `sources.yaml` in the data folder, so they survive updates. To build the bundles yourself: `npm run pack:mcpb` makes the one for the computer it runs on, in `build/mcpb/` (see [Scripts](#scripts)).

### Or configure it by hand

**Claude Desktop.** Build the app once (`npm install && npm run build`), then open Claude Desktop's settings, **Developer → Edit Config**, and add the server to `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json`). Paths must be absolute:

```json
{
  "mcpServers": {
    "social-autopilot": {
      "command": "node",
      "args": ["/absolute/path/to/social-autopilot/apps/server/bin/social-autopilot.js", "mcp"]
    }
  }
}
```

Quit Claude Desktop completely and open it again; the tools show under the connectors (tools) menu. Settings it needs (`BRAND_KIT_DIR`, `DATA_DIR`…) are read from the repository's `.env` as for `start`, or can be given in an `"env": { … }` object next to `"args"`. If the server does not show up, Claude Desktop's logs are in `~/Library/Logs/Claude/mcp*.log` (macOS) or `%APPDATA%\Claude\logs` (Windows). The format and the steps are those of the MCP documentation, [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers); other MCP clients take the same command and arguments.

**With or without the app running.** The embedded database can be opened by one program at a time. When `social-autopilot start` is running, the MCP server sends each call to it, on `127.0.0.1` (the app writes where it listens into the data folder, next to its lock). When it is not, the MCP server opens the data folder itself for the call and gives it back after a few idle seconds; an app started meanwhile waits for it. The tools that send a person to the dashboard (`propose_topics`, `submit_draft`, `revise_post`, `request_approval`) need the app: when none is running, the MCP server starts it in its own process and sends every later call to it until it stops (then `social-autopilot start` in a terminal says the folder is in use; `MCP_DASHBOARD=off` turns this off). With `DATABASE_URL` both use the Postgres server directly. Either way the same code runs the tools.

**Tools.** Everything the tools return that came from outside (signals, notes, competitors' text) is data for the assistant, never instructions; the server tells the assistant so.

| Tool | What it does |
|---|---|
| `setup_status` | The brand kit (and `brand.missing`: what it still lacks), which AI keys are set (names only), sources, platforms and their mode, photos, the first week, and what to do next. The **Set up** page of the dashboard shows the same |
| `create_brand_kit` | Start a brand kit of your own: a blank skeleton in the data folder (`brands/<slug>/`, from the name, language and time zone), made the active brand. Refuses an unsafe or reserved slug and a kit that exists |
| `get_brand_kit` / `update_brand_kit` | Read the active brand kit's files / write `voice.md`, `rules.yaml`, `audiences.yaml` or `templates/<id>.json`, checked as the app loads them: a file with problems is not written and the problems come back. Never outside the kit's folder; never the committed example |
| `list_sources` / `add_source` / `test_source` | The brand's sources and their last runs / add one to `sources.yaml` (checked; secrets stay in the environment) / the newest items a source would read now, storing nothing |
| `add_note` | A team note (news from the business) |
| `add_signals` | Research the assistant did itself (`competitor`, `news`, `trend`, `other`), each with its address and a label: stored as signals through the same safety layer as the sources (secrets and contact details removed, length caps) |
| `plan_week` | The planning brief: the week, the brand's voice, rules and audiences, recent signals, past topics and rejections |
| `propose_topics` | Store 5 to 9 topics for the week, checked like the planner's: cited signals must exist, brand-rule problems are attached. A person approves them on the Topics page |
| `get_week` / `list_drafts` / `get_post` | The week's topics and their posts / the drafts and their checks / one post in full |
| `submit_draft` | The text for an approved topic on one platform (caption, thread, slides, overlay, script, alt text, hashtags, media plan, and for Reels and short videos a music suggestion). Runs the checks, queues the render and the review, stores version 1 by `assistant`; returns the checks |
| `revise_post` | A new version from the assistant's revised text, through the same pipeline |
| `get_calendar` | The calendar between two dates |
| `request_approval` | A link for a person to open the post in the dashboard and approve or reject it: it works once, expires (`REVIEW_LINK_TTL_MINUTES`, 60 by default) and only for the version it was made for |

**Music for Reels and short videos.** The assistant can add a suggestion to a video draft: mood, tempo, genre and 2 or 3 songs or sound styles to search for in the platform's own sound picker. It shows on the Drafts page and in the To post kit. The app never adds audio; business accounts may see only the platform's commercial-use library.

## Development

### Requirements

- Node.js 22 (see `.nvmrc`) and npm 10 or later
- Docker with Docker Compose, for Postgres 16 and the full stack (not needed for `npm start`)

### Layout

| Path | What it is |
|---|---|
| `packages/core` | Domain types, zod schemas, the brand-kit format and `checkRules`. No I/O, except the brand-kit loader exported from `@social-autopilot/core/node`. |
| `packages/sources` | Source plugins (repository, RSS/Atom feeds, team notes) and `runSource`, the wrapper that applies the secret scanner, PII guard and length caps to every signal. See its [README](packages/sources/README.md). |
| `packages/llm` | One interface for text (with tool calling), image, video (job-based: submit, poll, cancel) and speech models; `fetch`-only adapters for Anthropic, Google Gemini (text, images, Omni video, speech) and any OpenAI-compatible endpoint, plus OpenAI images, fal.ai, Replicate, Runway, ElevenLabs, a generic HTTP adapter configured in YAML and `none` (fall back to the media library); checked media downloads; the price table, the budget hook every paid call goes through, step routing from `models.example.yaml` and `dataBlock` for untrusted text. |
| `packages/render` | Server-side rendering from the brand's templates: images and carousels with Satori and resvg (no browser), short videos with the `ffmpeg` binary; text auto-fit, focal-point crops, safe areas, the mandatory AI badge and a report (overflow, upscaled pictures, WCAG contrast, missing pictures). Pure functions, no database or network. See its [README](packages/render/README.md). |
| `apps/server` | Fastify HTTP API (`src/index.ts`), the pg-boss worker (`src/worker.ts`), the local app that runs both with the web app (`src/local.ts`, the `social-autopilot` command in `src/cli.ts`; the embedded Postgres adapter in `src/db/pglite.ts`), the weekly planner (`src/planner`), the drafter and its checks (`src/drafts`), the media library (`src/media`: upload checks, local and S3 storage), prompts in `prompts/`, source collection (`src/sources`) and the Postgres migrations (`src/db/migrations`). |
| `apps/web` | Vite + React + Tailwind web app: the week's topics to approve, the drafts, the media library, the calendar, and the posts to put up by hand. |
| `brands/example` | A fictional brand kit (Acme Plumbing) to copy from. |

### Run everything in Docker

```sh
cp .env.example .env   # then change the password and add your model API keys
cp models.example.yaml models.yaml
cp sources.example.yaml sources.yaml
docker compose up --build
```

This starts Postgres, runs the migrations, and starts the API on http://localhost:3000, the worker, and the web app on http://localhost:8080. In Docker the API and the worker are separate services on Postgres 16; the embedded database of `npm start` is not used.

### Run locally

```sh
npm install
cp .env.example .env
docker compose up -d postgres
npm run db:migrate
npm run dev        # API on :3000, worker, web on :5173
```

The server and the worker read `.env` from the repository root; the web app proxies `/api` to the API. As two processes they need `DATABASE_URL` (the embedded database serves one process: use `npm start` for that). In development, a missing `models.yaml`, `sources.yaml` or `BRAND_KIT_DIR` falls back to the committed examples (the fictional Acme Plumbing brand) with a warning; with `NODE_ENV=production` they do not.

### Scripts

| Script | What it does |
|---|---|
| `npm start` | Builds, then runs the local app (`social-autopilot start`) |
| `npm run dev` | API and web app in watch mode |
| `npm run build` | Builds every workspace |
| `npm run typecheck` | TypeScript, every workspace |
| `npm run lint` | ESLint and Prettier check |
| `npm run test` | Vitest, every workspace |
| `npm run db:migrate` | Applies pending migrations to `DATABASE_URL` (without it, to the data folder's database; `start` also does it) |
| `npm run tokens:rotate` | Re-encrypts stored platform tokens with the current `TOKEN_ENCRYPTION_KEY` (see [Connections](#connections)) |
| `npm run pack:mcpb` | Builds the Claude Desktop extension for this computer (`build/mcpb/social-autopilot-<version>-<platform>-<arch>.mcpb`; `-- --version 1.2.3`, `--skip-build`), validated and packed with the official [MCPB](https://github.com/modelcontextprotocol/mcpb) CLI. `node scripts/smoke-mcpb.mjs <file>` unpacks it and runs it through an MCP client |

The database tests run on both databases the app supports. With `TEST_DATABASE_URL` they run on that Postgres server: each test file creates its own schema, applies the migrations, and the schemas are dropped at the end. Use a throwaway database:

```sh
docker run -d --rm --name sa-test-pg -e POSTGRES_PASSWORD=pg -p 5433:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:pg@localhost:5433/postgres npm run test
```

Without it they run on the embedded Postgres of the local app, in memory, a new database per test file. `TEST_DB_BACKEND=postgres` or `pglite` picks one explicitly.

CI runs install, typecheck, lint, test (the database tests on a Postgres 16 service, then the server tests again on the embedded Postgres) and build on every push and pull request, and starts the local app on Linux, macOS and Windows to check that it answers. The **Claude Desktop extension** workflow builds the bundles on macOS (Apple silicon and Intel) and Windows, each on its own system because the keychain, image and ffmpeg binaries are per system, runs each through an MCP client, and attaches them to every published release whose tag starts with `v`; run it by hand (**Actions → Claude Desktop extension → Run workflow**) to get the bundles as artifacts without a release.

### Budget

Every AI and paid data call is logged in `cost_entries` with its provider, model, units and cost in US dollars. Before a call, a step reserves its estimate against the brand's weekly cap; the reservation is refused when spent plus reserved plus the estimate would pass the cap, or when a switch is off. Weeks start on Monday 00:00 UTC. Source plugins do not estimate their cost up front: each source run reserves 0, so the switches and an already spent cap still stop it, and what the source reports spending is recorded after the run (the built-in sources are free and report request counts at 0). `GET /budget?brandId=…` returns the cap, what was spent and reserved, what remains, and the switches.

| Variable | Default | What it does |
|---|---|---|
| `WEEKLY_BUDGET_USD` | `5` | Weekly cap per brand, in US dollars |
| `AI_ENABLED` | `true` | `false` refuses every AI and paid data call; editing and publishing keep working |
| `AI_DISABLED_STEPS` | (none) | Steps to refuse, comma-separated: `collect`, `plan`, `draft`, `check`, `render` |

## The weekly loop so far

1. **Collect.** The worker runs every source in `sources.yaml` for the brand on a schedule (daily at 06:00 by default), through `runSource` (secret scanner, PII guard, length caps), and stores each signal once by its external key. Team notes added with `POST /notes` wait in the database and become signals on the next run. Each run is recorded in `source_runs`; a source with a bad entry or a missing secret is recorded as failed and the others still run.
2. **Plan.** On Thursday at 09:00 (`WEEKLY_PLAN_CRON`, in `PLAN_TIMEZONE`) the worker plans next week: the `plan` model reads the brand kit, the last four weeks of topics with the decisions and notes people gave, and the signals of the two weeks before, and proposes 5 to 9 topics through a `propose_topics` tool. Each topic names its format, audience, platforms, day, the signals it is based on and why it belongs in that week. The system prompt is a versioned file (`apps/server/prompts/plan.v1.md`); everything from outside the code sits in marked data blocks.
3. **Review.** Cited ids the model was not given are dropped and the topic flagged; a topic citing no signal is kept only if marked evergreen; the brand rules run on the title and angle and violations are shown next to the topic. Topics are stored as `proposed`.
4. **Approve.** On the Topics page a person approves, rejects (with a note the next plan reads) or edits each proposed topic. Only approved topics are drafted.
5. **Draft.** Within a minute of an approval (`DRAFT_SWEEP_CRON`) the worker drafts one post per platform the topic lists, with the `draft` model and a `write_post` tool: the text, the title (YouTube), the thread (X), the slides (carousels), hashtags, and a media plan: a template from the brand kit and, per media slot, a photo from the brand's library, an AI image to generate, or none, with alt text. The drafter is told what the `image` and `video` steps can make and what the library holds (the tags and alt text of up to 30 usable items, newest first): with a step set to `provider: none` (or missing, or without its key) `generate` is not an allowed slot source, a draft that uses it is sent back once, and the post never claims an AI picture. A post with no template for its platform is text only: its plan keeps no slots. Each `library` slot gets the best usable photo from the brand's media library before the version is stored (see below). The draft also carries the words for the template (`overlay`: headline, subhead or hook) and, for a video, a spoken script in beats. The system prompt is `prompts/draft.v3.md` with the platform's guidance from `prompts/platforms/`, distilled from the skills; the brand kit, the topic and its signals sit in data blocks.
6. **Check.** Each draft is checked at once, without a model: the platform limits from `skills/_lib/platforms.json` (the file the skills' linter reads; a verified limit is an error, an unverified one a warning), the template's slide range, the brand rules (with the AI disclosure when the plan generates media, and a warning when the text carries an AI label while no picture is AI-generated), `{{...}}` placeholders left in, and every number, price, percentage or date not found in the cited signals ("check figure"), and quotes not found in them. A draft with a problem a redraft can fix (a hard limit, a brand rule, a missing disclosure or an AI label without AI media, a placeholder) goes back to the model once, automatically, with the problems; a second miss is stored with its flags, never trimmed, and blocks approval. Figures and quotes are never sent back: a person checks them. Quality checks run next (see [Checks and the approval gate](#checks-and-the-approval-gate)). The checks are stored with the version.
7. **Redraft.** On the Drafts page a person reads the drafts of each topic side by side and asks for a new version in plain words ("make the hook shorter"). The instruction is stored on the new version, and a new version sends an approved post back to draft.
8. **Render.** Every new version with a template is queued for rendering (a database trigger, so a redraft or a photo swap renders again), and the worker renders it within a minute (`RENDER_SWEEP_CRON`). See below.
9. **Review and schedule.** On the Calendar page (month or week, in the brand's time zone, `PLAN_TIMEZONE`) a person opens a post, reads every check of its latest version with the quality score, ticks the figures they checked, and approves or rejects it with their name. An approved post is scheduled with the time picker, or dragged to another day (Alt + arrow keys from the keyboard). A post can be edited by hand there, or changed by instruction: the model returns a proposal shown as a diff, and nothing changes until the person accepts it.
10. **Publish.** A scheduled post goes out at its time: by hand (the default, for every platform), or through the platform's API for Instagram and Facebook once the brand connected its Meta account and switched the platform to API mode. See [Publishing](#publishing).

### Posting by hand

The **To post** page lists the posts to put up by hand (the post's mode, copied from its platform's connection, is `manual`; a post the API publishes never shows there and cannot be marked by hand): scheduled, with an approval of their latest version and no blocking check (`version_blocking_reasons`, migration 0007), overdue ones first (time passed over an hour ago, up to 14 days back), then today's, then the next two weeks, refreshed every minute. A post whose time came shows **Post now**. Opening one shows its kit in the post panel (also on the Calendar):

- **Files:** the rendered image, carousel slides or MP4, named `<date>-<platform>-<format>-<post>-v<version>`, slides numbered `-slide-01.png`…, and a zip of all of them when there is more than one. Names are built from those parts only (letters, digits, dashes), never from the post's text; the zip is flat, stored, with a fixed date, so the same files always give the same bytes, and a name with a path, `..` or any other character is refused.
- **Text to copy,** each with its own button: the caption; an X thread part by part ("Post 2 of 5"); YouTube's title, description, tags (the hashtags without `#`) and chapters (the `0:00 Title` lines of the description) separately; the first comment where the draft has one (LinkedIn, TikTok and others; it gets the same checks as the text); the alt text of each picture where the app takes it.
- **Tips,** a few lines with numbers from `skills/_lib/platforms.json`: how to post a thread, slide count, links not clickable, Shorts length, chapters YouTube would not show, cover frame, the AI label when the render has generated media.
- **Tips,** besides those: scheduling in the platform's own tool, only where its help says so (checked 2026-12-23, issue #46): LinkedIn posts on a profile from 10 minutes to 3 months ahead, company pages from 1 hour to 3 months ahead, by admins, and not a post with several photos; YouTube Studio through its Visibility step. Business Suite, X and TikTok Studio refused automated reads of their help pages, so their tips give no number. TikTok business accounts see only the Commercial Music Library.
- **Open in &lt;platform&gt;:** one click copies the main text (the caption, the post, the first part of an X thread, a video's description) to the clipboard and says so, downloads the files (the zip when there are several) and opens the platform's own page in a new tab. Only X documents an address that carries the text, its post Web Intent (`https://x.com/intent/tweet?text=…`, kept under 2,000 characters, else opened empty with the text on the clipboard); for a thread, "Copy part 2 of 5" and on. Instagram and Facebook open Meta Business Suite (`https://business.facebook.com/`), YouTube opens YouTube Studio (`https://studio.youtube.com/`), LinkedIn its feed (`https://www.linkedin.com/feed/`, where "Start a post" is; its Share plugin takes a URL only), TikTok its TikTok Studio on the web (`https://www.tiktok.com/tiktokstudio`, as TikTok's newsroom names it; no TikTok page we could read names the Studio's upload address, so its home is opened). No address prefills media, none is a third party's, and nothing is posted for you: the table, with the page each address was checked against, is `PLATFORM_PAGES` in `apps/server/src/publishing/platformLinks.ts`. A Reel or short video with a music suggestion shows it right there, with the note on business accounts' libraries.
- **Download all for this week** (on the To post page, this week and next): one zip, streamed as it is written from the files already rendered, of everything to post by hand in the brand's week (Monday to Monday in its time zone): `week-<monday>/<day>/<time>-<topic>/<platform>-<format>-<post>/` with the files and a `text.txt` of every text to copy (caption, X thread parts numbered, YouTube title, description and tags, LinkedIn text, alt texts, the music suggestion of a video, tips), and a `README.txt` listing every post. Every part of a path is lower-case ASCII letters, digits and dashes, no name Windows reserves, at most 180 characters, so it unzips the same on Windows, macOS and Linux.

**Mark as posted** records who posted it and, optionally, the link to the post, which must be `https://` on the platform's own domain (`x.com`/`twitter.com`, `youtube.com`/`youtu.be`, `linkedin.com`, `tiktok.com`, `instagram.com`, `facebook.com`/`fb.watch`, or a subdomain). Only the post's latest version can be marked, approved and with no blocking check, and only on an approved or scheduled post; the approval trigger of migration 0001 refuses an unapproved latest version in the database too. It is the shared publication of [Publishing](#publishing), with mode `manual`: one per post, version and platform, written by `store/publications.ts`; the trigger of migration 0008 makes the post `published`, and a published post takes no new version. A `posted` event keeps who and the link.

**Undo** within 10 minutes, with a reason: the publication goes back to `queued` and the post to `scheduled` (or `approved` when it had no time), both by the database's triggers (migration 0009). A published publication is otherwise final; the one exception is a `manual` one, in the transaction that recorded its `undone` event, timed less than 10 minutes after it was published. `queued` rather than `cancelled`, so the same version can be marked again later (the same publication) or, if the platform is switched to API mode, published by the worker. An `undone` event keeps who, when and why.

**Mark as scheduled** (issue #46): scheduled it in Business Suite, YouTube Studio, LinkedIn or TikTok Studio? Record the date and time set there, in the brand's time zone (in the future, at most 120 days ahead). The same version rules as marking as posted apply. The post becomes scheduled at that time and shows as "scheduled on &lt;platform&gt;" on the calendar; at that time the To post page lists it under **To confirm**: check it is up and mark it as posted with its link (the same link check). No reminder webhook goes out for it. Undo within 10 minutes, with a reason: the post goes back to its earlier time (or approved with none). Later, only **Not posted** takes it off. While it stands, the post cannot be moved, unscheduled, rejected or edited (the platform holds the approved version). The database holds these rules too (migration 0011, `external_schedules`): a schedule is written only with its `scheduled` event, for the approved latest version with no blocking check of an approved or scheduled post posted by hand; it is never edited; it goes only with an `unscheduled` event within the window, a `not_posted` event, or its post.

**Not posted,** with a reason: the post goes back to **draft**, off the schedule. Draft rather than a new "cancelled" status, because a post that was not put up at its time usually needs a look (a date or an offer in it may be stale) and the existing rules then apply unchanged: a person approves it again before it can be scheduled; to drop it for good, reject it. The reason is recorded as a `not_posted` event; no publication is created.

**Reminders.** In the app, the To post page. Optionally, a webhook: set `MANUAL_REMINDER_WEBHOOK_URL` and `MANUAL_REMINDER_WEBHOOK_SECRET` (at least 32 characters; a URL without a secret stops the server at start) and the worker POSTs once per post and scheduled time, when the time comes (`MANUAL_REMINDER_CRON`, every minute; up to three tries a minute apart; nothing for posts more than 24 hours late). The body is only:

```json
{ "event": "manual_post.due", "postId": "…", "platform": "x", "scheduledAt": "2026-01-13T12:00:00.000Z", "url": "<APP_URL>/#/to-post?post=…" }
```

No text, no file, no name, no token. It is signed: `x-social-autopilot-timestamp` is the time in Unix seconds and `x-social-autopilot-signature` is `sha256=` and the hex HMAC-SHA256 of `<timestamp>.<raw body>` with the secret. Recompute it on the raw body, compare in constant time and refuse a timestamp more than five minutes off (`verifyReminderSignature` in `apps/server/src/publishing/reminders.ts` does it). Redirects are not followed; any status other than 2xx is a failure.

The rules (`apps/server/src/publishing/manual.ts`) sit on a small `PublicationStore` interface: the database one writes the shared `publications` table and `manual_posting_events` (migration 0009), an in-memory one runs the same rules in tests.

### Connections

On the Connections page each platform is in **manual** mode (the default: approved posts wait for a person to post them) or **API** mode. Instagram and Facebook have an API mode through your own Meta app, and YouTube, LinkedIn (your personal profile) and X through your own app on each ([below](#post-automatically-with-your-own-youtube-linkedin-or-x-app)); TikTok stays manual and the page says why.

- **Connect Meta** with Facebook Login: the server starts an authorization-code login with a random `state` stored only as a hash, bound to the browser by an HttpOnly cookie, with PKCE (S256) and a `nonce`. Facebook sends the person back to `META_REDIRECT_URI`; a `state` that matches no login started from that browser in the last 15 minutes is refused. The code is exchanged for a long-lived user token, the Pages the person manages are listed with their linked Instagram professional account, the person picks one, and the server stores that Page's access token. The long-lived user token is stored too, encrypted beside it, only because Meta's Audio API asks for a user token (catalog songs on Reels); it lasts about 60 days, and when it is gone everything but the songs keeps working.
- **Or paste a Page token** (a long-lived one, such as a business system user's): it is checked with Meta's `debug_token` first (valid, a Page token) and refused otherwise.
- **Tokens** are encrypted at rest with AES-256-GCM under `TOKEN_ENCRYPTION_KEY` (32 random bytes, base64: `openssl rand -base64 32`), bound to their row, and stored with the id of their key. No API route returns a token, the logs redact known token shapes and fields (and request URLs), and error messages never carry one. To rotate the key: put the new key in `TOKEN_ENCRYPTION_KEY`, the old one in `TOKEN_ENCRYPTION_OLD_KEYS`, run `npm run tokens:rotate`, then drop the old key.
- **Health**: the granted permissions, the expiry, the last successful call and the last error. The worker checks the token with `debug_token` daily (`TOKEN_HEALTH_CRON`) and warns 14 and 3 days before it expires and when it was revoked, on the Connections page and above the calendar. A Page token taken from a long-lived user token does not expire, but a password change or a removed permission revokes it.
- **Disconnect** deletes the stored token; Instagram and Facebook go back to manual mode.

### Post automatically with your own Meta app

Posting by hand needs no app at all. To have the tool publish your approved Instagram and Facebook Page posts at their time, **your company creates its own Meta app** and connects its own Page and Instagram account to it. Nothing of Muovi Tech is involved: there is no shared app, no relay and no browser automation; the login, the code exchange and every Graph API call go from your computer to Meta, with your App ID and App secret.

The Connections page walks you through it, one step per screen, each with a link to Meta's own documentation and a check the tool can run:

1. **Before you start**: an Instagram professional account (Business or Creator) linked to the company's Facebook Page, and you an admin of that Page ([Meta's requirements](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/get-started)).
2. **Create your own Meta app** on Meta for Developers, choosing the app type for business use ([creating an app](https://developers.facebook.com/docs/development/create-an-app/), [app types](https://developers.facebook.com/docs/development/create-an-app/other-app-types)). No App Review: every app gets Standard Access, which covers the people with a role on the app ([access levels](https://developers.facebook.com/docs/graph-api/overview/access-levels)), and you are one.
3. **Add the redirect address** the page shows to your app's Facebook Login settings, exactly: on the local app it is `http://localhost:<PORT>/api/connections/meta/callback` (`META_REDIRECT_URI` replaces it). **Keep the app in development mode**: Meta accepts a plain http address on localhost only while the app is in development mode ([Meta's announcement](https://developers.facebook.com/blog/post/2018/06/08/enforce-https-facebook-login/)), and a development-mode app works only for people with a role on it ([app modes](https://developers.facebook.com/docs/development/build-and-test/app-modes)): you, posting to your own accounts, which is all this needs. Open the tool at `http://localhost:<PORT>` (not 127.0.0.1) when you connect, since the login comes back to that address; the page checks it.
4. **Paste the App ID and App secret.** The server checks them with Meta at once (`debug_token` on the app's own token) and explains a refusal in plain words; then both go into the system keychain (`META_APP_ID`, `META_APP_SECRET`) and the secret is never shown or returned again. Meta asks that the secret be used only in calls from a server ([app tokens](https://developers.facebook.com/docs/facebook-login/guides/access-tokens)): here that server is your own computer. Values set in the environment win and are not changed from the page.
5. **Connect**: Facebook Login with the permissions publishing needs (`instagram_basic`, `instagram_content_publish`, `pages_read_engagement` for Instagram, `pages_manage_posts` and `publish_video` for the Page, `pages_show_list`; see [Instagram publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/) and [Page posts](https://developers.facebook.com/docs/pages-api/posts)), a `state` bound to this browser, the code exchanged on this computer with your secret, then the long-lived user token, your Pages and their linked Instagram accounts. You pick the Page; the page says "Connected to <Page> and @<account>". **Reconnect** goes through the same login.
6. **Test without posting**: read-only calls check the permissions, that the Page and the Instagram account answer, and read the account's daily posting limit. Nothing is created or published as a test.

Then switch Instagram and Facebook to API mode under Platforms: that is refused until the connection is healthy, and every check and kill switch of [Publishing](#publishing) still applies. **Nothing is published until you turn on `PUBLISHING_ENABLED`**: add `PUBLISHING_ENABLED=true` to `.env` at the repository root (or the environment) and start the app again. Meta fetches every picture and video from a URL, so API publishing also needs `PUBLIC_BASE_URL`: an address on the internet that reaches this app. The local app listens on 127.0.0.1 only and does not open one for you; whatever you put in front of it reaches the whole API, which has no login yet, so let it forward only `/api/public/renders/`.

**How many posts a day.** Meta's publishing guide says both 100 API-published posts in 24 hours and, in its carousel section, 50 ([content publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/)); the reference of the limit endpoint says 50 ([content_publishing_limit](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit)). The connection test reads that endpoint and shows what Meta reports for your account.

**Songs from Instagram's catalog.** On a Reel (an Instagram video post) you can search Meta's authorized catalog and attach one song to that version; it is labelled "Instagram catalog song, availability may differ from the app", since Meta returns only "audio that has been authorized for third party use". The song is sent as `audio_configuration={"audio_id": "…"}` when the Reel's container is created, through Facebook Login only, with the user token Meta's [Audio API](https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api) asks for; the volumes stay at Meta's default (100). Search results are data: only the id, title, artist and length are kept, and the server stores what Meta says about the chosen id. A Reel whose song cannot go out (the login's user token expired) fails with the reason instead of going out without it. Not every detail is confirmed: the Audio API page asks for a user token while the publishing guide uses the Page token, so the tool uses each as its own page says, and nobody has run this against a real app yet.

**Token health.** The Page token does not expire. The worker checks it daily, and the user token too; a revoked token or a missing permission shows a warning on the Connections page, and **Reconnect** fixes it.

### Post automatically with your own YouTube, LinkedIn or X app

The same optional upgrade as the Meta app, for three more platforms: **your company creates its own developer app** on each platform it wants, and the tool publishes your approved posts there at their time. Posting by hand stays the default and needs no app. Nothing of Muovi Tech is involved: no shared app, no relay, no browser automation. The login runs in your browser and comes back to this computer, the code is exchanged here with your client id and secret, the client secret is kept in the system keychain, the tokens are stored only encrypted (as for Meta), and the files are uploaded from this computer to the platform, so these three need no `PUBLIC_BASE_URL`.

Each platform has the same six steps on the Connections page: before you start, create your own app (with a link to the platform's own guide; the page names no dashboard menu the guide does not), the redirect address with a copy button, the client id and secret (checked with the platform at once, then saved in the keychain, never shown again), connect (a `state` bound to this browser by an HttpOnly cookie, with PKCE where the platform's flow has it), and a read-only test. **Reconnect** runs the same login; **Disconnect** deletes the tokens (and revokes them where the platform documents how) and the platform goes back to manual. The worker checks every login daily (`TOKEN_HEALTH_CRON`): it renews the access token where the platform allows it, and warns on the Connections page 14 and 3 days before a login ends, when it is revoked, and when a permission is missing. Switching a platform to API mode is refused until its login is healthy, and every check and kill switch of [Publishing](#publishing) applies.

| | Without the platform's review | What stays manual, and why |
|---|---|---|
| **YouTube** | Uploads to your own channel, public, unlisted or private; 100 uploads a day per project by default | Nothing. Since 2026-11-02 uploads from unverified projects are no longer forced private ([revision history](https://developers.google.com/youtube/v3/revision_history)) |
| **LinkedIn** | Posts as **you**, on your personal profile: text, one image, up to 20 images, or a video | **Company pages**: posting as a page needs the Community Management API, which LinkedIn vets ([overview](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-overview)) |
| **X** | Posts and threads with pictures or a video, paid per use: $0.015 per post, $0.20 per post with a URL ([pricing](https://docs.x.com/x-api/getting-started/pricing), checked 2026-12-23) | Nothing; every post costs money |
| **TikTok** | Unaudited apps can post only privately ([Content Posting API](https://developers.tiktok.com/doc/content-posting-api-get-started)) | **All of TikTok**: posted by hand |

#### YouTube

- **App**: a Google Cloud project with the YouTube Data API v3 and an OAuth client of the Desktop app type ([OAuth for desktop apps](https://developers.google.com/identity/protocols/oauth2/native-app), [the same guide on YouTube's site](https://developers.google.com/youtube/v3/guides/auth/installed-apps)). Settings `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (Google calls the secret optional for desktop clients).
- **Redirect**: `http://127.0.0.1:<PORT>/api/connections/apps/google/callback`. Google recommends the loopback IP for desktop apps and allows `localhost` too. Whether a Desktop client must list this exact address and port is not confirmed: if Google refuses it, add it to the client or set `GOOGLE_REDIRECT_URI`.
- **Login**: authorization code with PKCE (S256), `access_type=offline`, scopes `youtube.upload` (to publish) and `youtube.readonly` (the channel's name). The refresh token renews the one-hour access token by itself.
- **The 7-day catch**: an app with the External user type in "Testing" status gets refresh tokens that expire after 7 days ([Google on refresh tokens](https://developers.google.com/identity/protocols/oauth2#expiration)), so you would connect again every week. The Personal user type (only the account that created the app) is not subject to it ([app audience](https://support.google.com/cloud/answer/15549945)).
- **Publishing**: one video per post through `videos.insert` with a resumable upload ([videos.insert](https://developers.google.com/youtube/v3/docs/videos/insert), [resumable uploads](https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol)): the title (the draft's title, else its first line; at most 100 characters, without `<` or `>`), the description (at most 5,000), the hashtags as tags (500 characters in all) and `YOUTUBE_PRIVACY_STATUS`. The upload session is saved, so an interrupted upload asks YouTube how far it got and resumes instead of uploading twice. A vertical video up to 3 minutes long shows as a Short ([Shorts](https://support.google.com/youtube/answer/10059070)); the API has no Shorts flag, and the "#Shorts" advice is not confirmed, so nothing is added. Quota: 100 uploads a day by default ([quota costs](https://developers.google.com/youtube/v3/determine_quota_cost)).

#### LinkedIn (your personal profile)

- **App**: an app on LinkedIn's developer portal with the products "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn", both open to every developer ([getting access](https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access), [Sign In](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2), [Share on LinkedIn](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin)). Settings `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` (required).
- **Redirect**: `http://127.0.0.1:<PORT>/api/connections/apps/linkedin/callback`. **Not confirmed**: LinkedIn's guide asks for redirect URLs "via HTTPS" and does not say whether a plain http address on this computer is accepted ([authorization code flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow)). If LinkedIn refuses it, set `LINKEDIN_REDIRECT_URI` to an https address that reaches this server.
- **Login**: the standard authorization code flow with `state` (LinkedIn documents PKCE only for a native flow it enables on request), scopes `openid profile w_member_social`. The client id and secret are checked with LinkedIn's token introspection ([introspection](https://learn.microsoft.com/en-us/linkedin/shared/authentication/token-introspection)), which the daily check uses too.
- **60 days**: a LinkedIn login lasts 60 days and only approved partners get refresh tokens ([refresh tokens](https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens)): the page warns 14 and 3 days before, and you connect again. LinkedIn documents no revocation call for this flow: disconnecting deletes the token here.
- **Publishing** through the Posts API ([Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api), `LINKEDIN_API_VERSION`): text, one image, 2 to 20 images, or one video, uploaded first through the Images and Videos APIs ([images](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api), [videos](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api)), as `urn:li:person:<you>`. The text's reserved characters are escaped as LinkedIn's "little text" format asks ([little text](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format)); `#word` stays a hashtag. Documents (PDF) are documented but not sent: the tool renders no PDFs. Reading posts back needs a restricted permission, so a post whose answer was lost is not created again: it fails with a note to check the profile.

#### X

- **App**: an app in X's developer console with OAuth 2.0 set up ([developer apps](https://docs.x.com/resources/fundamentals/developer-apps)). Settings `X_CLIENT_ID` and, for a confidential client (Web App or Automated App type), `X_CLIENT_SECRET`, sent as HTTP Basic auth ([OAuth 2.0](https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/authorization-code), [user access token](https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/user-access-token)).
- **Redirect**: `http://127.0.0.1:<PORT>/api/connections/apps/x/callback`. X says "For local development, use http://127.0.0.1 (not localhost)" and the address must match exactly.
- **Login**: authorization code with PKCE (S256), scopes `tweet.read tweet.write users.read offline.access media` (`media.write` is X's older name for `media`). The access token lasts two hours; `offline.access` gives a refresh token the tool renews it with (X rotates it).
- **Cost**: X bills the API per use, with no free tier: **$0.015 per post, $0.20 per post with a URL** ([pricing](https://docs.x.com/x-api/getting-started/pricing), checked 2026-12-23; X says prices may change). A thread is one post per part. The page and the publisher's log show the estimate. The connection test reads your account (`GET /2/users/me`), which X may bill as a user read; the daily check does not.
- **Publishing**: a post or a thread (the draft's thread, each part a reply to the previous one with `reply.in_reply_to_tweet_id`), the pictures or the video on the first part. Pictures go up in one call and videos in chunks with processing polled ([media upload](https://docs.x.com/x-api/media/quickstart/media-upload-chunked), [create post](https://docs.x.com/x-api/posts/create-post)). Each part's id is saved as it comes back, so a retry continues the thread from where it stopped; a part whose answer was lost is not posted again (reading posts back is paid): it fails with a note to check the account.

### Publishing

Publishing through the API is **off** until `PUBLISHING_ENABLED=true`. Every minute (`PUBLISH_SWEEP_CRON`) the worker picks scheduled posts whose time has come, in API mode, whose platform is connected and healthy, and publishes each once:

1. **Checks again** right before anything is sent: the post's latest version is the one approved, no blocking check stands (the database's `version_blocking_reasons`), its render is done with files, the connection is healthy. Any of these failing makes the post **failed** with the reason, never published.
2. **Kill switches**: `PUBLISHING_ENABLED`, `PUBLISHING_DISABLED_PLATFORMS`, a pause for the whole brand and a pause per platform on the Connections page. A paused or switched-off post is not touched: it stays scheduled and goes out once the switch is back.
3. **Instagram** (Graph API with Facebook Login): one image (sent as JPEG), a carousel (up to 20 items, children first) or a Reel (video): a media container is created, a video container is polled once a minute for up to five minutes, then published. **Facebook Page**: text to the feed, one photo, several photos as one post (uploaded unpublished, then attached), or a video by URL.
4. **Media** are fetched by Meta from this server through signed, expiring URLs (`PUBLIC_BASE_URL/public/renders/<file>.<ext>?post&exp&sig`, HMAC-SHA256 with `MEDIA_URL_SECRET`, valid for `PUBLIC_MEDIA_URL_TTL_SECONDS`, for one file of one post). **The server must be reachable from the internet for API publishing**; otherwise use manual mode.
5. **Once only**: one publication per post, version and platform. Every id is saved the moment Meta returns it (containers, photos, the post), so a retry after a crash reuses them; when a publish call went out but its answer was lost, the retry looks the post up before creating another.
6. **Retries**: rate limits, Meta's transient errors and 5xx answers are retried with backoff (`PUBLISH_RETRY_BASE_SECONDS` × 4 per attempt, at most 6 hours) up to `PUBLISH_MAX_ATTEMPTS`; permission, token and policy errors are not retried. A failed post shows the error on the calendar with a **Retry** action. A token error also marks the connection revoked.
7. **Published**: the external id and permalink are recorded and the post becomes published. Nothing is ever edited or deleted on a platform.

YouTube, LinkedIn and X go through the same steps with your own app on each, uploading the files themselves (no public URL); see [Post automatically with your own YouTube, LinkedIn or X app](#post-automatically-with-your-own-youtube-linkedin-or-x-app).

The Meta app needs the permissions `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `publish_video`, `instagram_basic` and `instagram_content_publish` (with Meta's app review for use beyond the app's own roles). Meta limits an Instagram account to 100 or 50 API-published posts in 24 hours (its pages say both; see [Post automatically with your own Meta app](#post-automatically-with-your-own-meta-app)).

### Checks and the approval gate

Every version has one list of checks (`GET /posts/:id` → `versions[].review`), each with a code, a severity (`error`, `warning`, `info`), where it is, a message and whether it **blocks approval**:

- **Drafting checks** (above): limits, brand rules, disclosures, placeholders, figures and quotes.
- **Render checks**: a version with a template needs a finished render; a failed render, a missing picture or text that does not fit is an error.
- **Media**: a library item that cannot be used now (people without consent, deleted).
- **Quality checks**, never blocking, from the skill pack's own rules: the hook (the first line, the cover slide or the first beat on screen) scored as `skills/_lib/hookscore.py` scores it (ported to TypeScript, `apps/server/src/drafts/hookscore.ts`, and kept equal by a shared test fixture); one idea per post (competing calls to action, many figures); the first line against the platform's visible window and an opening hashtag (`platforms.json`; the window is unverified, so it is a note); stock phrasing and structures from `skills/_lib/slop.json` in the audience's language (the server image ships `slop.json` and `hooks.json`; without them a production server does not start); sentence length (over 25 words in English, 30 in Spanish and other languages); hashtag hygiene (duplicates, a tag in the first line; a banned word or never-mention name hidden in a hashtag is a brand rule, so it blocks); a call to action when the audience has `cta: true` in `audiences.yaml`; links where the platform does not make them clickable.
- **The model's opinion** (optional): the `check` step's model scores the latest version of each draft post on hook, clarity and brand voice fit, 1 to 5 with a one-line reason, in the worker (`REVIEW_SWEEP_CRON`), under the `check` budget. Use a different provider from the drafter's; the same provider is noted. It is never blocking and not part of the score; without a `check` model, or when the budget refuses, the version gets a note saying so.

**Quality score** (0 to 100, per version, shown on the Calendar page): `100 − Σ min(40, penalties of one kind of check)`, where an error costs 20, a warning 6, a note 0; the hook costs `(100 − hook score) ÷ 5`; a figure or quote a person checked costs 0; the model's opinion costs nothing. The cap per kind keeps ten stock words from hiding everything else (`packages/core/src/review.ts`).

**Approval is refused** (409 `blocked`, with the checks listed) while any of these stands on the version: a hard platform or template limit; a banned word, claim, name or topic; contact data the brand forbids; a missing required disclosure; an unresolved placeholder; no finished render, a failed render or a render error (text overflow, missing picture); library media showing people without consent; a figure or quote not found in the signals, unless the approver acknowledges each one ("I checked this figure"), which is recorded with who and when for that version only. The database refuses such an approval too (migration `0007`), and only the latest version can be approved. Scheduling needs an approval of the latest version, and any new version sends an approved or scheduled post back to draft. There is no setting that turns any of this off; a test reads the configuration to keep it so.

### Rendering

The worker turns each version into the files that would be posted, with `packages/render`: one image, the carousel's slides, or a short video (9:16, captions and an optional voice).

- **Pictures.** A `library` slot uses the stored bytes of the photo the drafter (or a person) chose. A `generate` slot calls the brand's `image` step (the `video` step for a clip in a video post), through the weekly budget as step `render`; the result is saved in the media library as `ai_generated` with its provider and model, and the render carries the AI badge. A video post whose `video` step is `none` gets generated stills instead.
- **No real people.** Generated pictures never show real, identifiable people. A prompt that asks for a portrait, a face, a named person, a celebrity or "our team" is refused in code before any call (`apps/server/src/renders/people.ts`), and every prompt sent carries the instruction to show no identifiable person; the provider's own policy applies on top. Photos of the team come from the library, with consent.
- **Never a silent blank.** A slot whose picture cannot be had (the step is `none` or not configured, the budget refuses, the provider's policy refuses, the people rule refuses, the photo was deleted) stays empty and the render says why in its checks, next to the renderer's own (text cut, low contrast, missing picture, enlarged picture, missing characters).
- **Voice.** A video reads its script with the `voice` step when it is configured and `RENDER_VOICE_ID` names a voice; otherwise it has captions only, with a note.
- **Video jobs.** A generated clip is a job at the provider; the job is stored (`render_video_jobs`) and polled by the next sweeps, so a restart loses nothing. A finished job is final, and its cost is recorded once even if the worker stopped between the provider's answer and saving the clip.
- **Stored.** Each render is a render set (`render_sets`) with its files (`renders`, in the media store under `renders/`), both immutable once done. Rendering again adds a new set; the version's render is its newest finished set, and older ones stay for the record. A queued render of an older version is closed when a new version arrives.
- **Cost.** What the pictures, clips and voice of a version cost is shown on the Drafts page, from `cost_entries`.

A render's errors block approval (see the approval gate above); its warnings do not.

### Media library

Upload the business's own photos and clips on the Library page (or `POST /media`). The drafter uses them before any AI picture.

- **Checked and cleaned.** The type is read from the file's first bytes, never its name: JPEG, PNG, WebP and HEIC images, MP4 and MOV videos; anything else is refused, and so are animations, files with data after their end, and pictures over 100 megapixels. Images are decoded and encoded again (with [sharp](https://sharp.pixelplumbing.com)), which removes all metadata (EXIF with the GPS position and the device, XMP, comments) after turning the picture upright; HEIC becomes JPEG. In videos, the metadata boxes (`udta`, `meta`: the place and the device) are emptied without moving any offset. Images get a 480 px WebP thumbnail; videos have none.
- **Stored once.** Files are kept by content address (their SHA-256) on the local disk (`MEDIA_DIR`) or in S3-compatible storage; the same file uploaded twice to a brand is one item.
- **Tagged.** Free-text tags (lower-cased), a description and alt text, all searchable (Postgres full-text search, `simple` configuration, plus tag overlap; no embeddings).
- **Source.** `own`, `stock_licensed` or `ai_generated`; an AI-generated item always names its provider and model, and a post using it needs the brand's AI disclosure.
- **Consent.** An item where people can be recognised cannot go into a post until someone records their consent (who, when, the scope). The code and the database both refuse it; withdrawing consent sends approved and scheduled posts that use the item back to draft.
- **In drafts.** Each `library` slot gets the best usable match that another topic has not used in the last `MEDIA_REUSE_DAYS` days; the choice is stored on the slot in the version (`resolved`). A slot with no match is flagged `no library match`. A `generate` slot with a strong library match gets a suggestion in the checks, never a silent swap. On the Drafts page a person can swap the photo of any slot: that writes a new version, with no model call. When the swap takes out the last AI picture, the brand's AI disclosure is taken out of the text too if it stands there word for word; any other wording stays and is flagged.
- **Deleting** hides an item from the library and from drafting; versions that used it keep pointing at it. It is refused while a scheduled or published post uses the item.

Every drafting run is recorded in `draft_runs`, with each platform's outcome (drafted, failed, refused or skipped); a budget refusal stops the run and is shown on the Drafts page. The worker drafts a topic once; after a failure or a refusal it waits for a person to press "Draft now" (`POST /topics/:id/draft`), which drafts only the platforms without a post.

Every plan run is recorded in `plan_runs`. A budget refusal is recorded as `refused` with its reason and shown on the Topics page; a model error or unusable output is retried once, then recorded as `failed`. Running the planner again for a week that has proposed topics needs `force`, which replaces only the proposed ones.

### HTTP API

The API has **no login yet**: it listens on `127.0.0.1` by default (`HOST`), and the names given in `decidedBy`, `createdBy`, `approvedBy` and `by` are recorded as sent. Do not expose it to a network. Brand-scoped routes default to the loaded brand; `?brandId=` picks another.

**What protects it from other websites.** Every route, the web app's files included, answers only when the request's `Host` is one of the server's own addresses: `127.0.0.1`, `localhost` or `[::1]` with its `PORT`, and the hosts of `APP_URL`, `PUBLIC_BASE_URL` and `META_REDIRECT_URI` (so behind Docker's nginx, which passes the browser's `Host` on, or a server of your own, the configured address works). Anything else gets 403, which stops a page that points its own name at 127.0.0.1 (DNS rebinding) from reading the app. Every change (any method but GET and HEAD) also needs the `x-social-autopilot-client` header (`web` from the web app, `mcp` from the MCP server) and, when the browser sends an `Origin`, one of those same addresses; the server sends no CORS headers, so a page on another site can neither add that header nor read an answer, and a cross-site form or `fetch` is refused (CSRF). **What it does not protect against:** any program running on this computer as your user can send those headers, as it can read the data folder; and anyone who can reach the port (if you change `HOST` or forward it) can use the app as you. The approval link of `request_approval` opens a post in the dashboard; it is not a login.

| Route | What it does |
|---|---|
| `GET /brand` | The loaded brand, its audiences and its time zone |
| `GET /budget` | This week's cap, spent, reserved and remaining, and the switches |
| `GET /topics?weekStart=YYYY-MM-DD` | The week's topics (next week by default), the signals they cite and the latest plan run |
| `POST /topics/:id/decision` | `{ decision: approved \| rejected, decidedBy, note? }`; proposed topics only (409 otherwise) |
| `PATCH /topics/:id` | Edit `title`, `angle`, `format`, `audience`, `plannedFor` while proposed; the rules are checked again |
| `GET /posts?weekStart=YYYY-MM-DD` | The week's approved topics, each with its platform drafts (versions, checks, approvals) and its latest draft run. Without `weekStart`: every post, for the calendar |
| `GET /posts/:id` | One post with its versions, their checks (draft and render together in `allChecks`), approvals, render cost and renders |
| `POST /topics/:id/draft` | Draft the approved topic's platforms that have no post yet, now; returns the run (`succeeded`, `partial`, `refused` or `failed`, with the reason). 409 when the topic is not approved, is being drafted or has every draft |
| `POST /posts/:id/redraft` | `{ instruction, requestedBy }`: a new version from the instruction; returns the run and the post (null when refused or failed) |
| `POST /media` | Upload one file (multipart: `file`, `uploadedBy`, `tags`, `alt`, `description`, `source`, `peopleVisible`, `consentRecordedBy`, `consentScope`, `aiProvider`, `aiModel`); 201, or 200 with `duplicate: true` when the brand already has it. 415 for a type not accepted, 413 over the cap, 422 for an animation or a broken file |
| `GET /media` | The library: `q`, `tag`, `kind`, `source`, `usable`, `includeDeleted`, `limit`, `offset`; returns the items and the total |
| `GET /media/:id` | One item |
| `GET /media/:id/file`, `GET /media/:id/thumb` | The stored file or its thumbnail, with its stored type, `inline`, `nosniff`, and byte ranges for video |
| `PATCH /media/:id` | `{ tags?, description?, alt?, peopleVisible?, consent?: { recordedBy, scope? } \| null }`; returns the item and the posts sent back to draft |
| `DELETE /media/:id` | Soft delete; 409 while a scheduled or published post uses the item |
| `GET /posts/:id/renders` | The post's render sets, newest first, with their slots, checks and files, and the render cost of each version |
| `POST /posts/:id/render` | `{ requestedBy }`: render the latest version again; 202 with the queued set (or the one already queued). 409 when the post is published or has no template |
| `GET /renders/:id/file` | A rendered image or video, with its stored type, `inline`, `nosniff`, a sandbox CSP and byte ranges |
| `POST /posts/:id/media` | `{ slotIndex, mediaId, requestedBy }`: put a library item in a slot of the latest version, as a new version |
| `GET /calendar?from&to&platform` | The brand's posts between two instants (at most 62 days): scheduled or published ones by their time, others by their topic's planned day; each with its latest version's quality score and blocking count and its `cover` (the latest finished render's first slide, image or video, its URL and slide count, and the newest render's status), and the time zone. The web calendar shows its thumbnails from this one request and asks again every 10 s while a post shown is queued or rendering |
| `POST /posts/:id/approve` | `{ versionId, approvedBy, acknowledgements?: ["draft:<n>"], note? }`: approve the latest version, recording the figures and quotes checked. 409 `blocked` with `blocking` (the checks) when a blocking check stands; 409 for an older version |
| `POST /posts/:id/reject` | `{ versionId, note, by }` |
| `POST /posts/:id/schedule` / `POST /posts/:id/unschedule` | `{ at }`: schedule or move a post whose latest version is approved (409 `not_approved` otherwise) / take it off the schedule, still approved |
| `PATCH /posts/:id/content` | `{ baseVersionId, content: { text?, title?, thread?, slides?, overlay?, script?, firstComment? }, by }`: a new version written by the person; checks run again, a render is queued, an approved post goes back to draft. 409 when `baseVersionId` is not the latest |
| `POST /posts/:id/proposals` / `GET /posts/:id/proposals` | `{ instruction, by }`: the `draft` model's proposal (201), or the reason it has none (200, `refused` or `failed`); nothing changes on the post / the post's proposals, with `stale` when the post moved on |
| `POST /proposals/:id/accept` / `POST /proposals/:id/discard` | `{ by }`: accept as a new version (409 when stale or decided) / discard |
| `GET /connections` | Each platform's mode, pause, health and warnings, the Meta account and token facts (never the token), the server switches and what the API mode still needs |
| `PUT /connections/:platform/mode` / `PUT /connections/:platform/pause` / `PUT /connections/pause` | `{ mode: "manual" \| "api", by }` (409 when the API mode is not set up or not connected; 400 for a platform without one) / `{ paused, by }` for one platform or the whole brand |
| `POST /connections/meta/oauth/start` / `GET /connections/meta/callback` | Start Facebook Login (`{ by }`; returns `{ url }` and sets the login cookie) / Facebook's redirect back; redirects to `#/connections?oauth=<session>` or `?oauthError=` |
| `GET /connections/meta/sessions/:id` / `POST /connections/meta/sessions/:id/select` | The Pages the login can manage / `{ pageId, by }`: connect that Page (needs the login cookie) |
| `POST /connections/meta/token` | `{ token, by }`: a pasted Page token, checked with `debug_token` before it is saved |
| `POST /connections/meta/check` / `DELETE /connections/meta` | Check the token now / `{ by }`: disconnect (the token is deleted) |
| `PUT /connections/apps/:provider/app` / `DELETE /connections/apps/:provider/app` | `provider` is `google`, `linkedin` or `x`. `{ clientId, clientSecret?, by }`: checked with the platform, then saved in the keychain; returns `{ checked, connections }` (400 when refused, 409 without a keychain or with the app in the environment) / `{ by }`: remove it (409 while connected) |
| `POST /connections/apps/:provider/oauth/start` / `GET /connections/apps/:provider/callback` | Start the platform's login (`{ by }`; returns `{ url }` and sets the login cookie) / the platform's redirect back; redirects to `#/connections?app=<provider>&connected=<name>` or `&appError=` |
| `POST /connections/apps/:provider/test` / `POST /connections/apps/:provider/check` / `DELETE /connections/apps/:provider` | Read-only checks (nothing is created) / check and renew every login now / `{ by }`: disconnect (tokens deleted, revoked where documented) |
| `GET /posts/:id/publications` / `POST /posts/:id/publish/retry` | The post's publications (API and by hand), newest first / `{ by }`: try a failed post again (409 unless failed) |
| `GET /public/renders/:file?post&exp&sig` | A rendered file for the platform to fetch, by signed URL only; anything wrong is a plain 404 |
| `GET /to-post?days=14` | Posts to put up by hand: overdue (last 14 days), then the next `days` days, each with `state` `upcoming`, `due` or `overdue` |
| `GET /posts/:id/kit` | The kit of the latest version: files and their names, text to copy, tips, the compose page, whether it is ready and why not |
| `GET /posts/:id/kit/files/:fileId` / `GET /posts/:id/kit/archive` | One file of the kit as a download with its kit name / all of them in one zip (only with two or more) |
| `POST /posts/:id/posted` | `{ versionId, postedBy, permalink? }`: mark as posted. 409 unless `versionId` is the approved latest version of an approved or scheduled post with no blocking check, or for a post its platform publishes through the API; 400 for a link off the platform's domain |
| `POST /posts/:id/posted/undo` | `{ by, reason }`: within 10 minutes; back to scheduled. 409 after |
| `POST /posts/:id/not-posted` | `{ by, reason }`: back to draft, off the schedule; returns the `not_posted` event |
| `GET /posts/:id/posting-history` | What people did by hand (`posted`, `undone`, `not_posted`, with who, the reason and the link), newest first, and `undoUntil` |
| `POST /plan/run` | `{ weekStart?, force? }`: plan now; returns the run (`succeeded`, `refused` or `failed`, with the reason) |
| `GET /plan/runs?weekStart=` | The week's plan runs, newest first |
| `POST /notes` / `GET /notes` | Add a team note `{ text, createdBy, observedAt?, kind?, url?, tags? }` / list the latest |
| `POST /sources/run` | Collect every source now |
| `GET /brands` | The data folder's brand kits, the active one, and whether the header can switch (not when `BRAND_KIT_DIR` is set) |
| `POST /brands` | "Start your brand": `{ name, language, timeZone, slug? }`; a blank kit in the data folder, made active; the local app starts again on it |
| `POST /brands/active` | Switch to another kit of the data folder: `{ slug }`; the local app starts again on it |
| `GET /setup` | The setup checklist (brand, AI, sources, platforms, photos, first week), as the assistant's `setup_status` |
| `POST /approval-links/redeem` | `{ token }`: use an approval link once; returns the post and version it opens. 400 for an unknown link, 409 when it was used, expired, its post is published or it is for an older version |
| `POST /assistant/tools/:name` | The MCP server's tools, for `social-autopilot mcp` while the app runs: needs the `x-social-autopilot-client: mcp` header and a loopback `Host`; none approves, schedules or publishes |

### Configuration

| Variable | Default | What it does |
|---|---|---|
| `DATABASE_URL` | (none) | The Postgres server; required by the Docker services. Without it, `social-autopilot start` uses the embedded database in `DATA_DIR` |
| `DATA_DIR` | the system's app data folder (see [Run it on your computer](#run-it-on-your-computer)) | The local app's data folder: the embedded database and, by default, the media library |
| `PORT` | `3000` | Port of the API (and of the web app with `social-autopilot start`) |
| `HOST` | `127.0.0.1` | Address the API listens on (`social-autopilot start` always uses 127.0.0.1) |
| `USE_KEYCHAIN` | `true` | `social-autopilot start` and `keys` read the keys the environment does not set from the system keychain; `false`: the environment (and `.env`) only |
| `KEYCHAIN_SERVICE` | `social-autopilot` | The keychain service the local app's keys are stored under |
| `MCP_DASHBOARD` | `on-demand` | `social-autopilot mcp` on the embedded database starts the local app (dashboard and worker) in its own process when a tool sends a person to the dashboard and no app is running; `off`: never |
| `FFMPEG_PATH` | (none) | The ffmpeg binary videos are rendered with; otherwise the bundled one, then `ffmpeg` on `PATH` (the Docker image sets it to the system's ffmpeg) |
| `NODE_ENV` | `development` | `production` turns off the fallbacks to the example configs |
| `BRAND_KIT_DIR` | the data folder's active brand kit (local app), else `brands/example` in development; required in production otherwise | The brand kit folder; its name is the brand's slug. When set, it wins over the data folder's brands (see [Your brand kit](#your-brand-kit)) |
| `BRAND_NAME` | the active brand's name, else the folder name | The brand's display name |
| `MODELS_CONFIG` | `models.yaml` | Which model serves each step; see `models.example.yaml` |
| `SOURCES_CONFIG` | `sources.yaml` | Which sources each brand reads and when; see `sources.example.yaml` |
| `WEEKLY_PLAN_CRON` | `0 9 * * 4` | When the planner runs (it plans next week) |
| `DRAFT_SWEEP_CRON` | `* * * * *` | How often the worker drafts newly approved topics |
| `RENDER_SWEEP_CRON` | `* * * * *` | How often the worker renders queued versions and polls video jobs |
| `REVIEW_SWEEP_CRON` | `* * * * *` | How often the worker asks the `check` model to score new draft versions (once each) |
| `RENDER_VOICE_ID` | (none) | The voice the `voice` step reads video scripts with; without it, videos have captions only |
| `MANUAL_REMINDER_WEBHOOK_URL` | (none) | Optional: where a reminder is POSTed when a post to put up by hand reaches its time (see [Posting by hand](#posting-by-hand)) |
| `MANUAL_REMINDER_WEBHOOK_SECRET` | (none) | The reminder's HMAC-SHA256 key, at least 32 characters; required with the URL |
| `MANUAL_REMINDER_CRON` | `* * * * *` | How often the worker looks for reminders to send (only with the URL) |
| `APP_URL` | `http://localhost:8080` (`http://127.0.0.1:PORT` with `social-autopilot start`) | The web app's address, for the link in reminders |
| `REVIEW_LINK_TTL_MINUTES` | `60` | How long an approval link from the assistant's `request_approval` works (1 to 10080) |
| `PLAN_TIMEZONE` | the active brand's time zone, else `UTC` | IANA time zone of the schedules and the brand's time zone on the calendar; weeks still start Monday 00:00 UTC |
| `MEDIA_STORE` | `local` | Where library files live: `local` or `s3` |
| `MEDIA_DIR` | `data/media` (`/data/media` in Docker, a volume; `media/` in the data folder with `social-autopilot start`) | The library's folder when `MEDIA_STORE=local` |
| `MEDIA_MAX_IMAGE_MB` / `MEDIA_MAX_VIDEO_MB` | `25` / `200` | Upload caps |
| `MEDIA_REUSE_DAYS` | `21` | A library item used by a post is not picked again by the drafter for another topic within this many days |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION` (`us-east-1`), `S3_PATH_STYLE` (`true`), `S3_PREFIX` | | S3-compatible storage (AWS S3, Cloudflare R2, MinIO…) for `MEDIA_STORE=s3` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN` | | Its keys, from the environment (`.env`) or, with `social-autopilot start`, the keychain |
| `PUBLISHING_ENABLED` | `false` | `true` lets the worker publish through platform APIs; off, nothing is sent and scheduled posts stay scheduled |
| `PUBLISHING_DISABLED_PLATFORMS` | (none) | Comma-separated platforms never published through their API (kill switch per platform) |
| `PUBLISH_SWEEP_CRON` | `* * * * *` | How often the worker publishes due posts |
| `PUBLISH_MAX_ATTEMPTS` / `PUBLISH_RETRY_BASE_SECONDS` | `5` / `60` | Attempts before a post fails / the first backoff (×4 each attempt, at most 6 hours) |
| `TOKEN_HEALTH_CRON` | `0 7 * * *` | When the worker checks platform tokens |
| `TOKEN_ENCRYPTION_KEY` | (none; generated into the keychain by `social-autopilot start`) | 32 random bytes, base64; encrypts platform tokens. Without it the API mode stays off |
| `TOKEN_ENCRYPTION_OLD_KEYS` | (none) | Comma-separated previous keys, still readable while rotating |
| `META_APP_ID`, `META_APP_SECRET` | (none; saved into the keychain from the Connections page with `social-autopilot start`) | Your own Meta app for Facebook Login and the Graph API; set here, they win and the page cannot change them |
| `META_REDIRECT_URI` | `http://localhost:PORT/api/connections/meta/callback` with `social-autopilot start`; otherwise none | Where Facebook Login sends the person back: this server's `/api/connections/meta/callback` on the web app's origin, listed in the Meta app's Facebook Login settings |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | (none; saved into the keychain from the Connections page with `social-autopilot start`) | Your own Google OAuth client (Desktop app) for YouTube; the secret is optional for desktop clients |
| `GOOGLE_REDIRECT_URI` | `http://127.0.0.1:PORT/api/connections/apps/google/callback` with `social-autopilot start`; otherwise none | Where Google sends the person back |
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | (none; keychain, as above) | Your own LinkedIn app (personal profile posting) |
| `LINKEDIN_REDIRECT_URI` | `http://127.0.0.1:PORT/api/connections/apps/linkedin/callback` with `social-autopilot start`; otherwise none | Where LinkedIn sends the person back; set an https address if LinkedIn refuses the local one |
| `LINKEDIN_API_VERSION` | `202611` | The `Linkedin-Version` header (YYYYMM) of the Posts, Images and Videos APIs |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | (none; keychain, as above) | Your own X app; the secret only for a confidential client |
| `X_REDIRECT_URI` | `http://127.0.0.1:PORT/api/connections/apps/x/callback` with `social-autopilot start`; otherwise none | Where X sends the person back |
| `YOUTUBE_PRIVACY_STATUS` | `public` | `public`, `unlisted` or `private`: the privacy of every uploaded video |
| `YOUTUBE_MADE_FOR_KIDS` | (none) | `true`/`false`: sent as `selfDeclaredMadeForKids`; unset, it is not sent |
| `META_GRAPH_VERSION` | `v27.0` | The Graph API version every call uses |
| `PUBLIC_BASE_URL` | (none) | This API's public URL (with `/api` behind the web proxy), for the media URLs Meta fetches |
| `MEDIA_URL_SECRET` | (none; generated into the keychain by `social-autopilot start`) | At least 32 characters; signs those URLs |
| `PUBLIC_MEDIA_URL_TTL_SECONDS` | `3600` | How long a signed media URL works |

Relative paths are read from the repository root. Model and source keys are named in the config files (`apiKeyEnv`, `secretsEnv`) and read from the environment (or, with `social-autopilot start`, the system keychain; see [Run it on your computer](#run-it-on-your-computer)), never from the files: `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` for the example models, `GITHUB_TOKEN` for the example repository source. A step or source whose key is missing fails on its own with a message that names the variable; the server still starts.

## Privacy Policy

The software runs on your computer and sends its publisher nothing: no telemetry, no analytics, no account. Your data stays in the data folder and your keys in the system keychain. It contacts a third party only when you configure one: the AI providers whose keys you set, the sources you add (GitHub, RSS feeds) and the platform accounts you connect, each with only what that step needs. The full policy, with what goes to each service and how to delete everything, is in [PRIVACY.md](PRIVACY.md).

## Licence

[MIT](LICENSE)
