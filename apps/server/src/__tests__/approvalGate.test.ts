import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, envSchema } from '../config.js';

/**
 * The approval gate cannot be turned off (issue #11): no environment variable, config key or
 * brand-kit field bypasses the blocking checks, the latest-version rule or the scheduling rule.
 * This test reads the configuration surfaces the server parses and fails if one appears.
 */

const BYPASS =
  /(skip|bypass|disable|ignore|allow|force)[_-]?(approv|gate|check|block|review)|(approv|gate|block)[a-z_]*[_-]?(off|disabled|optional|skip|bypass)|auto[_-]?approv|unsafe/i;

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, ext) : ext.test(name) ? [path] : [];
  });
}

describe('no bypass of the approval gate', () => {
  it('has no environment variable that could switch it off', () => {
    const keys = Object.keys(envSchema.shape);
    expect(keys.length).toBeGreaterThan(10);
    expect(keys.filter((k) => BYPASS.test(k))).toEqual([]);
    // Nothing named after approvals at all: the gate has no knobs.
    expect(keys.filter((k) => /APPROV|GATE|BLOCKING/.test(k))).toEqual([]);
  });

  it('reads no such variable anywhere in the server code', () => {
    const sources = files(resolve(REPO_ROOT, 'apps/server/src'), /\.ts$/);
    expect(sources.length).toBeGreaterThan(20);
    const envReads = sources.flatMap((path) =>
      [
        ...readFileSync(path, 'utf8').matchAll(
          /\b(?:process\.env|env)\s*(?:\.|\[\s*['"])([A-Z][A-Z0-9_]+)/g,
        ),
      ].map((m) => m[1] ?? ''),
    );
    expect(envReads.length).toBeGreaterThan(0);
    expect(envReads.filter((name) => BYPASS.test(name) || /APPROV|GATE/.test(name))).toEqual([]);
  });

  it('has no brand-kit or models config key that could switch it off', () => {
    const configFiles = [
      ...files(resolve(REPO_ROOT, 'packages/core/src/brandKit'), /\.ts$/),
      ...files(resolve(REPO_ROOT, 'brands/example'), /\.ya?ml$/),
      resolve(REPO_ROOT, 'models.example.yaml'),
    ];
    for (const path of configFiles) {
      const keys = [...readFileSync(path, 'utf8').matchAll(/^\s*([a-z_][a-z0-9_]*)\s*:/gim)].map(
        (m) => m[1] ?? '',
      );
      expect(
        keys.filter((k) => BYPASS.test(k)),
        path,
      ).toEqual([]);
    }
  });

  it('the database trigger refuses approvals unconditionally (no setting is read)', () => {
    const migration = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/db/migrations/0007_calendar_checks.ts'),
      'utf8',
    );
    expect(migration).toMatch(/create trigger approvals_require_clear_checks/);
    expect(migration).not.toMatch(/current_setting|session_replication_role/);
  });
});
