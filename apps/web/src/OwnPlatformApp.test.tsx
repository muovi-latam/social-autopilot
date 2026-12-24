import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConnectionsResponse, OwnAppProvider } from '@social-autopilot/core';
import { connectionsResponseSchema } from '@social-autopilot/core';
import { OWN_APP_DOCS, OWN_APP_STEPS, OwnPlatformApp, firstOwnAppStep } from './OwnPlatformApp';

/** Issue #46, part C: the own YouTube, LinkedIn and X apps' setup. Fictional brand and ids. */

const PORT = 4318;
const redirect = (p: OwnAppProvider) =>
  `http://127.0.0.1:${PORT}/api/connections/apps/${p}/callback`;
const platforms = ['instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok'] as const;
const PLATFORM = { google: 'youtube', linkedin: 'linkedin', x: 'x' } as const;

function view(
  provider: OwnAppProvider,
  options: { app?: boolean; connected?: boolean; warnings?: string[] } = {},
): ConnectionsResponse {
  return connectionsResponseSchema.parse({
    brandId: '00000000-0000-4000-8000-000000000001',
    publishingEnabled: false,
    disabledPlatforms: [],
    brandPaused: false,
    setup: {
      encryptionKey: true,
      metaApp: false,
      publicMedia: false,
      missing: ['PUBLIC_BASE_URL', 'META_APP_ID', 'META_APP_SECRET'],
      metaAppId: null,
      metaAppSource: null,
      canSaveMetaApp: true,
      cannotSaveReason: null,
      redirectUri: 'http://localhost:4318/api/connections/meta/callback',
      localRedirect: true,
    },
    ownApps: (['google', 'linkedin', 'x'] as const).map((p) => ({
      provider: p,
      platform: PLATFORM[p],
      clientId: options.app && p === provider ? 'fake-client-id-0001' : null,
      hasClientSecret: Boolean(options.app && p === provider),
      source: options.app && p === provider ? 'keychain' : null,
      canSave: true,
      cannotSaveReason: null,
      redirectUri: redirect(p),
      localRedirect: true,
      missing: options.app && p === provider ? [] : [`${p.toUpperCase()}_CLIENT_ID`],
      checked: Boolean(options.app && p === provider),
    })),
    connections: platforms.map((platform) => {
      const mine = platform === PLATFORM[provider] && options.connected;
      return {
        platform,
        mode: 'manual',
        apiAvailable: platform !== 'tiktok',
        paused: false,
        pausedBy: null,
        health: mine ? (options.warnings?.length ? 'expiring' : 'healthy') : 'not_connected',
        warnings: mine ? (options.warnings ?? []) : [],
        credential: mine
          ? {
              provider,
              method: 'oauth',
              status: 'valid',
              account: null,
              profile: { id: 'fake-1', name: 'Acme Plumbing', handle: 'acmeplumbing' },
              refreshable: provider !== 'linkedin',
              scopes: [],
              missingScopes: [],
              expiresAt: provider === 'linkedin' ? '2027-02-20T10:00:00.000Z' : null,
              dataAccessExpiresAt: null,
              lastCheckedAt: '2026-12-23T07:00:00.000Z',
              lastSuccessAt: null,
              lastError: null,
              connectedBy: 'Ana',
              connectedAt: '2026-12-22T10:00:00.000Z',
              catalogAudio: { available: false, expiresAt: null, reason: null },
            }
          : null,
      };
    }),
    issueUrl: 'https://github.com/muovi-latam/social-autopilot/issues/23',
  });
}

const render = (provider: OwnAppProvider, data: ConnectionsResponse, step: number) =>
  renderToStaticMarkup(
    <OwnPlatformApp
      provider={provider}
      data={data}
      busy={false}
      act={async () => undefined}
      initialStep={step}
    />,
  );

describe('Post automatically with your own YouTube, LinkedIn or X app', () => {
  it('opens on the first step not done yet', () => {
    expect(firstOwnAppStep(view('x'), 'x')).toBe(0);
    expect(firstOwnAppStep(view('x', { app: true }), 'x')).toBe(4);
    expect(firstOwnAppStep(view('x', { app: true, connected: true }), 'x')).toBe(5);
  });

  it('shows one step per screen and links each platform’s own documentation', () => {
    const links: Record<OwnAppProvider, Record<number, string[]>> = {
      google: {
        1: [
          OWN_APP_DOCS.google.nativeApp,
          OWN_APP_DOCS.google.expiration,
          OWN_APP_DOCS.google.audience,
        ],
        2: [OWN_APP_DOCS.google.nativeApp],
      },
      linkedin: {
        0: [OWN_APP_DOCS.linkedin.companyPages],
        1: [
          OWN_APP_DOCS.linkedin.signIn,
          OWN_APP_DOCS.linkedin.share,
          OWN_APP_DOCS.linkedin.authFlow,
        ],
        2: [OWN_APP_DOCS.linkedin.authFlow],
      },
      x: {
        0: [OWN_APP_DOCS.x.pricing],
        1: [OWN_APP_DOCS.x.apps, OWN_APP_DOCS.x.oauth],
        2: [OWN_APP_DOCS.x.apps],
      },
    };
    for (const provider of ['google', 'linkedin', 'x'] as const) {
      for (const [index, title] of OWN_APP_STEPS.entries()) {
        const html = render(provider, view(provider), index);
        expect(html).toContain(`Step ${index + 1} of ${OWN_APP_STEPS.length}: ${title}`);
        for (const href of links[provider][index] ?? []) expect(html).toContain(`href="${href}"`);
      }
    }
  });

  it('shows the exact redirect address with a copy button', () => {
    for (const provider of ['google', 'linkedin', 'x'] as const) {
      const html = render(provider, view(provider), 2);
      expect(html).toContain(`>${redirect(provider)}</code>`);
      expect(html).toContain('>Copy</button>');
    }
    expect(render('x', view('x'), 2)).toContain('use http://127.0.0.1 (not localhost)');
    expect(render('linkedin', view('linkedin'), 2)).toContain('Not confirmed');
  });

  it('states the verified facts: X’s price, Google’s 7 days, LinkedIn’s personal profile only', () => {
    expect(render('x', view('x'), 0)).toContain('$0.015 per post, $0.20 per post with a link');
    expect(render('google', view('google'), 1)).toContain('expire after 7 days');
    expect(render('google', view('google'), 1)).toContain('no longer forced private');
    expect(render('linkedin', view('linkedin'), 0)).toContain('Company pages stay manual');
  });

  it('asks for the secret in a password field and never shows it back', () => {
    const html = render('linkedin', view('linkedin', { app: true }), 3);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*autoComplete="off"/);
    expect(html).toContain(
      'Saved: client ID <strong class="break-all">fake-client-id-0001</strong> with its secret',
    );
    expect(html).toContain('system keychain');
  });

  it('shows the connected account, its warnings, and reconnect and disconnect', () => {
    const html = render(
      'linkedin',
      view('linkedin', {
        app: true,
        connected: true,
        warnings: ['The LinkedIn login expires in 10 days, on 2027-02-20'],
      }),
      4,
    );
    expect(html).toContain('Connected to <strong>Acme Plumbing</strong>');
    expect(html).toContain('expires in 10 days');
    expect(html).toContain('Reconnect with LinkedIn');
    expect(html).toContain('Disconnect');
    expect(html).toContain('cannot be renewed by the tool: it expires on 2027-02-20');
    const x = render('x', view('x', { app: true, connected: true }), 4);
    expect(x).toContain('renews the access token by itself');
  });
});
