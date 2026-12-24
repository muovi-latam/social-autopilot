import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { CalendarEntry, Platform } from '@social-autopilot/core';
import { calendarCoverOf } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { getPost } from './posts.js';

/**
 * The calendar (issue #11): a brand's posts in a time range. A scheduled post is in the range
 * when its time is; a published one when it was published (or scheduled); a post with no time
 * yet when its topic's planned day, in the brand's time zone, is. Each entry carries its cover
 * (issue #44), so the calendar shows its thumbnails from this one request.
 */

type Db = Kysely<Database>;

export interface CalendarRange {
  brandId: string;
  from: string;
  to: string;
  platform?: Platform | undefined;
  /** The brand's time zone, for the planned days of posts with no time. */
  timeZone: string;
}

export async function listCalendar(db: Db, range: CalendarRange): Promise<CalendarEntry[]> {
  const from = new Date(range.from);
  const to = new Date(range.to);
  let query = db
    .selectFrom('posts as p')
    .leftJoin('topics as t', 't.id', 'p.topic_id')
    .select(['p.id', 't.title', 't.planned_for'])
    .where('p.brand_id', '=', range.brandId)
    .where((eb) =>
      eb.or([
        eb.and([eb('p.scheduled_at', '>=', from), eb('p.scheduled_at', '<', to)]),
        eb.and([
          eb('p.scheduled_at', 'is', null),
          eb('p.published_at', '>=', from),
          eb('p.published_at', '<', to),
        ]),
        eb.and([
          eb('p.scheduled_at', 'is', null),
          eb('p.published_at', 'is', null),
          eb(
            't.planned_for',
            '>=',
            sql<string>`(${from}::timestamptz at time zone ${range.timeZone})::date`,
          ),
          eb(
            't.planned_for',
            '<=',
            sql<string>`(${to}::timestamptz at time zone ${range.timeZone})::date`,
          ),
        ]),
      ]),
    );
  if (range.platform) query = query.where('p.platform', '=', range.platform);
  const rows = await query
    .orderBy(sql`coalesce(p.scheduled_at, p.published_at)`, (ob) => ob.asc().nullsLast())
    .orderBy('t.planned_for')
    .orderBy('p.platform')
    .limit(500)
    .execute();

  const entries: CalendarEntry[] = [];
  for (const row of rows) {
    const post = await getPost(db, row.id);
    if (!post) continue;
    const latest = post.versions.at(-1);
    const firstLine =
      (latest?.content.thread?.[0] ?? latest?.content.text ?? '')
        .split('\n')
        .find((l) => l.trim() !== '')
        ?.trim() ?? '';
    entries.push({
      post: {
        id: post.id,
        brandId: post.brandId,
        topicId: post.topicId,
        platform: post.platform,
        format: post.format,
        status: post.status,
        publishMode: post.publishMode,
        scheduledAt: post.scheduledAt,
        publishedAt: post.publishedAt,
        createdAt: post.createdAt,
      },
      topicTitle: row.title ?? null,
      plannedFor: row.planned_for ?? null,
      latestVersionId: latest?.id ?? null,
      versionNumber: latest?.versionNumber ?? 0,
      excerpt: firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine,
      qualityScore: latest?.review?.qualityScore ?? null,
      blockingCount: latest?.review?.blocking.length ?? 0,
      publication: post.publications[0]
        ? {
            id: post.publications[0].id,
            status: post.publications[0].status,
            permalink: post.publications[0].permalink,
            error: post.publications[0].error,
            mode: post.publications[0].mode,
          }
        : null,
      cover: calendarCoverOf(post),
      scheduledElsewhere: post.scheduledElsewhere,
    });
  }
  return entries;
}
