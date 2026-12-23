import { describe, expect, it } from 'vitest';
import { budgetPolicyFrom, loadConfig } from '../config.js';

const base = { DATABASE_URL: 'postgres://localhost/example' };

describe('config', () => {
  it('defaults to a 5 USD weekly budget with AI on and no step switched off', () => {
    expect(budgetPolicyFrom(loadConfig(base))).toEqual({
      weeklyCapUsd: 5,
      aiEnabled: true,
      disabledSteps: [],
    });
  });

  it('reads the cap, the kill switch and the per-step switches', () => {
    const config = loadConfig({
      ...base,
      WEEKLY_BUDGET_USD: '12.5',
      AI_ENABLED: 'false',
      AI_DISABLED_STEPS: ' plan, draft ,plan',
    });
    expect(budgetPolicyFrom(config)).toEqual({
      weeklyCapUsd: 12.5,
      aiEnabled: false,
      disabledSteps: ['plan', 'draft'],
    });
    expect(loadConfig({ ...base, AI_ENABLED: 'TRUE' }).AI_ENABLED).toBe(true);
    expect(loadConfig({ ...base, AI_ENABLED: '0' }).AI_ENABLED).toBe(false);
  });

  it('refuses values it cannot read', () => {
    expect(() => loadConfig({ ...base, AI_ENABLED: 'maybe' })).toThrow(/AI_ENABLED/);
    expect(() => loadConfig({ ...base, AI_DISABLED_STEPS: 'plan,dream' })).toThrow(
      /AI_DISABLED_STEPS/,
    );
    expect(() => loadConfig({ ...base, WEEKLY_BUDGET_USD: '-1' })).toThrow(/WEEKLY_BUDGET_USD/);
  });
});
