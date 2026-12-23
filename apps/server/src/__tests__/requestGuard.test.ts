import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { requestGuard } from '../requestGuard.js';
import { createRuntime } from '../runtime.js';
import { createApiServer } from '../server.js';
import { describeWithDb, useTestDatabase } from './helpers/db.js';

const getDb = useTestDatabase();
const ROOT = resolve(import.meta.dirname, '../../../..');

describe('requestGuard: the addresses a server answers at', () => {
  it('takes every loopback name for the port, and the configured hosts', () => {
    const guard = requestGuard({
      port: 3000,
      urls: ['https://social.acme.example', 'http://localhost:8080', undefined, 'not a url'],
    });
    expect([...guard.hosts].sort()).toEqual(
      [
        '127.0.0.1:3000',
        'localhost:3000',
        '[::1]:3000',
        '127.0.0.1:8080',
        'localhost:8080',
        '[::1]:8080',
        'social.acme.example',
        'social.acme.example:443',
      ].sort(),
    );
    expect(guard.origins.has('https://social.acme.example')).toBe(true);
    expect(guard.origins.has('http://127.0.0.1:3000')).toBe(true);
    expect(guard.origins.has('http://evil.example')).toBe(false);
  });
});

describeWithDb('the API refuses other hosts and changes from other websites', () => {
  let app: FastifyInstance;
  let webDir: string;
  const OWN = '127.0.0.1:3917';

  // Per test: the tables (the brand among them) are emptied before each one.
  beforeEach(async () => {
    webDir = await mkdtemp(join(tmpdir(), 'sa-guard-web-'));
    await writeFile(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
    const config = loadConfig({
      DATABASE_URL: 'postgres://unused/by-these-tests',
      NODE_ENV: 'production',
      BRAND_KIT_DIR: resolve(ROOT, 'brands/example'),
      MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
      SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
      PORT: '3917',
      APP_URL: `http://${OWN}`,
    });
    const runtime = await createRuntime(config, getDb(), {
      env: {},
      log: () => undefined,
      warn: () => undefined,
    });
    app = createApiServer(config, getDb(), runtime, { web: { dir: webDir }, logger: false });
  });
  afterEach(async () => {
    await app?.close();
    await rm(webDir, { recursive: true, force: true });
  });

  const note = { text: 'We hired a second plumber.', createdBy: 'Dana' };

  it('serves the web app and the API at its own address', async () => {
    for (const host of [OWN, 'localhost:3917', '[::1]:3917']) {
      const page = await app.inject({ method: 'GET', url: '/', headers: { host } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('<title>app</title>');
    }
    const brand = await app.inject({ method: 'GET', url: '/api/brand', headers: { host: OWN } });
    expect(brand.statusCode).toBe(200);
  });

  it('refuses any other Host, on every route (DNS rebinding)', async () => {
    for (const host of [
      'evil.example',
      'evil.example:3917',
      '127.0.0.1:9999',
      '',
      '10.0.0.5:3917',
    ]) {
      for (const url of ['/', '/api/brand', '/api/health', '/api/setup']) {
        const response = await app.inject({ method: 'GET', url, headers: { host } });
        expect(`${host} ${url} ${response.statusCode}`).toBe(`${host} ${url} 403`);
      }
    }
    // No CORS headers, ever: a preflight is never approved.
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/notes',
      headers: {
        host: OWN,
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-social-autopilot-client',
      },
    });
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(preflight.headers['access-control-allow-headers']).toBeUndefined();
  });

  it('refuses a change without the client header (a cross-site form or simple fetch)', async () => {
    const form = await app.inject({
      method: 'POST',
      url: '/api/notes',
      headers: { host: OWN, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'text=x&createdBy=y',
    });
    expect(form.statusCode).toBe(403);
    const plain = await app.inject({
      method: 'POST',
      url: '/api/notes',
      headers: { host: OWN, origin: `http://${OWN}` },
      payload: note,
    });
    expect(plain.statusCode).toBe(403);
    const wrongValue = await app.inject({
      method: 'POST',
      url: '/api/notes',
      headers: { host: OWN, 'x-social-autopilot-client': 'evil' },
      payload: note,
    });
    expect(wrongValue.statusCode).toBe(403);
    expect(await getDb().selectFrom('team_notes').selectAll().execute()).toHaveLength(0);
  });

  it('refuses a change from another origin, even with the header', async () => {
    for (const origin of ['https://evil.example', 'http://127.0.0.1:9999', 'null']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/notes',
        headers: { host: OWN, origin, 'x-social-autopilot-client': 'web' },
        payload: note,
      });
      expect(`${origin} ${response.statusCode}`).toBe(`${origin} 403`);
    }
    expect(await getDb().selectFrom('team_notes').selectAll().execute()).toHaveLength(0);
  });

  it("takes the web app's own requests, and the MCP server's (no Origin)", async () => {
    const web = await app.inject({
      method: 'POST',
      url: '/api/notes',
      headers: { host: OWN, origin: `http://${OWN}`, 'x-social-autopilot-client': 'web' },
      payload: note,
    });
    expect(web.statusCode).toBe(201);
    const fromLocalhost = await app.inject({
      method: 'POST',
      url: '/api/notes',
      headers: {
        host: 'localhost:3917',
        origin: 'http://localhost:3917',
        'x-social-autopilot-client': 'web',
      },
      payload: note,
    });
    expect(fromLocalhost.statusCode).toBe(201);
    const mcp = await app.inject({
      method: 'POST',
      url: '/api/assistant/tools/setup_status',
      headers: { host: OWN, 'x-social-autopilot-client': 'mcp' },
      payload: {},
    });
    expect(mcp.statusCode).toBe(200);
    // The assistant's tools stay for the MCP server only.
    const webToTools = await app.inject({
      method: 'POST',
      url: '/api/assistant/tools/setup_status',
      headers: { host: OWN, origin: `http://${OWN}`, 'x-social-autopilot-client': 'web' },
      payload: {},
    });
    expect(webToTools.statusCode).toBe(403);
  });
});

describeWithDb('behind a configured APP_URL (Docker or a server)', () => {
  it('answers at that host too, and nowhere else', async () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://unused/by-these-tests',
      NODE_ENV: 'production',
      BRAND_KIT_DIR: resolve(ROOT, 'brands/example'),
      MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
      SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
      APP_URL: 'https://social.acme.example',
    });
    const runtime = await createRuntime(config, getDb(), {
      env: {},
      log: () => undefined,
      warn: () => undefined,
    });
    const app = createApiServer(config, getDb(), runtime, { logger: false });
    const ok = await app.inject({
      method: 'POST',
      url: '/notes',
      headers: {
        host: 'social.acme.example',
        origin: 'https://social.acme.example',
        'x-social-autopilot-client': 'web',
      },
      payload: { text: 'From the server.', createdBy: 'Dana' },
    });
    expect(ok.statusCode).toBe(201);
    const health = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { host: '127.0.0.1:3000' },
    });
    expect(health.statusCode).toBe(200);
    const other = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'other.example' },
    });
    expect(other.statusCode).toBe(403);
    await app.close();
  });
});
