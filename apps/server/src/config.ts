import { z } from 'zod';
import { costStepSchema } from '@social-autopilot/core';
import type { CostStep } from '@social-autopilot/core';

/** `true`/`false` (also `1`/`0`, `yes`/`no`), any case. `z.coerce.boolean` would read "false" as true. */
const booleanFlag = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(['true', 'false', '1', '0', 'yes', 'no']))
  .transform((value) => value === 'true' || value === '1' || value === 'yes');

/** A comma-separated list of steps, e.g. `plan,draft`. Empty means none. */
const stepList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((step) => step.trim())
      .filter(Boolean),
  )
  .pipe(z.array(costStepSchema))
  .transform((steps) => [...new Set(steps)]);

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  WEEKLY_PLAN_CRON: z.string().default('0 9 * * 1'),
  /** Weekly cap, in US dollars, on AI and paid data calls, per brand. */
  WEEKLY_BUDGET_USD: z.coerce.number().nonnegative().default(5),
  /** Kill switch: `false` refuses every AI and paid data call. Editing and publishing keep working. */
  AI_ENABLED: booleanFlag.default(true),
  /** Per-step kill switches: the steps listed are refused, e.g. `plan,draft`. */
  AI_DISABLED_STEPS: stepList.default([]),
});

export type Config = z.infer<typeof envSchema>;

/** The part of the configuration the budget checks read. */
export interface BudgetPolicy {
  weeklyCapUsd: number;
  aiEnabled: boolean;
  disabledSteps: CostStep[];
}

export function budgetPolicyFrom(config: Config): BudgetPolicy {
  return {
    weeklyCapUsd: config.WEEKLY_BUDGET_USD,
    aiEnabled: config.AI_ENABLED,
    disabledSteps: config.AI_DISABLED_STEPS,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${problems}`);
  }
  return result.data;
}
