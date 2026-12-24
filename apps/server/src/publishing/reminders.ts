import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Platform } from '@social-autopilot/core';
import type { ManualPosting } from './manual.js';
import type { ReminderStore } from './publicationStore.js';

/**
 * The reminder webhook (optional): when a post to be posted by hand reaches its time, one POST
 * goes to MANUAL_REMINDER_WEBHOOK_URL with only the post id, the platform, the time and a link
 * to the app. Never the text, a file, a name or a token. The body is signed with HMAC-SHA256
 * and MANUAL_REMINDER_WEBHOOK_SECRET:
 *
 *   x-social-autopilot-timestamp: <unix seconds>
 *   x-social-autopilot-signature: sha256=<hex of HMAC-SHA256(secret, "<timestamp>.<raw body>")>
 *
 * The receiver recomputes it on the raw body, compares in constant time, and refuses a
 * timestamp more than five minutes old (`verifyReminderSignature`). Without the URL nothing is
 * sent; the "To post" page shows the reminder in the app either way.
 */

export const REMINDER_EVENT = 'manual_post.due';
export const REMINDER_MAX_ATTEMPTS = 3;
export const REMINDER_RETRY_AFTER_MS = 60_000;
/** Posts whose time passed longer ago than this are not reminded any more. */
export const REMINDER_LOOKBACK_MS = 24 * 3_600_000;
const TIMEOUT_MS = 10_000;

export interface ReminderPayload {
  event: typeof REMINDER_EVENT;
  postId: string;
  platform: Platform;
  scheduledAt: string;
  url: string;
}

export function reminderPayload(input: {
  postId: string;
  platform: Platform;
  scheduledAt: Date;
  appUrl: string;
}): ReminderPayload {
  const base = input.appUrl.replace(/\/+$/, '');
  return {
    event: REMINDER_EVENT,
    postId: input.postId,
    platform: input.platform,
    scheduledAt: input.scheduledAt.toISOString(),
    url: `${base}/#/to-post?post=${encodeURIComponent(input.postId)}`,
  };
}

export function signReminder(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** For receivers: true when the signature matches and the timestamp is recent. */
export function verifyReminderSignature(input: {
  secret: string;
  timestamp: string;
  signature: string;
  body: string;
  now?: Date;
  toleranceSeconds?: number;
}): boolean {
  const t = Number(input.timestamp);
  if (!Number.isInteger(t)) return false;
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - t) > (input.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signReminder(input.secret, t, input.body));
  const given = Buffer.from(input.signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface SignedRequest {
  url: string;
  init: RequestInit & { headers: Record<string, string>; body: string };
}

export function reminderRequest(input: {
  webhookUrl: string;
  secret: string;
  payload: ReminderPayload;
  now: Date;
}): SignedRequest {
  const body = JSON.stringify(input.payload);
  const timestamp = Math.floor(input.now.getTime() / 1000);
  return {
    url: input.webhookUrl,
    init: {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'social-autopilot-reminder',
        'x-social-autopilot-event': REMINDER_EVENT,
        'x-social-autopilot-timestamp': String(timestamp),
        'x-social-autopilot-signature': signReminder(input.secret, timestamp, body),
      },
      body,
    },
  };
}

export interface ReminderSweepDeps {
  brandId: string;
  posting: ManualPosting;
  reminders: ReminderStore;
  webhookUrl: string | null;
  secret: string | null;
  appUrl: string;
  fetch?: typeof fetch;
  now?: () => Date;
  log?: (message: string) => void;
}

/**
 * The worker's tick: sends the reminder of every manual post whose time came in the last 24
 * hours and was not reminded yet (each post and time once; up to three tries a minute apart).
 * Returns how many were sent.
 */
export async function sendDueReminders(deps: ReminderSweepDeps): Promise<number> {
  if (!deps.webhookUrl || !deps.secret) return 0;
  const now = deps.now ?? (() => new Date());
  const doFetch = deps.fetch ?? fetch;
  const at = now();
  const { items } = await deps.posting.queue(deps.brandId, 1);
  let sent = 0;
  for (const item of items) {
    const scheduledAt = new Date(item.scheduledAt);
    // Only posts a person still has to put up: one scheduled in the platform's own tool goes
    // up by itself, and the To post page asks to confirm it.
    if (item.state !== 'due' && item.state !== 'overdue') continue;
    if (at.getTime() - scheduledAt.getTime() > REMINDER_LOOKBACK_MS) continue;
    const claimed = await deps.reminders.claim(item.postId, scheduledAt, {
      now: at,
      maxAttempts: REMINDER_MAX_ATTEMPTS,
      retryAfterMs: REMINDER_RETRY_AFTER_MS,
    });
    if (!claimed) continue;
    const request = reminderRequest({
      webhookUrl: deps.webhookUrl,
      secret: deps.secret,
      payload: reminderPayload({
        postId: item.postId,
        platform: item.platform,
        scheduledAt,
        appUrl: deps.appUrl,
      }),
      now: at,
    });
    try {
      const response = await doFetch(request.url, {
        ...request.init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`the webhook answered ${response.status}`);
      await deps.reminders.markSent(item.postId, scheduledAt, now());
      sent++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await deps.reminders.markFailed(item.postId, scheduledAt, message);
      deps.log?.(`reminder for post ${item.postId} failed: ${message}`);
    }
  }
  return sent;
}
