import { PgBoss } from 'pg-boss';
import { loadConfig } from './config.js';
import { WEEKLY_PLAN_QUEUE, runWeeklyPlan } from './jobs/weeklyPlan.js';

const config = loadConfig();
const boss = new PgBoss(config.DATABASE_URL);
boss.on('error', (error) => console.error('pg-boss error:', error));

await boss.start();
await boss.createQueue(WEEKLY_PLAN_QUEUE);
await boss.schedule(WEEKLY_PLAN_QUEUE, config.WEEKLY_PLAN_CRON);
await boss.work(WEEKLY_PLAN_QUEUE, async () => {
  await runWeeklyPlan();
});
console.log(`worker started; ${WEEKLY_PLAN_QUEUE} scheduled at "${config.WEEKLY_PLAN_CRON}"`);

const shutdown = async () => {
  await boss.stop({ graceful: true });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
