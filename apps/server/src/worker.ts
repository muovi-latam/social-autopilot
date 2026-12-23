import { PgBoss } from 'pg-boss';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { COLLECT_SOURCES_QUEUE, runCollectSources } from './jobs/collectSources.js';
import { DRAFT_APPROVED_QUEUE, runDraftApproved } from './jobs/draftApproved.js';
import { RENDER_POSTS_QUEUE, runRenderPosts } from './jobs/renderPosts.js';
import { CHECK_TOKENS_QUEUE, runCheckTokens } from './jobs/checkTokens.js';
import { PUBLISH_POSTS_QUEUE, runPublishPosts } from './jobs/publishPosts.js';
import { MANUAL_REMINDERS_QUEUE, runManualReminders } from './jobs/manualReminders.js';
import { REVIEW_VERSIONS_QUEUE, runReviewVersions } from './jobs/reviewVersions.js';
import { WEEKLY_PLAN_QUEUE, runWeeklyPlan } from './jobs/weeklyPlan.js';
import { createRuntime } from './runtime.js';

const config = loadConfig();
const db = createDatabase(config.DATABASE_URL);
const runtime = await createRuntime(config, db);
const boss = new PgBoss(config.DATABASE_URL);
boss.on('error', (error) => console.error('pg-boss error:', error));

const tz = config.PLAN_TIMEZONE;
await boss.start();

await boss.createQueue(COLLECT_SOURCES_QUEUE);
await boss.schedule(COLLECT_SOURCES_QUEUE, runtime.sources.cron, null, { tz });
await boss.work(COLLECT_SOURCES_QUEUE, async () => {
  await runCollectSources(runtime);
});

await boss.createQueue(WEEKLY_PLAN_QUEUE);
await boss.schedule(WEEKLY_PLAN_QUEUE, config.WEEKLY_PLAN_CRON, null, { tz });
await boss.work(WEEKLY_PLAN_QUEUE, async () => {
  await runWeeklyPlan(runtime);
});

await boss.createQueue(DRAFT_APPROVED_QUEUE);
await boss.schedule(DRAFT_APPROVED_QUEUE, config.DRAFT_SWEEP_CRON, null, { tz });
await boss.work(DRAFT_APPROVED_QUEUE, async () => {
  await runDraftApproved(runtime);
});

await boss.createQueue(RENDER_POSTS_QUEUE);
await boss.schedule(RENDER_POSTS_QUEUE, config.RENDER_SWEEP_CRON, null, { tz });
await boss.work(RENDER_POSTS_QUEUE, async () => {
  await runRenderPosts(runtime);
});

await boss.createQueue(REVIEW_VERSIONS_QUEUE);
await boss.schedule(REVIEW_VERSIONS_QUEUE, config.REVIEW_SWEEP_CRON, null, { tz });
await boss.work(REVIEW_VERSIONS_QUEUE, async () => {
  await runReviewVersions(runtime);
});

await boss.createQueue(PUBLISH_POSTS_QUEUE);
await boss.schedule(PUBLISH_POSTS_QUEUE, config.PUBLISH_SWEEP_CRON, null, { tz });
await boss.work(PUBLISH_POSTS_QUEUE, async () => {
  await runPublishPosts(runtime);
});

await boss.createQueue(CHECK_TOKENS_QUEUE);
await boss.schedule(CHECK_TOKENS_QUEUE, config.TOKEN_HEALTH_CRON, null, { tz });
await boss.work(CHECK_TOKENS_QUEUE, async () => {
  await runCheckTokens(runtime);
});
if (config.MANUAL_REMINDER_WEBHOOK_URL) {
  await boss.createQueue(MANUAL_REMINDERS_QUEUE);
  await boss.schedule(MANUAL_REMINDERS_QUEUE, config.MANUAL_REMINDER_CRON, null, { tz });
  await boss.work(MANUAL_REMINDERS_QUEUE, async () => {
    await runManualReminders(runtime);
  });
}

console.log(
  `worker started (${tz}): ${COLLECT_SOURCES_QUEUE} at "${runtime.sources.cron}", ` +
    `${WEEKLY_PLAN_QUEUE} at "${config.WEEKLY_PLAN_CRON}", ` +
    `${DRAFT_APPROVED_QUEUE} at "${config.DRAFT_SWEEP_CRON}", ` +
    `${RENDER_POSTS_QUEUE} at "${config.RENDER_SWEEP_CRON}", ` +
    `${REVIEW_VERSIONS_QUEUE} at "${config.REVIEW_SWEEP_CRON}", ` +
    `${PUBLISH_POSTS_QUEUE} at "${config.PUBLISH_SWEEP_CRON}" (publishing ${config.PUBLISHING_ENABLED ? 'ON' : 'off'}), ` +
    `${CHECK_TOKENS_QUEUE} at "${config.TOKEN_HEALTH_CRON}"` +
    (config.MANUAL_REMINDER_WEBHOOK_URL
      ? `, ${MANUAL_REMINDERS_QUEUE} at "${config.MANUAL_REMINDER_CRON}"`
      : ''),
);

const shutdown = async () => {
  await boss.stop({ graceful: true });
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
