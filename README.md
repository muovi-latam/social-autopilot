# social-autopilot

A self-hosted system that plans, drafts and publishes a business's social media every week, from what is actually happening in that business and its market.

> **Status: design.** There is no code yet. The design is in [docs/design.md](docs/design.md) and the order of work in [docs/roadmap.md](docs/roadmap.md). Issues and comments on the design are welcome.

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

## Licence

[MIT](LICENSE)
