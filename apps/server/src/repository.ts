import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { AppDeps } from './app.js';
import type { BudgetPolicy } from './config.js';
import type { Database } from './db/types.js';
import { brandExists, budgetStatus } from './store/index.js';

const iso = (value: Date | null) => (value ? value.toISOString() : null);

export function createRepository(db: Kysely<Database>, policy: BudgetPolicy): AppDeps {
  return {
    async ping() {
      await sql`select 1`.execute(db);
    },
    async listPosts() {
      const rows = await db
        .selectFrom('posts')
        .selectAll()
        .orderBy('scheduled_at', (ob) => ob.asc().nullsLast())
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return rows.map((row) => ({
        id: row.id,
        brandId: row.brand_id,
        topicId: row.topic_id,
        platform: row.platform,
        format: row.format,
        status: row.status,
        publishMode: row.publish_mode,
        scheduledAt: iso(row.scheduled_at),
        publishedAt: iso(row.published_at),
        createdAt: row.created_at.toISOString(),
      }));
    },
    async getBudget(brandId) {
      if (!(await brandExists(db, brandId))) return null;
      return budgetStatus(db, policy, brandId);
    },
  };
}
