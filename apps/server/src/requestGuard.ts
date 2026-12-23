import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * The API's guard against other websites (issue #45). The app has no login yet and listens on
 * this computer, so it must not answer a page the person happens to visit:
 *
 * - **DNS rebinding.** A page on `evil.example` can make its name point at 127.0.0.1 and then
 *   read the app as "same origin". Its requests still carry `Host: evil.example`, so any
 *   request whose Host is not one of the app's own addresses is refused (403), on every route.
 * - **Cross-site requests (CSRF).** A page can send a form or a simple `fetch` to
 *   127.0.0.1 without reading the answer. Every request that changes something (not GET or
 *   HEAD) must carry `x-social-autopilot-client` (the web app sends `web`, the MCP server
 *   `mcp`) and, when the browser sends an Origin, the app's own. A page on another origin
 *   cannot add that header without a CORS preflight, and the server approves none: it sends
 *   no CORS headers at all.
 *
 * Programs running as the same user on this computer are not kept out: they can send any
 * header. That is the same trust as the data folder itself.
 */

export const CLIENT_HEADER = 'x-social-autopilot-client';
export const CLIENT_VALUES = ['web', 'mcp'] as const;

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const isLoopbackName = (hostname: string) =>
  LOOPBACK_NAMES.includes(hostname) || hostname === '::1';

export interface RequestGuardOptions {
  /** The port the server listens on: every loopback name with it is the app's own. */
  port: number;
  /**
   * The addresses people and platforms reach this server at (APP_URL, PUBLIC_BASE_URL, the
   * OAuth redirect): their host is allowed, and their origin may send changes.
   */
  urls: readonly (string | undefined)[];
}

export interface RequestGuard {
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
}

const defaultPort = (protocol: string) => (protocol === 'https:' ? '443' : '80');

/** `host[:port]` as browsers send it in Host: the port left out when it is the default. */
function hostsOf(url: URL): string[] {
  const port = url.port || defaultPort(url.protocol);
  const names = isLoopbackName(url.hostname) ? LOOPBACK_NAMES : [url.hostname.toLowerCase()];
  return names.flatMap((name) =>
    port === defaultPort(url.protocol) ? [name, `${name}:${port}`] : [`${name}:${port}`],
  );
}

export function requestGuard(options: RequestGuardOptions): RequestGuard {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  const add = (url: URL) => {
    for (const host of hostsOf(url)) {
      hosts.add(host);
      origins.add(`${url.protocol}//${host}`);
    }
  };
  add(new URL(`http://127.0.0.1:${options.port}`));
  for (const raw of options.urls) {
    if (!raw) continue;
    try {
      add(new URL(raw));
    } catch {
      // An address that does not parse adds nothing; config.ts reports it.
    }
  }
  // The default port is never part of an origin.
  for (const origin of [...origins]) {
    const url = new URL(origin);
    if (url.port === '' || url.port === defaultPort(url.protocol)) {
      origins.add(`${url.protocol}//${url.hostname}`);
    }
  }
  return { hosts, origins };
}

const refuse = (reply: FastifyReply, error: string) =>
  reply.code(403).header('cache-control', 'no-store').send({ error, code: 'forbidden' });

/** Whether a request may go on; refuses it (403) otherwise. */
export function checkRequest(
  guard: RequestGuard,
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const host = (request.headers.host ?? '').trim().toLowerCase();
  if (!guard.hosts.has(host)) {
    refuse(reply, 'this server only answers at its own address');
    return false;
  }
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  const origin = request.headers.origin;
  if (origin !== undefined && !guard.origins.has(origin.trim().toLowerCase())) {
    refuse(reply, 'requests from other websites are refused');
    return false;
  }
  const client = request.headers[CLIENT_HEADER];
  if (typeof client !== 'string' || !(CLIENT_VALUES as readonly string[]).includes(client)) {
    refuse(reply, `changes need the ${CLIENT_HEADER} header`);
    return false;
  }
  return true;
}

/** Runs the guard before every route of the server, the web app's files included. */
export function registerRequestGuard(app: FastifyInstance, guard: RequestGuard): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!checkRequest(guard, request, reply)) return reply;
  });
}
