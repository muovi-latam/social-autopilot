import { expect, it } from 'vitest';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import {
  StoreError,
  decideTopic,
  getTopic,
  insertSignal,
  listSignals,
  listTopics,
  proposeTopic,
} from '../index.js';
import { WEEK, brand } from './fixtures.js';

const getDb = useTestDatabase();

describeWithDb('signals', () => {
  it('stores a keyed signal once per brand and source', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const input = {
      brandId,
      source: 'repository',
      externalKey: 'pr-42',
      summary: 'Offline mode shipped',
      observedAt: '2026-01-06T12:00:00Z',
    };
    const first = await insertSignal(db, input);
    const again = await insertSignal(db, { ...input, summary: 'changed text' });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.signal.id).toBe(first.signal.id);
    expect(again.signal.summary).toBe('Offline mode shipped');

    const otherSource = await insertSignal(db, { ...input, source: 'news' });
    expect(otherSource.created).toBe(true);
  });

  it('never deduplicates signals without a key', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const input = {
      brandId,
      source: 'manual',
      summary: 'Note',
      observedAt: '2026-01-06T12:00:00Z',
    };
    expect((await insertSignal(db, input)).created).toBe(true);
    expect((await insertSignal(db, input)).created).toBe(true);
  });

  it('lists a brand week, Monday 00:00 UTC to the next Monday', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { id: otherBrand } = await brand(db);
    const at = (observedAt: string, b = brandId) =>
      insertSignal(db, { brandId: b, source: 'manual', summary: observedAt, observedAt });
    await at('2026-01-04T23:59:59Z'); // Sunday before
    await at('2026-01-05T00:00:00Z');
    await at('2026-01-11T23:59:59Z');
    await at('2026-01-12T00:00:00Z'); // next Monday
    await at('2026-01-07T00:00:00Z', otherBrand);
    const week = await listSignals(db, brandId, WEEK);
    expect(week.map((s) => s.summary)).toEqual(['2026-01-11T23:59:59Z', '2026-01-05T00:00:00Z']);
  });
});

describeWithDb('topics', () => {
  it('proposes a topic linked to its signals and lists it for the week', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const s1 = await insertSignal(db, {
      brandId,
      source: 'news',
      summary: 'Heat wave',
      observedAt: '2026-01-05T08:00:00Z',
    });
    const topic = await proposeTopic(db, {
      brandId,
      weekStart: WEEK,
      title: 'AC maintenance tips',
      format: 'carousel',
      plannedFor: '2026-01-07',
      signalIds: [s1.signal.id, s1.signal.id],
    });
    expect(topic.status).toBe('proposed');
    expect(topic.signalIds).toEqual([s1.signal.id]);
    expect(topic.weekStart).toBe(WEEK);
    expect(topic.plannedFor).toBe('2026-01-07');

    const listed = await listTopics(db, brandId, WEEK);
    expect(listed).toEqual([topic]);
    expect(await listTopics(db, brandId, '2026-01-12')).toEqual([]);
  });

  it("refuses another brand's signals", async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { id: otherBrand } = await brand(db);
    const foreign = await insertSignal(db, {
      brandId: otherBrand,
      source: 'news',
      summary: 'x',
      observedAt: '2026-01-05T08:00:00Z',
    });
    await expect(
      proposeTopic(db, {
        brandId,
        weekStart: WEEK,
        title: 't',
        format: 'text',
        signalIds: [foreign.signal.id],
      }),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(await listTopics(db, brandId, WEEK)).toEqual([]);
  });

  it('refuses a week that does not start on Monday, in code and in the database', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    await expect(
      proposeTopic(db, { brandId, weekStart: '2026-01-06', title: 't', format: 'text' }),
    ).rejects.toThrow(/Monday/);
    await expect(
      db
        .insertInto('topics')
        .values({
          brand_id: brandId,
          week_start: '2026-01-06',
          title: 't',
          format: 'text',
          payload: '{}',
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('records who decided, when and why; a decision is final', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await proposeTopic(db, { brandId, weekStart: WEEK, title: 't', format: 'text' });
    const rejected = await decideTopic(db, {
      topicId: topic.id,
      decision: 'rejected',
      decidedBy: 'ana@example.com',
      note: 'Off-season',
    });
    expect(rejected).toMatchObject({
      status: 'rejected',
      decidedBy: 'ana@example.com',
      decisionNote: 'Off-season',
    });
    expect(rejected.decidedAt).not.toBeNull();

    const again = decideTopic(db, { topicId: topic.id, decision: 'approved', decidedBy: 'bo' });
    await expect(again).rejects.toBeInstanceOf(StoreError);
    await expect(again).rejects.toMatchObject({ code: 'conflict' });
    expect((await getTopic(db, topic.id))?.status).toBe('rejected');
  });

  it('requires a decider', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await proposeTopic(db, { brandId, weekStart: WEEK, title: 't', format: 'text' });
    await expect(
      decideTopic(db, { topicId: topic.id, decision: 'approved', decidedBy: ' ' }),
    ).rejects.toThrow();
  });
});
