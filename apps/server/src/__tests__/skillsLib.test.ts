import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../config.js';
import { HOOKS_FILE, SLOP_FILE, loadLexicons } from '../drafts/lexicons.js';
import { PLATFORMS_FILE } from '../drafts/platformLimits.js';
import { SERVER_SKILL_FILES, SKILLS_LIB_DIR, skillFile } from '../skillsLib.js';

const SERVER_DIR = resolve(import.meta.dirname, '..', '..');

/** The `server` stage of the Dockerfile, as lines. */
function serverStage(): string[] {
  const lines = readFileSync(resolve(REPO_ROOT, 'Dockerfile'), 'utf8').split('\n');
  const start = lines.findIndex((l) => /^FROM \S+ AS server$/.test(l.trim()));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && /^FROM /.test(l.trim()));
  return lines.slice(start, end < 0 ? undefined : end).map((l) => l.trim());
}

describe('the skills/_lib files the server reads', () => {
  it('are the ones the drafter and the quality checks open, and they exist', () => {
    expect([PLATFORMS_FILE, SLOP_FILE, HOOKS_FILE].sort()).toEqual(
      SERVER_SKILL_FILES.map(skillFile).sort(),
    );
    for (const name of SERVER_SKILL_FILES) expect(existsSync(skillFile(name)), name).toBe(true);
    const lexicons = loadLexicons({}, { fresh: true });
    expect(lexicons.phrases.length + lexicons.words.length).toBeGreaterThan(0);
    expect(lexicons.hooks.length).toBeGreaterThan(0);
  });

  it('resolve to the same place from the built dist/ as from src/', () => {
    // REPO_ROOT is three levels above the module directory; tsc writes src/x.ts to dist/x.js,
    // the same depth, so the built server finds /app/skills/_lib in the image.
    const build = JSON.parse(readFileSync(resolve(SERVER_DIR, 'tsconfig.build.json'), 'utf8')) as {
      compilerOptions: { rootDir: string; outDir: string };
    };
    expect(build.compilerOptions).toMatchObject({ rootDir: 'src', outDir: 'dist' });
    const fromDist = resolve(SERVER_DIR, build.compilerOptions.outDir, '..', '..', '..');
    expect(fromDist).toBe(REPO_ROOT);
    expect(relative(REPO_ROOT, SKILLS_LIB_DIR)).toBe('skills/_lib');
  });

  it('are each copied into the server image at that place', () => {
    const stage = serverStage();
    expect(stage).toContain('WORKDIR /app');
    for (const name of SERVER_SKILL_FILES) {
      expect(stage, name).toContain(`COPY skills/_lib/${name} skills/_lib/${name}`);
    }
    // The server image does not start from the repository: nothing else of skills/ is there.
    expect(stage.filter((l) => l.startsWith('COPY skills/'))).toHaveLength(
      SERVER_SKILL_FILES.length,
    );
  });
});
