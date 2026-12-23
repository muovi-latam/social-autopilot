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

  it('binds to localhost, plans on Thursdays at 09:00 UTC, and checks the time zone', () => {
    const config = loadConfig(base);
    expect(config.HOST).toBe('127.0.0.1');
    expect(config.WEEKLY_PLAN_CRON).toBe('0 9 * * 4');
    expect(config.PLAN_TIMEZONE).toBe('UTC');
    expect(config.MODELS_CONFIG).toBe('models.yaml');
    expect(
      loadConfig({ ...base, PLAN_TIMEZONE: 'America/Argentina/Buenos_Aires' }).PLAN_TIMEZONE,
    ).toBe('America/Argentina/Buenos_Aires');
    expect(() => loadConfig({ ...base, PLAN_TIMEZONE: 'Mars/Olympus' })).toThrow(/PLAN_TIMEZONE/);
  });
});
