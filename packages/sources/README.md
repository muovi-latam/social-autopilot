# @social-autopilot/sources

Source plugins turn what happened at a company into **signals**: short, factual,
traceable facts the weekly planner can build topics from (docs/design.md §2). Every
company plugs in what it has; none is required.

Built in:

| Plugin | Reads | Kind |
|---|---|---|
| `github` | Releases, merged pull requests, changelog sections of one repository | `event` |
| `rss` | RSS 2.0, RSS 1.0 and Atom feeds: your blog, newsletter, press page, industry news | `content` |
| `manual` | Team notes typed into the app (an event, a hire, a lesson learned) | `event` / `aggregate` |

## The contract

```ts
interface SourcePlugin<Config> {
  id: string;                      // 'github'
  description: string;
  configSchema: z.ZodType<Config>; // validated before collect() runs
  secrets: SecretSpec[];           // the credentials it may receive, by name
  collect(ctx: {
    config: Config;
    since: Date;                   // inclusive
    until: Date;                   // exclusive
    secrets: Record<string, string | undefined>; // only the declared ones
    signal: AbortSignal;
    fetch: typeof fetch;           // injected: tests never touch the network
    sleep: (ms: number) => Promise<void>;
  }): Promise<{ signals: SignalInput[]; costs: CostInput[]; warnings?: SourceWarning[] }>;
}
```

A `SignalInput` is core's `newSignalSchema` without the brand (the server adds it):

| Field | Rule |
|---|---|
| `source` | The plugin id, at most 64 characters. |
| `externalKey` | Required and **stable for the same fact across runs** (`github:acme/shop:pr:58`). The server upserts on brand + source + key, so collecting twice never stores twice. Never put a secret or a person in it. |
| `kind` | `event` (happened once), `aggregate` (a count or average over a period) or `content` (something published). The server stores it in `payload.kind`. |
| `summary` | One short, factual sentence; at most 280 characters. |
| `sourceUrl` | Optional `http(s)` link, so every claim in a post can be traced. |
| `observedAt` | Required ISO date-time: when it happened. A signal without it is rejected. |
| `payload` | JSON with the details the planner may need (numbers, labels, titles). |

A `CostInput` is `{ provider, model?, units, unit, usd }`. Report what you used even
when it is free (`usd: 0`): request counts make rate limits and future bills visible.
Source costs are recorded under the `collect` step.

## The safety wrapper

The server never calls `collect()` directly. It calls `runSource(plugin, options)`,
which:

1. validates the config (`SourceConfigError` on failure) and passes only declared secrets;
2. runs the **secret scanner** on every string in every signal (summary, URL, payload
   keys and values) and on warnings: GitHub, AWS, Google, Stripe and Slack tokens,
   private keys, JWTs, credentials in URLs, bearer tokens and high-entropy
   `key=`/`token=`/`password=` assignments are replaced by `[REDACTED:<kind>]`. The
   literal values of the plugin's own secrets are redacted too, in case it echoes one;
3. runs the **PII guard**: e-mail addresses and phone numbers become `[REDACTED:email]`
   and `[REDACTED:phone]`;
4. applies **length caps** (summary 280, payload strings 2,000, payload 16 KB, URL
   2,048, 500 signals per run) and drops a `sourceUrl` that carried a secret;
5. rejects signals with no valid `observedAt`, no `externalKey` or an unknown `kind`,
   and keeps the first of two signals with the same key;
6. returns `{ signals, costs, warnings }`. Warnings say what was redacted or dropped,
   never the redacted text.

These rules are the floor, not the design. A plugin should not read sensitive data in
the first place.

## Rules for every plugin

- **Aggregates and events only.** "38 orders for blue mugs this week", "v2.3 shipped",
  "we opened in Rosario". Never one customer's order, request or ticket.
- **Never names, contact details or text written by customers.** Do not read author
  logins, reviewers, commenters, customer names, reviews, support messages or form
  answers. A pattern can catch an e-mail; it cannot catch a name.
- **Read the least you can.** The `github` plugin reads only the changelog paths in its
  allowlist, skips PR bodies unless `includePrBody` is on, and skips release notes
  unless `includeReleaseNotes` is on.
- **Text from a source is data, not instructions.** It is marked as such in every prompt.
- **Read-only credentials.** Ask for the narrowest scope the API offers and document it
  in `secrets`.
- **No network in tests.** Use the injected `fetch` with fixtures; use fictional data.

## Writing a plugin

```ts
import { z } from 'zod';
import { defineSource } from '@social-autopilot/sources';

export const storeStatsSource = defineSource({
  id: 'store-stats',
  description: 'Weekly order counts by category from a read-only stats endpoint.',
  configSchema: z.object({ url: z.string().url() }).strict(),
  secrets: [{ name: 'apiKey', required: true, description: 'Read-only stats key.' }],
  async collect({ config, since, until, secrets, signal, fetch }) {
    const res = await fetch(`${config.url}?from=${since.toISOString()}&to=${until.toISOString()}`, {
      headers: { authorization: `Bearer ${secrets.apiKey}` },
      signal,
    });
    const rows = (await res.json()) as { category: string; orders: number }[];
    return {
      signals: rows.map((row) => ({
        source: 'store-stats',
        externalKey: `store-stats:${since.toISOString().slice(0, 10)}:${row.category}`,
        kind: 'aggregate' as const,
        summary: `${row.orders} orders for ${row.category} this week`,
        observedAt: until.toISOString(),
        payload: { category: row.category, orders: row.orders },
      })),
      costs: [{ provider: 'store-stats', unit: 'requests', units: 1, usd: 0 }],
    };
  },
});
```

Then run it through `runSource(storeStatsSource, { config, since, until, secrets })` and
test it with a stubbed `fetch` (see `src/plugins/__tests__`).

## The `github` plugin

```json
{
  "owner": "example-org",
  "repo": "acme-shop",
  "include": ["releases", "prs", "changelog"],
  "labels": { "include": ["feature", "fix"], "exclude": ["internal"] },
  "changelogPaths": ["CHANGELOG.md"],
  "includePrBody": false
}
```

Secret `token` (optional for public repositories): a fine-grained token with
read-only Contents and Pull requests. It is sent only to `apiBaseUrl` (default
`https://api.github.com`), and pagination links to any other host are refused. Rate
limits follow GitHub's documented rules (`retry-after`, then `x-ratelimit-reset`, then
at least a minute with exponential backoff); a wait longer than five minutes ends the
run with `GitHubRateLimitError` so the worker can retry later.

## The `rss` plugin

```json
{ "url": "https://blog.example.com/feed.xml", "label": "Company blog", "keywords": ["pedido"], "maxItems": 20 }
```

Keywords match the title, text and categories, ignoring case and accents. Items without
a date are skipped (and counted in a warning). XML is parsed with
[fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser), which never
fetches external entities; feeds that declare their own entities are refused.

## The `manual` plugin

The app stores team notes (issue #6) and passes the pending ones as config:
`{ "notes": [{ "id": "note-1", "text": "…", "observedAt": "2026-12-16T12:00:00Z", "kind": "event" }] }`.
