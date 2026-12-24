import { createServer } from 'node:net';
import type { LocalAppOptions } from '../local.js';
import { LOCAL_HOST, startLocalApp } from '../local.js';
import type { StartedDashboard } from './backend.js';

/**
 * The local app started by the MCP server (MCP_DASHBOARD=on-demand, see backend.ts): the same
 * `startLocalApp` as `social-autopilot start`, in this process, its log on stderr (stdout carries
 * the protocol). When PORT is taken by another program, a free port is used instead: the links
 * the tools return carry the address the app really listens on.
 */
export async function startDashboard(
  options: Pick<LocalAppOptions, 'env' | 'secrets'> & { log?: (message: string) => void },
): Promise<StartedDashboard> {
  const log = options.log ?? ((m: string) => console.error(m));
  const env = options.env ?? process.env;
  const start = (port?: number) =>
    startLocalApp({
      env: port ? { ...env, PORT: String(port), APP_URL: undefined } : env,
      secrets: options.secrets,
      log,
      warn: (m) => log(`warning: ${m}`),
      httpLog: false,
    });
  let app;
  try {
    app = await start();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'EADDRINUSE') throw error;
    const port = await freePort();
    log(`port ${env.PORT || 3000} is in use: the dashboard uses ${port}`);
    app = await start(port);
  }
  return { url: app.url, stop: () => app.stop() };
}

/** A port nothing listens on now, as the system picks it. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, LOCAL_HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}
