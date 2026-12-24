import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { WebAppOptions } from './app.js';
import { buildApp } from './app.js';
import type { Config } from './config.js';
import { budgetPolicyFrom } from './config.js';
import type { Database } from './db/types.js';
import { requestGuard } from './requestGuard.js';
import { createRepository } from './repository.js';
import type { Runtime } from './runtime.js';
import type { AssistantRoutesDeps } from './assistant/routes.js';
import { assistantRuntime, createAssistantOps } from './assistant/operations.js';
import { setupStatus } from './assistant/setup.js';
import { brandRoutesDeps } from './brandRoutes.js';
import { redeemApprovalLink } from './store/index.js';

/** The assistant's routes on the runtime: its tools, the setup checklist, approval links. */
export function assistantRoutesDeps(runtime: Runtime): AssistantRoutesDeps {
  const view = assistantRuntime(runtime);
  return {
    ops: createAssistantOps(view),
    setup: () => setupStatus(view, view.connectionsView),
    redeem: (token) => redeemApprovalLink(runtime.db, { brandId: runtime.brand.brand.id, token }),
  };
}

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
    {
      ...createRepository(db, budgetPolicyFrom(config), runtime, {
        timeZone: config.PLAN_TIMEZONE,
        secureCookie: config.META_REDIRECT_URI?.startsWith('https:') ?? false,
      }),
      assistant: assistantRoutesDeps(runtime),
      brands: brandRoutesDeps(runtime),
    },
    {
      logger: options.logger ?? true,
      ...(options.web ? { web: options.web } : {}),
      // Only this server's own addresses, and no changes from other websites: the API has
      // no login yet (requestGuard.ts).
      guard: requestGuard({
        port: config.PORT,
        urls: [config.APP_URL, config.PUBLIC_BASE_URL, config.META_REDIRECT_URI],
      }),
    },
  );
}
