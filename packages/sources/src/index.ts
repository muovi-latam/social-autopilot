// Source plugins (docs/design.md §2): each turns one company source into signals.
// Server-side only: plugins use fetch and node:crypto.
export * from './contract.js';
export * from './runSource.js';
export { scanSecrets, redactKnownValues, shannonEntropy } from './safety/secrets.js';
export type { ScanResult, SecretFinding } from './safety/secrets.js';
export { redactPii } from './safety/pii.js';
export type { PiiFinding, PiiResult } from './safety/pii.js';
export { stripHtml, truncate } from './text.js';
export { githubSource, githubConfigSchema, parseChangelog } from './plugins/github.js';
export type { GitHubSourceConfig, ChangelogSection } from './plugins/github.js';
export { GitHubApiError, GitHubRateLimitError } from './plugins/githubClient.js';
export { rssSource, rssConfigSchema, parseFeed, FeedParseError } from './plugins/rss.js';
export type { RssSourceConfig, ParsedFeed, FeedItem } from './plugins/rss.js';
export { manualSource, manualConfigSchema, teamNoteSchema } from './plugins/manual.js';
export type { ManualSourceConfig, TeamNote } from './plugins/manual.js';
export {
  researchSource,
  researchConfigSchema,
  researchItemSchema,
  researchCategorySchema,
  researchKey,
} from './plugins/research.js';
export type { ResearchItem, ResearchSourceConfig, ResearchCategory } from './plugins/research.js';

import { githubSource } from './plugins/github.js';
import { manualSource } from './plugins/manual.js';
import { rssSource } from './plugins/rss.js';

/** The built-in plugins by id. */
export const builtInSources = {
  github: githubSource,
  rss: rssSource,
  manual: manualSource,
} as const;
