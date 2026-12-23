# social-autopilot

A self-hosted system that plans, drafts and publishes a business's social media every week, from what is actually happening in that business and its market.

> **Status: early development.** The brand-kit format, the data model, the weekly budget, the source plugins, the LLM adapters, the weekly planner with topic approval and drafting (one post per platform, with the deterministic checks) are in place; rendering media, the model-based checks and publishing are not built yet. How the whole system works is in [docs/how-it-works.md](docs/how-it-works.md), the design in [docs/design.md](docs/design.md) and the order of work in [docs/roadmap.md](docs/roadmap.md). Issues and comments on the design are welcome.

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

## Development

### Requirements

- Node.js 22 (see `.nvmrc`) and npm 10 or later
- Docker with Docker Compose, for Postgres 16 and the full stack

### Layout

| Path | What it is |
|---|---|
| `packages/core` | Domain types, zod schemas, the brand-kit format and `checkRules`. No I/O, except the brand-kit loader exported from `@social-autopilot/core/node`. |
| `packages/sources` | Source plugins (repository, RSS/Atom feeds, team notes) and `runSource`, the wrapper that applies the secret scanner, PII guard and length caps to every signal. See its [README](packages/sources/README.md). |
| `packages/llm` | One interface for text (with tool calling), image, video (job-based: submit, poll, cancel) and speech models; `fetch`-only adapters for Anthropic, Google Gemini (text, images, Omni video, speech) and any OpenAI-compatible endpoint, plus OpenAI images, fal.ai, Replicate, Runway, ElevenLabs, a generic HTTP adapter configured in YAML and `none` (fall back to the media library); checked media downloads; the price table, the budget hook every paid call goes through, step routing from `models.example.yaml` and `dataBlock` for untrusted text. |
| `apps/server` | Fastify HTTP API (`src/index.ts`), the pg-boss worker (`src/worker.ts`), the weekly planner (`src/planner`), the drafter and its checks (`src/drafts`), prompts in `prompts/`, source collection (`src/sources`) and the Postgres migrations (`src/db/migrations`). |
| `apps/web` | Vite + React + Tailwind web app: the week's topics to approve, the drafts, and the calendar. |
| `brands/example` | A fictional brand kit (Acme Plumbing) to copy from. |

### Run everything in Docker

```sh
cp .env.example .env   # then change the password and add your model API keys
cp models.example.yaml models.yaml
cp sources.example.yaml sources.yaml
docker compose up --build
```

This starts Postgres, runs the migrations, and starts the API on http://localhost:3000, the worker, and the web app on http://localhost:8080.

### Run locally

```sh
npm install
cp .env.example .env
docker compose up -d postgres
npm run db:migrate
npm run dev        # API on :3000, worker, web on :5173
```

The server and the worker read `.env` from the repository root; the web app proxies `/api` to the API. In development, a missing `models.yaml`, `sources.yaml` or `BRAND_KIT_DIR` falls back to the committed examples (the fictional Acme Plumbing brand) with a warning; with `NODE_ENV=production` they do not.

### Scripts

| Script | What it does |
|---|---|
| `npm run dev` | API and web app in watch mode |
| `npm run build` | Builds every workspace |
| `npm run typecheck` | TypeScript, every workspace |
| `npm run lint` | ESLint and Prettier check |
| `npm run test` | Vitest, every workspace |
| `npm run db:migrate` | Applies pending migrations to `DATABASE_URL` |

The database tests run against a real Postgres named by `TEST_DATABASE_URL`; each test file creates its own schema, applies the migrations and drops it at the end. Without the variable they are skipped with a warning. Use a throwaway database:

```sh
docker run -d --rm --name sa-test-pg -e POSTGRES_PASSWORD=pg -p 5433:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:pg@localhost:5433/postgres npm run test
```

CI runs install, typecheck, lint, test (with a Postgres 16 service, so the database tests run) and build on every push and pull request.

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
5. **Draft.** Within a minute of an approval (`DRAFT_SWEEP_CRON`) the worker drafts one post per platform the topic lists, with the `draft` model and a `write_post` tool: the text, the title (YouTube), the thread (X), the slides (carousels), hashtags, and a media plan: a template from the brand kit and, per media slot, a photo from the brand's library, an AI image to generate, or none, with alt text. Only the plan is stored: nothing is rendered or generated yet. The system prompt is `prompts/draft.v1.md` with the platform's guidance from `prompts/platforms/`, distilled from the skills; the brand kit, the topic and its signals sit in data blocks.
6. **Check.** Each draft is checked at once, without a model: the platform limits from `skills/_lib/platforms.json` (the file the skills' linter reads; a verified limit is an error, an unverified one a warning), the template's slide range, the brand rules (with the AI disclosure when the plan generates media), `{{...}}` placeholders left in, and every number, price, percentage or date not found in the cited signals ("check figure"), and quotes not found in them. A draft that breaks a hard limit goes back to the model once with the problems; a second miss is stored with its flags, never trimmed. The checks are stored with the version.
7. **Redraft.** On the Drafts page a person reads the drafts of each topic side by side and asks for a new version in plain words ("make the hook shorter"). The instruction is stored on the new version, and a new version sends an approved post back to draft.

Every drafting run is recorded in `draft_runs`, with each platform's outcome (drafted, failed, refused or skipped); a budget refusal stops the run and is shown on the Drafts page. The worker drafts a topic once; after a failure or a refusal it waits for a person to press "Draft now" (`POST /topics/:id/draft`), which drafts only the platforms without a post.

Every plan run is recorded in `plan_runs`. A budget refusal is recorded as `refused` with its reason and shown on the Topics page; a model error or unusable output is retried once, then recorded as `failed`. Running the planner again for a week that has proposed topics needs `force`, which replaces only the proposed ones.

### HTTP API

The API has **no authentication yet**: it listens on `127.0.0.1` by default (`HOST`), and the names given in `decidedBy` and `createdBy` are recorded as sent. Do not expose it to a network. Brand-scoped routes default to the loaded brand; `?brandId=` picks another.

| Route | What it does |
|---|---|
| `GET /brand` | The loaded brand and its audiences |
| `GET /budget` | This week's cap, spent, reserved and remaining, and the switches |
| `GET /topics?weekStart=YYYY-MM-DD` | The week's topics (next week by default), the signals they cite and the latest plan run |
| `POST /topics/:id/decision` | `{ decision: approved \| rejected, decidedBy, note? }`; proposed topics only (409 otherwise) |
| `PATCH /topics/:id` | Edit `title`, `angle`, `format`, `audience`, `plannedFor` while proposed; the rules are checked again |
| `GET /posts?weekStart=YYYY-MM-DD` | The week's approved topics, each with its platform drafts (versions, checks, approvals) and its latest draft run. Without `weekStart`: every post, for the calendar |
| `GET /posts/:id` | One post with its versions, their checks and approvals |
| `POST /topics/:id/draft` | Draft the approved topic's platforms that have no post yet, now; returns the run (`succeeded`, `partial`, `refused` or `failed`, with the reason). 409 when the topic is not approved, is being drafted or has every draft |
| `POST /posts/:id/redraft` | `{ instruction, requestedBy }`: a new version from the instruction; returns the run and the post (null when refused or failed) |
| `POST /plan/run` | `{ weekStart?, force? }`: plan now; returns the run (`succeeded`, `refused` or `failed`, with the reason) |
| `GET /plan/runs?weekStart=` | The week's plan runs, newest first |
| `POST /notes` / `GET /notes` | Add a team note `{ text, createdBy, observedAt?, kind?, url?, tags? }` / list the latest |
| `POST /sources/run` | Collect every source now |

### Configuration

| Variable | Default | What it does |
|---|---|---|
| `HOST` | `127.0.0.1` | Address the API listens on |
| `NODE_ENV` | `development` | `production` turns off the fallbacks to the example configs |
| `BRAND_KIT_DIR` | `brands/example` in development; required in production | The brand kit folder; its name is the brand's slug |
| `BRAND_NAME` | the folder name | The brand's display name |
| `MODELS_CONFIG` | `models.yaml` | Which model serves each step; see `models.example.yaml` |
| `SOURCES_CONFIG` | `sources.yaml` | Which sources each brand reads and when; see `sources.example.yaml` |
| `WEEKLY_PLAN_CRON` | `0 9 * * 4` | When the planner runs (it plans next week) |
| `DRAFT_SWEEP_CRON` | `* * * * *` | How often the worker drafts newly approved topics |
| `PLAN_TIMEZONE` | `UTC` | IANA time zone of both schedules; weeks still start Monday 00:00 UTC |

Relative paths are read from the repository root. Model and source keys are named in the config files (`apiKeyEnv`, `secretsEnv`) and read from the environment, never from the files: `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` for the example models, `GITHUB_TOKEN` for the example repository source. A step or source whose key is missing fails on its own with a message that names the variable; the server still starts.

## Licence

[MIT](LICENSE)
