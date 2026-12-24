import { useCallback, useEffect, useId, useState } from 'react';
import type { Connection, ConnectionsResponse, OauthSessionResponse } from '@social-autopilot/core';
import { fetchConnections, fetchMetaSession, setConnectionMode, setPublishingPause } from './api';
import { OwnMetaApp } from './OwnMetaApp';
import { OWN_APP_DOCS, OwnPlatformApp } from './OwnPlatformApp';
import { OWN_APP_PROVIDERS, X_POST_PRICES } from '@social-autopilot/core';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const PLATFORM_NAME: Record<Connection['platform'], string> = {
  instagram: 'Instagram',
  facebook: 'Facebook Page',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  x: 'X',
};

const HEALTH_STYLE: Record<Connection['health'], string> = {
  not_connected: 'bg-slate-100 text-slate-700',
  healthy: 'bg-emerald-100 text-emerald-900',
  expiring: 'bg-amber-100 text-amber-900',
  unhealthy: 'bg-red-100 text-red-900',
};
const HEALTH_LABEL: Record<Connection['health'], string> = {
  not_connected: 'Not connected',
  healthy: 'Healthy',
  expiring: 'Expiring soon',
  unhealthy: 'Needs attention',
};

const PROVIDER_LOGIN = { google: 'Google', linkedin: 'LinkedIn', x: 'X' } as const;

/**
 * `#/connections?oauth=<id>` or `?oauthError=<message>`, after Facebook Login; or
 * `?app=<google|linkedin|x>&connected=<name>` or `&appError=<message>` after an own app's login.
 */
function oauthReturn(): {
  session: string | null;
  error: string | null;
  app: keyof typeof PROVIDER_LOGIN | null;
  connected: string | null;
  appError: string | null;
} {
  const query = window.location.hash.split('?')[1] ?? '';
  const params = new URLSearchParams(query);
  const app = params.get('app');
  return {
    session: params.get('oauth'),
    error: params.get('oauthError'),
    app: app === 'google' || app === 'linkedin' || app === 'x' ? app : null,
    connected: params.get('connected'),
    appError: params.get('appError'),
  };
}

/** Why a platform stays manual, from the verified facts of issue #46. */
const MANUAL_REASON: Partial<Record<Connection['platform'], { text: string; href: string }>> = {
  tiktok: {
    text: 'TikTok shows posts from apps it has not audited only privately, so TikTok stays manual.',
    href: OWN_APP_DOCS.tiktok,
  },
};

function ManualOnly({ reason }: { reason: { text: string; href: string } | undefined }) {
  if (!reason) return null;
  return (
    <p className="text-slate-600">
      Manual only: {reason.text} (
      <a className="underline" href={reason.href} target="_blank" rel="noreferrer">
        TikTok’s documentation
      </a>
      ).
    </p>
  );
}

/**
 * Connections (issue #23): for each platform, whether posts go out by hand (the default) or
 * through the platform's API, the Meta connection (Facebook Login or a pasted Page token), its
 * health and expiry, and the pauses. No token is ever shown or sent back here: the server
 * keeps them encrypted.
 */
export function ConnectionsPage() {
  const [data, setData] = useState<ConnectionsResponse | null>(null);
  const [returned] = useState(oauthReturn);
  const [error, setError] = useState<string | null>(() =>
    returned.error
      ? `Facebook Login: ${returned.error}`
      : returned.app && returned.appError
        ? `${PROVIDER_LOGIN[returned.app]} login: ${returned.appError}`
        : null,
  );
  const [notice, setNotice] = useState<string | null>(() =>
    returned.app && returned.connected
      ? `Connected to ${PROVIDER_LOGIN[returned.app]} as ${returned.connected}.`
      : null,
  );
  const [busy, setBusy] = useState(false);
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const [session, setSession] = useState<OauthSessionResponse | null>(null);
  const reviewerId = useId();

  const load = useCallback((signal?: AbortSignal) => {
    fetchConnections(signal)
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!signal?.aborted) setError(errorText(e));
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    const back = returned;
    if (back.session) {
      fetchMetaSession(back.session, controller.signal)
        .then(setSession)
        .catch((e: unknown) => {
          if (!controller.signal.aborted) setError(errorText(e));
        });
    }
    if (back.session || back.error || back.app) {
      window.history.replaceState(null, '', '#/connections');
    }
    return () => controller.abort();
  }, [load, returned]);

  const act = async (
    fn: (by: string) => Promise<ConnectionsResponse | undefined>,
    done?: string,
  ) => {
    const by = reviewer.trim();
    if (!by) {
      setError('Enter your name first: every change records who made it.');
      return;
    }
    localStorage.setItem(REVIEWER_KEY, by);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await fn(by);
      if (next) setData(next);
      if (done) setNotice(done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const setupMissing = data?.setup.missing ?? [];

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-4">
      <h1 className="text-xl font-semibold">Connections</h1>
      <p className="text-sm text-slate-600">
        Every platform starts in <strong>manual</strong> mode: approved posts wait for you to post
        them by hand. The API mode publishes them at their time, through your own app on the
        platform: for Instagram, Facebook, YouTube, LinkedIn (your personal profile) and X.
      </p>

      <label className="block text-sm" htmlFor={reviewerId}>
        Your name
        <input
          id={reviewerId}
          className="mt-1 block w-64 rounded border border-slate-300 px-2 py-1"
          value={reviewer}
          onChange={(e) => setReviewer(e.target.value)}
        />
      </label>

      {error && (
        <p
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded border border-emerald-300 bg-emerald-50 p-3 text-sm">
          {notice}
        </p>
      )}

      {data && (
        <section
          aria-label="Publishing switches"
          className="space-y-2 rounded border border-slate-200 bg-white p-4 text-sm"
        >
          <p>
            Publishing through APIs is <strong>{data.publishingEnabled ? 'on' : 'off'}</strong> on
            this server
            {!data.publishingEnabled && ' (set PUBLISHING_ENABLED=true and restart to turn it on)'}.
            {data.disabledPlatforms.length > 0 &&
              ` Switched off for: ${data.disabledPlatforms.map((p) => PLATFORM_NAME[p]).join(', ')}.`}
          </p>
          {setupMissing.length > 0 && (
            <p className="text-amber-900">
              The API mode needs these server settings: {setupMissing.join(', ')}. The server must
              also be reachable from the internet so Meta can fetch the media; otherwise use manual
              mode.
            </p>
          )}
          <button
            type="button"
            disabled={busy}
            className="rounded border border-slate-300 px-3 py-1"
            onClick={() =>
              act(
                (by) => setPublishingPause(null, !data.brandPaused, by),
                data.brandPaused
                  ? 'Publishing resumed.'
                  : 'Publishing paused; scheduled posts stay scheduled.',
              )
            }
          >
            {data.brandPaused
              ? 'Resume publishing for the brand'
              : 'Pause publishing for the brand'}
          </button>
          {data.brandPaused && <span className="ml-2 font-semibold text-amber-900">Paused</span>}
        </section>
      )}

      {data && (
        <OwnMetaApp
          data={data}
          busy={busy}
          act={act}
          session={session}
          onSessionDone={() => setSession(null)}
        />
      )}

      {data &&
        OWN_APP_PROVIDERS.map((provider) => (
          <OwnPlatformApp
            key={provider}
            provider={provider}
            data={data}
            busy={busy}
            act={act}
            {...(returned.app === provider ? { initialStep: 4 } : {})}
          />
        ))}

      {data && (
        <section aria-labelledby="platforms-heading" className="space-y-2">
          <h2 id="platforms-heading" className="text-base font-semibold">
            Platforms
          </h2>
          <ul className="space-y-2">
            {data.connections.map((c) => (
              <li key={c.platform} className="rounded border border-slate-200 bg-white p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">
                    {PLATFORM_NAME[c.platform]}{' '}
                    <span className={`ml-1 rounded px-2 py-0.5 text-xs ${HEALTH_STYLE[c.health]}`}>
                      {HEALTH_LABEL[c.health]}
                    </span>
                    {c.paused && (
                      <span className="ml-1 rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
                        Paused
                      </span>
                    )}
                  </p>
                  {c.apiAvailable ? (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={c.mode === 'api'}
                        className="rounded border border-slate-300 px-3 py-1"
                        onClick={() =>
                          act((by) =>
                            setConnectionMode(c.platform, c.mode === 'api' ? 'manual' : 'api', by),
                          )
                        }
                      >
                        {c.mode === 'api'
                          ? 'API mode: switch to manual'
                          : 'Manual mode: switch to API'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className="rounded border border-slate-300 px-3 py-1"
                        onClick={() => act((by) => setPublishingPause(c.platform, !c.paused, by))}
                      >
                        {c.paused ? 'Resume' : 'Pause'}
                      </button>
                    </div>
                  ) : MANUAL_REASON[c.platform] ? (
                    <ManualOnly reason={MANUAL_REASON[c.platform]} />
                  ) : (
                    <p className="text-slate-600">
                      Manual only for now (
                      <a
                        className="underline"
                        href={data.issueUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        API support is tracked here
                      </a>
                      ).
                    </p>
                  )}
                </div>
                {c.platform === 'linkedin' && (
                  <p className="mt-1 text-slate-600">
                    The API mode posts to your personal profile only. Company pages stay manual:
                    posting as a page needs LinkedIn’s Community Management API, which LinkedIn vets
                    (
                    <a
                      className="underline"
                      href={OWN_APP_DOCS.linkedin.companyPages}
                      target="_blank"
                      rel="noreferrer"
                    >
                      LinkedIn’s overview
                    </a>
                    ).
                  </p>
                )}
                {c.platform === 'x' && c.mode === 'api' && (
                  <p className="mt-1 text-amber-900">
                    Every post costs money on X’s pay-per-use API (${X_POST_PRICES.postUsd} per
                    post, ${X_POST_PRICES.postWithUrlUsd.toFixed(2)} with a link).
                  </p>
                )}
                {c.warnings.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 text-amber-900">
                    {c.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
