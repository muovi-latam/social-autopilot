# Privacy Policy

> **Draft for the owner's review.** This text was written from the code of this repository and has not been reviewed by a lawyer. It is not final until this notice is removed.

Last updated: 24 December 2026 (draft).

This policy covers Social Autopilot: the open-source software in this repository, whether you run it as the Claude Desktop extension (the `.mcpb` file), with `social-autopilot start`, as an MCP server you configure yourself, or in Docker.

## Who publishes it

Social Autopilot is published by **Muovi Tech S.A.S.** as open-source software under the [MIT licence](LICENSE). It runs on your own computer (or on a server you run). Muovi Tech S.A.S. operates no server for it, and the software sends Muovi Tech S.A.S. nothing: no account, no sign-up, no usage data, no error reports, no content. We cannot see your posts, your brand kit, your keys or anything else you keep in it.

## No telemetry

The software contains no analytics, telemetry, crash reporting, advertising or tracking code, and it does not check for updates on its own. (In Claude Desktop, updates of the extension are handled by Claude Desktop.) The dashboard is served from your computer at `http://127.0.0.1` and loads no fonts, scripts or images from the internet.

## What it stores, and where

Everything the software keeps stays on your computer, unless you choose S3-compatible storage or a Postgres server of your own (see below):

- **The data folder.** The database (an embedded Postgres in `postgres/`), the media library (`media/`), your brand kits (`brands/`), `settings.json` and, for the extension, `sources.yaml`. By default this is `~/Library/Application Support/social-autopilot` on macOS, `%APPDATA%\social-autopilot` on Windows and `~/.local/share/social-autopilot` on Linux; you can choose another folder. The database holds your topics, drafts and their versions, checks and reviews, the calendar, the signals collected from your sources and the notes you add, the media library's records (including the consent you record for photos showing people), a log of AI calls and their costs, and, if you connect platform accounts, their access tokens, encrypted with AES-256-GCM.
- **The system keychain** (macOS Keychain, Windows Credential Manager, or the Secret Service on Linux). API keys you save with `social-autopilot keys set` or on the Connections page, platform app secrets, and two keys the app generates at its first start (one encrypts the platform tokens, one signs media links). The software never writes a key to the database, the data folder or its logs, and never returns one through its API or its tools. Keys typed into the Claude Desktop extension's settings are stored by Claude Desktop in the system keychain.

Photos and videos you upload are re-encoded, and their metadata (EXIF, including GPS position and device, XMP, IPTC) is removed before they are stored. Text collected from sources passes a filter that removes e-mail addresses, phone numbers and recognisable secrets before it is stored or shown to a model.

## What it sends, and to whom

The software contacts a third party only when you configure it to, and each request goes directly from your computer to that party, with the key you gave for it. A key is sent only to the service it belongs to. Like any internet request, each one shows the receiving service your computer's IP address.

### Claude, when you use the extension or the MCP server

When Claude uses the tools, what the tools return (your brand kit, signals, topics, drafts, checks, links) becomes part of your conversation with Claude, and what Claude writes (drafts, research it did, brand kit text) is sent to the tools. That conversation is between you and Anthropic and is governed by your agreement with Anthropic and [Anthropic's Privacy Policy](https://www.anthropic.com/legal/privacy). When Claude reads your website to set up your brand, Claude does that, not this software.

### AI providers (only with a key you set)

Without an AI key, the software makes no AI calls: Claude writes the text. With a key, the steps you configure send the following:

| Service | When | What is sent | Privacy policy |
|---|---|---|---|
| Anthropic API (`api.anthropic.com`) | The `plan` and `draft` steps, with `ANTHROPIC_API_KEY` | Your brand kit (voice, audiences, rules), recent signals and notes, past topics; for a draft, its topic and the text descriptions and tags of some media library items (never the files) | [Anthropic](https://www.anthropic.com/legal/privacy) |
| Google Gemini API (`generativelanguage.googleapis.com`) | The `check` step (every new draft version is scored once) and generated images, with `GEMINI_API_KEY`; video and voice only if configured | The draft's text with the brand's voice and rules; for images, video and voice, a text prompt or script | [Google](https://policies.google.com/privacy), [Gemini API terms](https://ai.google.dev/gemini-api/terms) |

When you run the software yourself, `models.yaml` can name other providers for these steps. Each receives the same kind of data, a text prompt or script for media, and returns the result, which is downloaded only from that provider's own hosts:

| Service | Hosts | Privacy policy |
|---|---|---|
| OpenAI, or any OpenAI-compatible server you name (OpenRouter, a local Ollama) | `api.openai.com` or the address you set | [OpenAI](https://openai.com/policies/privacy-policy/); for another server, its operator's |
| fal.ai | `queue.fal.run`, `fal.media` | [fal](https://fal.ai/privacy) |
| Replicate | `api.replicate.com`, `replicate.delivery` | [Replicate](https://replicate.com/privacy) |
| Runway | `api.dev.runwayml.com` | [Runway](https://runwayml.com/privacy-policy) |
| ElevenLabs (voice-over) | `api.elevenlabs.io` | [ElevenLabs](https://elevenlabs.io/privacy-policy) |
| Any other API you describe with the `http` provider | the addresses you set | its operator's |

Every AI call is counted against a weekly budget, and `AI_ENABLED=false` turns all of them off.

### Sources (only those you add)

| Service | When | What is sent | Privacy policy |
|---|---|---|---|
| GitHub API (`api.github.com`) | A `github` source, at each collection (daily by default) | The repository owner and name, and your `GITHUB_TOKEN` if you set one | [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement) |
| An RSS or Atom feed | An `rss` source, at each collection | A request for the feed address you gave | the feed operator's |

Research Claude does for you (competitors' public posts, news, trends) is handed to the software by Claude; the software itself fetches nothing for it.

### Social platforms (only accounts you connect)

Publishing through platform APIs is off by default (`PUBLISHING_ENABLED`), and the Claude Desktop extension does not turn it on: you post by hand from the files and text the app prepares, and opening a platform's page is your own visit to it. If you create your own app on a platform and connect your account on the Connections page, the software talks to that platform:

| Platform | Hosts | When | What is sent | Privacy policy |
|---|---|---|---|---|
| Meta (Facebook, Instagram) | `www.facebook.com` (login, in your browser), `graph.facebook.com`, `graph-video.facebook.com` | Connecting, a daily check of the login, searching Instagram's song catalogue, and publishing when you turn it on | Your app id and secret, the access tokens; when publishing, the caption and a signed, expiring link from which Meta downloads the picture or video (this needs your server reachable from the internet, set with `PUBLIC_BASE_URL`) | [Meta](https://www.facebook.com/privacy/policy/) |
| YouTube (Google) | `accounts.google.com` (login, in your browser), `oauth2.googleapis.com`, `www.googleapis.com` | Connecting, the daily check, publishing | Your client id and secret, the tokens; when publishing, the video file, its title, description and privacy status | [Google](https://policies.google.com/privacy), [YouTube Terms](https://www.youtube.com/t/terms) |
| LinkedIn | `www.linkedin.com` (login, in your browser), `api.linkedin.com` | Connecting, the daily check, publishing | Your client id and secret, the tokens; when publishing, the text and the image or video | [LinkedIn](https://www.linkedin.com/legal/privacy-policy) |
| X | `x.com` (login, in your browser), `api.x.com` | Connecting, the daily check, publishing | Your client id and secret, the tokens; when publishing, the text and the media | [X](https://x.com/en/privacy) |

The checks create nothing on the platform (the daily check may renew a login where the platform allows it). A post is published only after a person approves it, and nothing published is later edited or deleted on the platform by the software. **Disconnect** deletes the stored tokens and, where the platform documents how, revokes them.

### Other optional services (only if you set them)

- **A reminder webhook** (`MANUAL_REMINDER_WEBHOOK_URL`): when a post you post by hand is due, one signed request goes to the address you set, with only the post's id, the platform, the time and a link to your dashboard; never the text, a file, a name or a token.
- **S3-compatible storage** (`MEDIA_STORE=s3`): the media library is stored in the bucket and service you name, instead of the data folder, under that provider's policy.
- **A Postgres server** (`DATABASE_URL`): the database is kept on the server you name, instead of the data folder.

## Your accounts with third parties

The keys, accounts and apps you use with the software are yours: you create them with each provider, under that provider's terms and privacy policy, and you can revoke them there at any time. What a provider does with the data it receives (for example, whether it keeps or trains on it) is set by that provider and your account with it, not by this software. Read their policies, linked above, before you add a key.

## How long data is kept, and how to delete it

The software keeps your data until you delete it; it does not expire it. Deleting an item in the media library hides it but keeps its file in the data folder, and deleting the whole data folder removes everything. To remove everything:

1. On the Connections page, **Disconnect** each platform account (this deletes the tokens and revokes them where the platform allows).
2. Uninstall the extension in Claude Desktop's extension settings, or stop the app.
3. Delete the data folder (by default the folder listed above) and, if you set them, the brand kit folder, the media folder, the S3 bucket or the Postgres database.
4. Delete the keychain entries under the service `social-autopilot`: with `npx social-autopilot keys delete NAME`, or in Keychain Access (macOS) or Credential Manager (Windows). Keys you typed into the extension's settings are kept by Claude Desktop: clear them in the extension's settings before you uninstall it.
5. Delete data held by third parties (AI providers, platforms, GitHub) through those services, under their policies.

## Children

The software is a tool for businesses to manage their social media. It is not directed at children and is not meant to be used by anyone under 18. It does not knowingly collect data from children.

## Changes to this policy

Changes to this policy are made in this file, and its history is the history of `PRIVACY.md` in this repository on GitHub. The date at the top says when it last changed. A change that affects what the software sends or to whom is made in the same change as the code.

## Contact

Questions about this policy or the software's handling of data: open an issue at [github.com/muovi-latam/social-autopilot/issues](https://github.com/muovi-latam/social-autopilot/issues). To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
