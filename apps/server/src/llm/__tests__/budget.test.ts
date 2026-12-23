import { expect, it } from 'vitest';
import { DEFAULT_PRICES, createAnthropicTextModel, priceKey } from '@social-autopilot/llm';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { budgetStatus } from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';
import { createStoreBudget } from '../budget.js';

const getDb = useTestDatabase();
const policy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };
const NOW = new Date('2026-01-08T09:00:00Z');

describeWithDb('store-backed budget', () => {
  it('reserves, then records the real cost and settles the reservation', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const budget = createStoreBudget(db, policy, brandId, { now: () => NOW });
    const reserved = await budget.reserve({
      step: 'plan',
      estimateUsd: 0.5,
      provider: 'anthropic',
      model: 'claude-sonnet-5-6',
    });
    if (!reserved.ok) throw new Error('expected a reservation');
    expect((await budgetStatus(db, policy, brandId, NOW)).reservedUsd).toBe(0.5);

    await budget.settle(
      { reservationId: reserved.reservationId, step: 'plan', estimateUsd: 0.5 },
      {
        step: 'plan',
        provider: 'anthropic',
        model: 'claude-sonnet-5-6',
        units: 1400,
        unit: 'tokens',
        usd: 0.012,
      },
    );
    const status = await budgetStatus(db, policy, brandId, NOW);
    expect(status.reservedUsd).toBe(0);
    const [entry] = await db.selectFrom('cost_entries').selectAll().execute();
    expect(entry).toMatchObject({ step: 'plan', provider: 'anthropic', unit: 'tokens' });
    expect(Number(entry?.cost)).toBe(0.012);
  });

  it('releases a reservation and maps refusals to the llm contract', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const budget = createStoreBudget(db, policy, brandId, { now: () => NOW });
    const reserved = await budget.reserve({
      step: 'draft',
      estimateUsd: 1,
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
    });
    if (!reserved.ok) throw new Error('expected a reservation');
    await budget.release({ reservationId: reserved.reservationId, step: 'draft', estimateUsd: 1 });
    expect((await budgetStatus(db, policy, brandId, NOW)).reservedUsd).toBe(0);

    const off = createStoreBudget(db, { ...policy, aiEnabled: false }, brandId);
    expect(
      await off.reserve({ step: 'plan', estimateUsd: 0.1, provider: 'anthropic', model: 'm' }),
    ).toEqual({ ok: false, reason: 'ai_disabled', message: 'AI_ENABLED is off' });
  });

  it('carries a real adapter call through reserve and settle', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const model = createAnthropicTextModel({
      model: 'claude-sonnet-5-6',
      apiKey: 'test-key-not-real',
      step: 'plan',
      budget: createStoreBudget(db, policy, brandId),
      price: DEFAULT_PRICES[priceKey('anthropic', 'claude-sonnet-5-6')],
      fetch: async () =>
        new Response(
          JSON.stringify({
            type: 'message',
            model: 'claude-sonnet-5-6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1000, output_tokens: 100 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const result = await model.generate({
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 200,
      deadlineMs: 5000,
    });
    const entries = await db.selectFrom('cost_entries').selectAll().execute();
    expect(entries).toHaveLength(1);
    expect(Number(entries[0]?.cost)).toBeCloseTo(result.costUsd, 6);
    const open = await db
      .selectFrom('budget_reservations')
      .selectAll()
      .where('settled_at', 'is', null)
      .execute();
    expect(open).toEqual([]);
  });
});
