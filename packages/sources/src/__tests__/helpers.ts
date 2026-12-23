import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

/**
 * Fake credentials in each documented format, assembled at run time so no
 * token-shaped literal sits in the repository (and no push-protection scanner
 * mistakes a fixture for a leak). None of these is, or was, a real credential.
 */
const filler = (seed: string, length: number): string => seed.repeat(length).slice(0, length);
export const fakeTokens = {
  github: ['gh', 'p_', filler('a1B2c3D4e5', 36)].join(''),
  githubPat: ['github', '_pat_', filler('11AB22cd33', 60)].join(''),
  awsKeyId: ['AK', 'IA', filler('Z7Q4X9W2', 16)].join(''),
  google: ['AI', 'za', filler('Sy0-Fake_Key9', 35)].join(''),
  stripe: ['sk', '_live_', filler('4eC39HqLyjWDarjtT1zdp7dc', 24)].join(''),
  slack: ['xo', 'xb-', '000000000000-000000000000-', filler('fakeSlack0', 24)].join(''),
  jwt: [
    'ey',
    'JhbGciOiJIUzI1NiJ9',
    '.ey',
    'JzdWIiOiJmaWN0aW9uYWwifQ',
    '.',
    filler('s1gN4tur3', 43),
  ].join(''),
  privateKey: [
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\n',
    filler('MIIEfakeKEYbody0', 64),
    '\n-----END ',
    'RSA PRIVATE KEY-----',
  ].join(''),
  generic: filler('q8Zt3mV9xL2pR7', 32),
};

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
}

type Route = (url: URL) => Response | undefined;

/** A fetch stub that answers from routes and records every request. Never hits the network. */
export function stubFetch(routes: Route[]): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requests.push({
      url: url.toString(),
      headers: { ...(init?.headers as Record<string, string>) },
    });
    for (const route of routes) {
      const response = route(url);
      if (response) return response;
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: fetchStub as typeof fetch, requests };
}

export const json = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export const noSleep = async (_ms: number): Promise<void> => {};
