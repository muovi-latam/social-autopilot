import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createModels } from '../config.js';
import { loadModelsConfig } from '../node.js';
import { recordingBudget } from './helpers.js';

const EXAMPLE = fileURLToPath(new URL('../../../../models.example.yaml', import.meta.url));

describe('models.example.yaml', () => {
  it('is a valid config whose models are all priced', async () => {
    const config = await loadModelsConfig(EXAMPLE);
    const { budget } = recordingBudget();
    const models = createModels(config, {
      budget,
      env: { ANTHROPIC_API_KEY: 'placeholder', GEMINI_API_KEY: 'placeholder' },
    });
    expect(Object.keys(models).sort()).toEqual(['check', 'draft', 'image', 'plan']);
  });
});
