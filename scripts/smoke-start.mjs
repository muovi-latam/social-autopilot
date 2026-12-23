#!/usr/bin/env node
// Starts `social-autopilot start` on a fresh temporary data folder, checks that /api/health and
// the web app answer, stops it, then does the same on the now existing folder. Prints the time
// to the first healthy answer and the memory of the process at idle. Used by CI on Linux, macOS
// and Windows. No model keys are passed: nothing paid can run.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = join(import.meta.dirname, '..');
const bin = join(root, 'apps', 'server', 'bin', 'social-autopilot.js');
const dataDir = mkdtempSync(join(tmpdir(), 'sa-smoke-'));
const port = Number(process.env.SMOKE_PORT ?? 3917);
const base = `http://127.0.0.1:${port}`;

/** Only what the app needs: no API keys or DATABASE_URL from this shell reach it. */
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  DATA_DIR: dataDir,
  PORT: String(port),
  NODE_ENV: 'development',
  // Never the keychain of the machine the check runs on.
  USE_KEYCHAIN: 'false',
};

async function memoryOf(pid) {
  // Resident memory as the system reports it (not measured on Windows).
  if (process.platform === 'win32') return null;
  const ps = spawn('ps', ['-o', 'rss=', '-p', String(pid)]);
  let out = '';
  for await (const chunk of ps.stdout) out += chunk;
  const kb = Number.parseInt(out.trim(), 10);
  return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
}

async function run(label) {
  const started = performance.now();
  const child = spawn(process.execPath, [bin, 'start'], { cwd: root, env, stdio: 'pipe' });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  let healthyMs = null;
  try {
    for (let i = 0; i < 600 && healthyMs === null; i++) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(`${base}/api/health`);
        const body = await response.json();
        if (response.status === 200 && body.status === 'ok')
          healthyMs = performance.now() - started;
      } catch {
        await sleep(100);
      }
    }
    if (healthyMs === null) throw new Error(`${label}: /api/health never answered ok\n${output}`);
    const page = await fetch(`${base}/`);
    const html = await page.text();
    if (page.status !== 200 || !html.includes('<div id="root">')) {
      throw new Error(`${label}: the web app is not served at / (${page.status})`);
    }
    await sleep(3000);
    const idleMb = await memoryOf(child.pid);
    console.log(
      JSON.stringify({ run: label, healthyMs: Math.round(healthyMs), idleRssMb: idleMb }),
    );
  } finally {
    child.kill('SIGINT');
    if ((await Promise.race([exited, sleep(30_000).then(() => 'timeout')])) === 'timeout') {
      child.kill('SIGKILL');
      console.error(`${label}: did not stop within 30 s\n${output}`);
      process.exitCode = 1;
    }
  }
}

try {
  await run('fresh data folder');
  await run('existing data folder');
  if (!process.exitCode) console.log('smoke test passed');
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
