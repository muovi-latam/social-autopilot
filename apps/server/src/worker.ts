import { PgBoss } from 'pg-boss';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { COLLECT_SOURCES_QUEUE, runCollectSources } from './jobs/collectSources.js';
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

console.log(
  `worker started (${tz}): ${COLLECT_SOURCES_QUEUE} at "${runtime.sources.cron}", ` +
    `${WEEKLY_PLAN_QUEUE} at "${config.WEEKLY_PLAN_CRON}"`,
);

const shutdown = async () => {
  await boss.stop({ graceful: true });
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
