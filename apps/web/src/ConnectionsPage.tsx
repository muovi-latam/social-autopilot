import { useCallback, useEffect, useId, useState } from 'react';
import type { Connection, ConnectionsResponse, OauthSessionResponse } from '@social-autopilot/core';
import {
  checkMetaToken,
  disconnectMeta,
  fetchConnections,
  fetchMetaSession,
  pasteMetaToken,
  selectMetaPage,
  setConnectionMode,
  setPublishingPause,
  startMetaLogin,
} from './api';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const dateText = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');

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

/** `#/connections?oauth=<id>` or `?oauthError=<message>`, after Facebook Login. */
function oauthReturn(): { session: string | null; error: string | null } {
  const query = window.location.hash.split('?')[1] ?? '';
  const params = new URLSearchParams(query);
  return { session: params.get('oauth'), error: params.get('oauthError') };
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
    returned.error ? `Facebook Login: ${returned.error}` : null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const [session, setSession] = useState<OauthSessionResponse | null>(null);
  const [token, setToken] = useState('');
  const reviewerId = useId();
  const tokenId = useId();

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
    if (back.session || back.error) window.history.replaceState(null, '', '#/connections');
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

  const meta = data?.connections.find((c) => c.platform === 'instagram')?.credential ?? null;
  const setupMissing = data?.setup.missing ?? [];

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-4">
      <h1 className="text-xl font-semibold">Connections</h1>
      <p className="text-sm text-slate-600">
        Every platform starts in <strong>manual</strong> mode: approved posts wait for you to post
        them by hand. The API mode publishes them at their time, for Instagram and Facebook only for
        now.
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
            {!data.publishingEnabled && ' (set PUBLISHING_ENABLED=true to turn it on)'}.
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
        <section
          aria-labelledby="meta-heading"
          className="space-y-3 rounded border border-slate-200 bg-white p-4 text-sm"
        >
          <h2 id="meta-heading" className="text-base font-semibold">
            Meta (Instagram and Facebook Page)
          </h2>
          {meta ? (
            <div className="space-y-1">
              <p>
                Connected to <strong>{meta.account.pageName}</strong>
                {meta.account.igUsername && (
                  <>
                    {' '}
                    and Instagram <strong>@{meta.account.igUsername}</strong>
                  </>
                )}{' '}
                ({meta.method === 'oauth' ? 'Facebook Login' : 'pasted Page token'}) by{' '}
                {meta.connectedBy}.
              </p>
              <p>
                Token: <strong>{meta.status}</strong> · expires{' '}
                {meta.expiresAt ? dateText(meta.expiresAt) : 'never (Page token)'} · last checked{' '}
                {dateText(meta.lastCheckedAt)} · last successful call {dateText(meta.lastSuccessAt)}
              </p>
              {meta.lastError && <p className="text-red-900">Last error: {meta.lastError}</p>}
              <p className="text-slate-600">Permissions: {meta.scopes.join(', ') || 'none'}</p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border border-slate-300 px-3 py-1"
                  onClick={() => act(() => checkMetaToken(), 'Checked with Meta.')}
                >
                  Check now
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border border-red-300 px-3 py-1 text-red-900"
                  onClick={() => {
                    if (
                      window.confirm(
                        'Disconnect Meta? The stored token is deleted and Instagram and Facebook go back to manual mode.',
                      )
                    ) {
                      void act((by) => disconnectMeta(by), 'Disconnected.');
                    }
                  }}
                >
                  Disconnect
                </button>
              </div>
            </div>
          ) : (
            <p>Not connected.</p>
          )}

          {session && (
            <div className="space-y-2 rounded border border-sky-300 bg-sky-50 p-3">
              <p className="font-semibold">Pick the Page to publish to</p>
              {session.pages.length === 0 && <p>This Facebook account manages no Page.</p>}
              <ul className="space-y-1">
                {session.pages.map((page) => (
                  <li key={page.pageId} className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      className="rounded border border-slate-300 bg-white px-3 py-1"
                      onClick={() =>
                        act(async (by) => {
                          const next = await selectMetaPage(session.id, page.pageId, by);
                          setSession(null);
                          return next;
                        }, `Connected ${page.pageName}.`)
                      }
                    >
                      {page.pageName}
                    </button>
                    <span className="text-slate-600">
                      {page.igUsername
                        ? `Instagram @${page.igUsername}`
                        : 'no Instagram professional account linked'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.setup.metaApp && data.setup.encryptionKey && (
            <div className="space-y-3 border-t border-slate-200 pt-3">
              <button
                type="button"
                disabled={busy}
                className="rounded bg-slate-900 px-3 py-1 text-white"
                onClick={() =>
                  act(async (by) => {
                    window.location.assign(await startMetaLogin(by));
                    return undefined;
                  })
                }
              >
                {meta ? 'Connect again with Facebook' : 'Connect with Facebook'}
              </button>
              <form
                className="space-y-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async (by) => {
                    const next = await pasteMetaToken(token.trim(), by);
                    setToken('');
                    return next;
                  }, 'Token checked and saved.');
                }}
              >
                <label htmlFor={tokenId} className="block">
                  Or paste a long-lived Page access token (for example a system user&apos;s). It is
                  checked with Meta, stored encrypted and never shown again.
                </label>
                <div className="flex gap-2">
                  <input
                    id={tokenId}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    className="w-96 rounded border border-slate-300 px-2 py-1"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  <button
                    type="submit"
                    disabled={busy || token.trim().length < 20}
                    className="rounded border border-slate-300 px-3 py-1"
                  >
                    Save token
                  </button>
                </div>
              </form>
            </div>
          )}
        </section>
      )}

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
