import { describe, expect, it } from 'vitest';
import { ModelConfigError } from '../errors.js';
import { createModels, createStepModels, parseModelsConfig } from '../config.js';
import { recordingBudget, need, scriptedFetch } from './helpers.js';

const base = {
  steps: {
    plan: { provider: 'anthropic', model: 'claude-sonnet-5-6', apiKeyEnv: 'ANTHROPIC_API_KEY' },
    draft: { provider: 'anthropic', model: 'claude-haiku-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY' },
    check: { provider: 'google', model: 'gemini-3.1-flash-lite', apiKeyEnv: 'GEMINI_API_KEY' },
    image: { provider: 'google', model: 'gemini-nano-banana-3', apiKeyEnv: 'GEMINI_API_KEY' },
  },
};
const env = { ANTHROPIC_API_KEY: 'a-key', GEMINI_API_KEY: 'g-key' };

describe('models config', () => {
  it('routes each step to its provider and model, with the key from the env', async () => {
    const { budget } = recordingBudget();
    const { fetch, requests } = scriptedFetch({
      status: 200,
      body: {
        type: 'message',
        model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    const models = createModels(parseModelsConfig(base), { budget, env, fetch });
    expect(models.plan).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-6' });
    expect(models.check).toMatchObject({ provider: 'google', model: 'gemini-3.1-flash-lite' });
    expect(models.image).toMatchObject({ provider: 'google', model: 'gemini-nano-banana-3' });
    await models.draft.generate({
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 10,
      deadlineMs: 1000,
    });
    expect(need(requests[0]).headers['x-api-key']).toBe('a-key');
    expect(need(requests[0]).body.model).toBe('claude-haiku-5-5');
  });

  it('refuses API keys written into the config file', () => {
    const withKey = structuredClone(base) as Record<string, unknown> & typeof base;
    (withKey.steps.plan as Record<string, unknown>).apiKey = 'sk-should-not-be-here';
    expect(() => parseModelsConfig(withKey)).toThrow(/steps\.plan\.apiKey.*apiKeyEnv/);
  });

  it('names the missing environment variable, never a value', () => {
    const { budget } = recordingBudget();
    const run = () =>
      createModels(parseModelsConfig(base), { budget, env: { ANTHROPIC_API_KEY: 'a-key' } });
    expect(run).toThrow(ModelConfigError);
    expect(run).toThrow(/GEMINI_API_KEY is not set/);
  });

  it('builds step by step: a missing key fails only the steps that need it', () => {
    const { budget } = recordingBudget();
    const { models, problems } = createStepModels(parseModelsConfig(base), {
      budget,
      env: { ANTHROPIC_API_KEY: 'a-key' },
    });
    expect(models.plan).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-6' });
    expect(models.draft).toBeDefined();
    expect(models.check).toBeUndefined();
    expect(models.image).toBeUndefined();
    expect(problems).toEqual({
      check: ['environment variable GEMINI_API_KEY is not set'],
      image: ['environment variable GEMINI_API_KEY is not set'],
    });
  });

  it('refuses at startup a paid step whose model has no price, and accepts a config price', () => {
    const { budget } = recordingBudget();
    const local = {
      ...base,
      steps: {
        ...base.steps,
        draft: {
          provider: 'openai-compatible',
          model: 'llama3.3',
          baseURL: 'http://localhost:11434/v1',
        },
      },
    };
    expect(() => createModels(parseModelsConfig(local), { budget, env })).toThrow(
      /openai-compatible\/llama3\.3 has no tokens price/,
    );
    const priced = {
      ...local,
      prices: {
        'openai-compatible/llama3.3': {
          kind: 'tokens',
          inputPerMTok: 0,
          outputPerMTok: 0,
          source: 'local model',
          checked: '2026-12-23',
        },
      },
    };
    expect(createModels(parseModelsConfig(priced), { budget, env }).draft.model).toBe('llama3.3');
  });

  it('requires apiKeyEnv for hosted providers and refuses a provider a step does not support', () => {
    const noKey = structuredClone(base);
    delete (noKey.steps.plan as Partial<typeof noKey.steps.plan>).apiKeyEnv;
    expect(() => parseModelsConfig(noKey)).toThrow(/steps\.plan\.apiKeyEnv/);

    const { budget } = recordingBudget();
    const wrongImage = {
      ...base,
      steps: {
        ...base.steps,
        image: {
          provider: 'anthropic',
          model: 'claude-sonnet-5-6',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
        },
      },
    };
    expect(() => createModels(parseModelsConfig(wrongImage), { budget, env })).toThrow(
      /steps\.image\.provider/,
    );
  });

  it('refuses a voice model with no speech price, naming the step', () => {
    const { budget } = recordingBudget();
    const config = {
      ...base,
      steps: {
        ...base.steps,
        voice: { provider: 'google', model: 'gemini-tts', apiKeyEnv: 'GEMINI_API_KEY' },
      },
    };
    const { models, problems } = createStepModels(parseModelsConfig(config), { budget, env });
    expect(models.voice).toBeUndefined();
    expect(problems.voice).toEqual([
      'google/gemini-tts has no speech price, so its cost would be unknown; add it under prices (0 for a local model)',
    ]);
  });
});
