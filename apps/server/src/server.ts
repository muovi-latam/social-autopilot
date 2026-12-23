import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { WebAppOptions } from './app.js';
import { buildApp } from './app.js';
import type { Config } from './config.js';
import { budgetPolicyFrom } from './config.js';
import type { Database } from './db/types.js';
import { createRepository } from './repository.js';
import type { Runtime } from './runtime.js';

/**
 * The HTTP API on the runtime: the API process (index.ts) and the local app (`social-autopilot
 * start`, which also serves the web app) build the same one.
 */
export function createApiServer(
  config: Config,
  db: Kysely<Database>,
  runtime: Runtime,
  options: { web?: WebAppOptions; logger?: boolean } = {},
): FastifyInstance {
  return buildApp(
    createRepository(db, budgetPolicyFrom(config), runtime, {
      timeZone: config.PLAN_TIMEZONE,
      secureCookie: config.META_REDIRECT_URI?.startsWith('https:') ?? false,
    }),
    { logger: options.logger ?? true, ...(options.web ? { web: options.web } : {}) },
  );
}
