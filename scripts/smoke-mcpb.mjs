#!/usr/bin/env node
// The built Claude Desktop extension, run as Claude Desktop runs it: the .mcpb unpacked by the
// official CLI, the command and environment of its manifest (the unset optional settings left
// as their placeholders, as the host leaves them), on a fresh temporary data folder, through an
// MCP client of the SDK. It lists the tools, calls setup_status, then calls request_approval,
// which must start the dashboard: /api/health and the web app must answer at the address the
// app wrote into the data folder. No keys and no keychain: nothing paid can run.
//
//   node scripts/smoke-mcpb.mjs build/mcpb/social-autopilot-<version>-<platform>-<arch>.mcpb
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.error('usage: node scripts/smoke-mcpb.mjs <file.mcpb>');
  process.exit(2);
}

const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
const work = mkdtempSync(join(tmpdir(), 'sa-mcpb-'));
const extension = join(work, 'extension');
const dataDir = join(work, 'data');

function mcpb(args) {
  const cli = process.env.npm_execpath;
  const [command, prefix] =
    cli && /npm-cli\.c?js$/.test(cli) ? [process.execPath, [cli]] : ['npm', []];
  execFileSync(
    command,
    [...prefix, 'exec', '--yes', `--package=${MCPB_CLI}`, '--', 'mcpb', ...args],
    { stdio: 'inherit', shell: command === 'npm' && process.platform === 'win32' },
  );
}

/** The host's substitution (getMcpConfigForManifest in the mcpb repository), for the values set. */
function substitute(value, variables) {
  return value.replace(/\$\{([^}]+)\}/g, (match, name) =>
    Object.hasOwn(variables, name) ? variables[name] : match,
  );
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

let stderr = '';
try {
  mcpb(['unpack', resolve(file), extension]);
  const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
  const config = manifest.server.mcp_config;
  // The person picked a data folder; every other setting is left empty.
  const variables = { __dirname: extension, 'user_config.data_dir': dataDir };
  const env = {
    PATH: process.env.PATH ?? '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
    ...(process.env.APPDATA ? { APPDATA: process.env.APPDATA } : {}),
    ...(process.env.TEMP
      ? { TEMP: process.env.TEMP, TMP: process.env.TMP ?? process.env.TEMP }
      : {}),
    ...Object.fromEntries(
      Object.entries(config.env ?? {}).map(([k, v]) => [k, substitute(v, variables)]),
    ),
    // Never the keychain of the machine the check runs on.
    USE_KEYCHAIN: 'false',
    PORT: String(process.env.SMOKE_PORT ?? 3927),
  };
  expect(config.command === 'node', `unexpected command ${config.command}`);
  const transport = new StdioClientTransport({
    // Claude Desktop runs "node" on the Node.js it ships; here, the one running this script.
    command: process.execPath,
    args: config.args.map((a) => substitute(a, variables)),
    env,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'smoke-mcpb', version: '0.0.0' });
  const started = performance.now();
  await client.connect(transport);
  const info = client.getServerVersion();
  console.log(
    JSON.stringify({
      server: info,
      connectedMs: Math.round(performance.now() - started),
    }),
  );
  expect(info?.version === manifest.version, `server version ${info?.version}`);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const declared = manifest.tools.map((t) => t.name).sort();
  expect(
    JSON.stringify(names) === JSON.stringify(declared),
    `tools ${names} differ from the manifest's ${declared}`,
  );
  console.log(JSON.stringify({ tools: names.length, names }));

  const status = await client.callTool({ name: 'setup_status', arguments: {} });
  expect(!status.isError, `setup_status failed: ${JSON.stringify(status.content)}`);
  const brand = status.structuredContent?.brand;
  expect(brand?.slug === 'example', `setup_status brand ${JSON.stringify(brand)}`);
  console.log(
    JSON.stringify({
      setup_status: {
        brand: brand.slug,
        isExample: brand.isExample,
        next: status.structuredContent?.next ?? null,
      },
    }),
  );

  // request_approval sends a person to the dashboard: the MCP server starts it. The post does
  // not exist, so the tool refuses, from the dashboard's process.
  const approval = await client.callTool({
    name: 'request_approval',
    arguments: { postId: '00000000-0000-4000-8000-000000000000' },
  });
  const refusal = JSON.parse(approval.content?.[0]?.text ?? '{}');
  expect(
    approval.isError && refusal.code === 'not_found',
    `request_approval: ${JSON.stringify(refusal)}`,
  );
  const appInfo = JSON.parse(readFileSync(join(dataDir, 'social-autopilot.app.json'), 'utf8'));
  const health = await fetch(`${appInfo.url}/api/health`);
  const healthBody = await health.json();
  expect(health.status === 200 && healthBody.status === 'ok', `health ${health.status}`);
  const page = await fetch(`${appInfo.url}/`);
  expect(
    page.status === 200 && (await page.text()).includes('<div id="root">'),
    `the web app is not served (${page.status})`,
  );
  console.log(
    JSON.stringify({
      request_approval: refusal.code,
      dashboard: appInfo.url,
      health: healthBody.status,
    }),
  );

  // Closing stdin stops the server, the dashboard with it, and gives the folder back. (The
  // client kills it after 2 s; a lock left by a process that ended does not hold the folder.)
  const lock = join(dataDir, 'social-autopilot.lock');
  const closing = performance.now();
  await client.close();
  for (let i = 0; i < 50 && existsSync(lock); i++) await sleep(100);
  let released = !existsSync(lock);
  if (!released) {
    const pid = Number.parseInt(readFileSync(lock, 'utf8'), 10);
    expect(!isRunning(pid), `the data folder is still held by process ${pid}`);
    released = 'stale lock of an ended process';
  }
  console.log(JSON.stringify({ stoppedMs: Math.round(performance.now() - closing), released }));
  console.log('mcpb smoke test passed');
} catch (error) {
  console.error(
    `mcpb smoke test failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  console.error(`server stderr:\n${stderr}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
