import type { Runtime } from '../runtime.js';
import { reminderWebhookFrom } from '../config.js';
import { sendDueReminders } from '../publishing/reminders.js';

export const MANUAL_REMINDERS_QUEUE = 'manual-reminders';

/** Sends the reminder webhook of manual posts whose time came (issue #13); off without a URL. */
export async function runManualReminders(runtime: Runtime): Promise<number> {
  const webhook = reminderWebhookFrom(runtime.config);
  if (!webhook) return 0;
  return sendDueReminders({
    brandId: runtime.brand.brand.id,
    posting: runtime.posting,
    reminders: runtime.reminders,
    webhookUrl: webhook.url,
    secret: webhook.secret,
    appUrl: runtime.config.APP_URL,
    log: (m) => console.warn(m),
  });
}
