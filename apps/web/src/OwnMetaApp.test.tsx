import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConnectionTestResponse, ConnectionsResponse } from '@social-autopilot/core';
import { connectionsResponseSchema } from '@social-autopilot/core';
import { META_DOCS, OwnMetaApp, STEPS, firstOpenStep } from './OwnMetaApp';

/** Issue #46, part B: the own-Meta-app setup, one step per screen. Fictional brand and ids. */

const REDIRECT = 'http://localhost:4318/api/connections/meta/callback';
const platforms = ['instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok'] as const;

function view(
  options: { app?: boolean; source?: 'environment' | 'keychain'; connected?: boolean } = {},
): ConnectionsResponse {
  const credential = {
    provider: 'meta' as const,
    method: 'oauth' as const,
    status: 'valid' as const,
    account: {
      pageId: '100000000000001',
      pageName: 'Acme Plumbing',
      igUserId: '17841400000000001',
      igUsername: 'acme.plumbing',
    },
    scopes: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'],
    missingScopes: [],
    expiresAt: null,
    dataAccessExpiresAt: null,
    lastCheckedAt: '2026-12-23T07:00:00.000Z',
    lastSuccessAt: '2026-12-23T07:00:00.000Z',
    lastError: null,
    connectedBy: 'Ana',
    connectedAt: '2026-12-22T10:00:00.000Z',
    catalogAudio: { available: true, expiresAt: '2027-02-20T10:00:00.000Z', reason: null },
  };
  return connectionsResponseSchema.parse({
    brandId: '00000000-0000-4000-8000-000000000001',
    publishingEnabled: false,
    disabledPlatforms: [],
    brandPaused: false,
    setup: {
      encryptionKey: true,
      metaApp: options.app ?? false,
      publicMedia: false,
      missing: ['PUBLIC_BASE_URL', ...(options.app ? [] : ['META_APP_ID', 'META_APP_SECRET'])],
      metaAppId: options.app ? '900000000000001' : null,
      metaAppSource: options.app ? (options.source ?? 'keychain') : null,
      canSaveMetaApp: options.source !== 'environment',
      cannotSaveReason:
        options.source === 'environment'
          ? 'META_APP_ID or META_APP_SECRET is set in the environment, which always wins; change it there.'
          : null,
      redirectUri: REDIRECT,
      localRedirect: true,
    },
    connections: platforms.map((platform) => ({
      platform,
      mode: 'manual',
      apiAvailable: platform === 'instagram' || platform === 'facebook',
      paused: false,
      pausedBy: null,
      health: options.connected && platform === 'instagram' ? 'healthy' : 'not_connected',
      warnings: [],
      credential:
        options.connected && (platform === 'instagram' || platform === 'facebook')
          ? credential
          : null,
    })),
    issueUrl: 'https://github.com/muovi-latam/social-autopilot/issues/23',
  });
}

const render = (
  data: ConnectionsResponse,
  step: number,
  test: ConnectionTestResponse | null = null,
) =>
  renderToStaticMarkup(
    <OwnMetaApp
      data={data}
      busy={false}
      act={async () => undefined}
      session={null}
      onSessionDone={() => undefined}
      initialStep={step}
      initialTest={test}
    />,
  );

describe('Post automatically with your own Meta app', () => {
  it('opens on the first step not done yet', () => {
    expect(firstOpenStep(view(), false)).toBe(0);
    expect(firstOpenStep(view({ app: true }), false)).toBe(4);
    expect(firstOpenStep(view({ app: true, connected: true }), false)).toBe(5);
    expect(firstOpenStep(view({ app: true, connected: true }), true)).toBe(4);
  });

  it('shows one step per screen, each linking to Meta’s own documentation', () => {
    const links: Record<number, string[]> = {
      0: [META_DOCS.igRequirements],
      1: [META_DOCS.createApp, META_DOCS.appTypes, META_DOCS.accessLevels],
      2: [META_DOCS.manualFlow, META_DOCS.httpsLogin, META_DOCS.appModes],
      3: [META_DOCS.appTokens],
      5: [META_DOCS.publishing],
    };
    for (const [index, title] of STEPS.entries()) {
      const html = render(view(), index);
      expect(html).toContain(`Step ${index + 1} of ${STEPS.length}: ${title.replace('’', '’')}`);
      for (const other of STEPS.filter((_, i) => i !== index)) {
        expect(html).not.toContain(`Step ${STEPS.indexOf(other) + 1} of`);
      }
      for (const href of links[index] ?? []) expect(html).toContain(`href="${href}"`);
    }
  });

  it('names no menu of Meta’s dashboard: “the app type for business use”, not a guessed label', () => {
    const html = render(view(), 1);
    expect(html).toContain('choose the app type for business use');
    expect(html).toContain('You do not need App Review');
  });

  it('shows the exact redirect address and why the app stays in development mode', () => {
    const html = render(view(), 2);
    expect(html).toContain(
      `<code class="rounded bg-slate-100 px-2 py-1 break-all">${REDIRECT}</code>`,
    );
    expect(html).toContain('Keep the app in development mode');
    expect(html).toContain('only while the app is in development mode');
  });

  it('asks for the secret in a password field, and says where it is kept', () => {
    const html = render(view(), 3);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*autoComplete="off"/);
    expect(html).toContain('system keychain');
    const env = render(view({ app: true, source: 'environment' }), 3);
    expect(env).toContain('(from the environment)');
    expect(env).toContain('set in the environment, which always wins');
    expect(env).not.toContain('type="password"');
  });

  it('says what it is connected to, offers a reconnect, and shows the read-only test results', () => {
    const connected = view({ app: true, connected: true });
    const html = render(connected, 4);
    expect(html).toContain('Connected to <strong>Acme Plumbing</strong>');
    expect(html).toContain('<strong>@acme.plumbing</strong>');
    expect(html).toContain('Reconnect with Facebook');
    const tested = render(connected, 5, {
      ok: false,
      checkedAt: '2026-12-23T08:00:00.000Z',
      checks: [
        {
          id: 'permissions',
          label: 'Permissions',
          ok: false,
          detail: 'Missing: pages_manage_posts. Reconnect.',
        },
        {
          id: 'publishing_limit',
          label: 'Daily posting limit',
          ok: true,
          detail: 'Meta allows this account 50 API posts every 24 hours; 2 used so far.',
        },
      ],
    });
    expect(tested).toContain('Problem: Permissions.');
    expect(tested).toContain('<strong>reconnect</strong> (step 5)');
    expect(tested).toContain('PUBLISHING_ENABLED');
    expect(tested).toContain('Nothing is created or published.');
  });
});
