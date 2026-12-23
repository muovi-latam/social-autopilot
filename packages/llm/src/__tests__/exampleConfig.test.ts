import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { createModels, createStepModels, parseModelsConfig } from '../config.js';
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

  it('every commented media example is a valid, priced step', async () => {
    const text = await readFile(EXAMPLE, 'utf8');
    const base = await loadModelsConfig(EXAMPLE);
    // The commented `prices:` block at the end, uncommented.
    const pricesBlock = text.slice(text.indexOf('# prices:'));
    const prices = (parse(uncomment(pricesBlock)) as { prices: Record<string, unknown> }).prices;
    const blocks = [...text.matchAll(/ {2}# example: (\S+)\n((?: {2}#.*\n)+)/g)];
    expect(blocks.map((b) => b[1])).toEqual([
      'openai-image',
      'fal-image',
      'replicate-image',
      'none-image',
      'google-video',
      'runway-video',
      'fal-video',
      'replicate-video',
      'elevenlabs-voice',
      'google-voice',
      'http-image',
    ]);
    const env = {
      ANTHROPIC_API_KEY: 'p',
      GEMINI_API_KEY: 'p',
      OPENAI_API_KEY: 'p',
      FAL_KEY: 'p',
      REPLICATE_API_TOKEN: 'p',
      RUNWAYML_API_SECRET: 'p',
      ELEVENLABS_API_KEY: 'p',
      EXAMPLE_RENDER_KEY: 'p',
    };
    for (const [, name, body] of blocks) {
      const step = parse(uncomment(body ?? '').replace(/^ {2}/gm, '')) as Record<string, unknown>;
      const config = parseModelsConfig({ steps: { ...base.steps, ...step }, prices });
      const { problems } = createStepModels(config, { budget: recordingBudget().budget, env });
      expect(problems, name).toEqual({});
    }
  });
});

function uncomment(block: string): string {
  return block
    .split('\n')
    .filter((line) => /^\s*# /.test(line))
    .map((line) => line.replace(/^(\s*)# /, '$1'))
    .join('\n');
}
