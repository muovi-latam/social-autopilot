# social-autopilot

A self-hosted system that plans, drafts and publishes a business's social media every week, from what is actually happening in that business and its market.

> **Status: early development.** The project skeleton, the brand-kit format, the data model and the weekly budget are in place; the weekly loop is not built yet. How the whole system works is in [docs/how-it-works.md](docs/how-it-works.md), the design in [docs/design.md](docs/design.md) and the order of work in [docs/roadmap.md](docs/roadmap.md). Issues and comments on the design are welcome.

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
| `packages/llm` | One interface for text (with tool calling), image, video and speech models; `fetch`-only adapters for Anthropic, Google Gemini and any OpenAI-compatible endpoint; the price table, the budget hook every paid call goes through, step routing from `models.example.yaml` and `dataBlock` for untrusted text. |
| `apps/server` | Fastify HTTP API (`src/index.ts`), the pg-boss worker (`src/worker.ts`) and the Postgres migrations (`src/db/migrations`). |
| `apps/web` | Vite + React + Tailwind web app (the calendar). |
| `brands/example` | A fictional brand kit (Acme Plumbing) to copy from. |

### Run everything in Docker

```sh
cp .env.example .env   # then change the password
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

The server and the worker read `.env` from the repository root; the web app proxies `/api` to the API.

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

Every AI and paid data call is logged in `cost_entries` with its provider, model, units and cost in US dollars. Before a call, a step reserves its estimate against the brand's weekly cap; the reservation is refused when spent plus reserved plus the estimate would pass the cap, or when a switch is off. Weeks start on Monday 00:00 UTC. `GET /budget?brandId=…` returns the cap, what was spent and reserved, what remains, and the switches.

| Variable | Default | What it does |
|---|---|---|
| `WEEKLY_BUDGET_USD` | `5` | Weekly cap per brand, in US dollars |
| `AI_ENABLED` | `true` | `false` refuses every AI and paid data call; editing and publishing keep working |
| `AI_DISABLED_STEPS` | (none) | Steps to refuse, comma-separated: `collect`, `plan`, `draft`, `check`, `render` |

## Licence

[MIT](LICENSE)
