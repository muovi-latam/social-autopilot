import type { Runtime } from '../runtime.js';

/**
 * Token health (issue #23): every TOKEN_HEALTH_CRON tick (daily by default) the worker checks
 * the brand's platform tokens with debug_token, records scopes, expiry, the last success or
 * error, and logs a warning 14 and 3 days before expiry and when a token was revoked.
 */
export const CHECK_TOKENS_QUEUE = 'check-tokens';

export async function runCheckTokens(runtime: Pick<Runtime, 'connections'>): Promise<void> {
  await runtime.connections.checkHealth();
}
