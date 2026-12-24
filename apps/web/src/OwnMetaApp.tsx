import { useId, useState } from 'react';
import type {
  ConnectionTestResponse,
  ConnectionsResponse,
  OauthSessionResponse,
} from '@social-autopilot/core';
import {
  checkMetaToken,
  disconnectMeta,
  forgetMetaApp,
  pasteMetaToken,
  saveMetaApp,
  selectMetaPage,
  startMetaLogin,
  testMetaConnection,
} from './api';

/**
 * "Post automatically with your own Meta app" (issue #46, part B): the company creates its own
 * Meta app, keeps it in development mode, and connects its own Page and Instagram account. One
 * step per screen, each with a link to Meta's own documentation and a check the tool can run.
 * Nothing of Muovi Tech is involved: the login, the code exchange and every Graph API call go
 * from this computer to Meta with the company's own App ID and App secret.
 *
 * Menu names inside Meta's dashboard are not quoted here unless Meta's documentation (linked)
 * says them: dashboards change, and a wrong name sends people looking for nothing.
 */

export const META_DOCS = {
  igRequirements:
    'https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/get-started',
  createApp: 'https://developers.facebook.com/docs/development/create-an-app/',
  appTypes: 'https://developers.facebook.com/docs/development/create-an-app/other-app-types',
  accessLevels: 'https://developers.facebook.com/docs/graph-api/overview/access-levels',
  appModes: 'https://developers.facebook.com/docs/development/build-and-test/app-modes',
  httpsLogin: 'https://developers.facebook.com/blog/post/2018/06/08/enforce-https-facebook-login/',
  manualFlow: 'https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow',
  appTokens: 'https://developers.facebook.com/docs/facebook-login/guides/access-tokens',
  publishing: 'https://developers.facebook.com/docs/instagram-platform/content-publishing/',
  pagePosts: 'https://developers.facebook.com/docs/pages-api/posts',
  audio: 'https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api',
} as const;

export const STEPS = [
  'Before you start',
  'Create your own Meta app',
  'Redirect address and development mode',
  'App ID and App secret',
  'Connect your Page and Instagram',
  'Test without posting',
] as const;

const button = 'rounded border border-slate-300 px-3 py-1 disabled:opacity-50';
const primary = 'rounded bg-slate-900 px-3 py-1 text-white disabled:opacity-50';
const ok = 'rounded border border-emerald-300 bg-emerald-50 p-2';
const warn = 'rounded border border-amber-300 bg-amber-50 p-2 text-amber-900';

function Doc({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className="text-sky-800 underline" href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** The step to open on: the first one not done yet. */
export function firstOpenStep(data: ConnectionsResponse, session: boolean): number {
  const credential = data.connections.find((c) => c.platform === 'instagram')?.credential;
  if (session) return 4;
  if (credential) return 5;
  if (data.setup.metaApp) return 4;
  if (data.setup.metaAppId) return 3;
  return 0;
}

type Act = (
  fn: (by: string) => Promise<ConnectionsResponse | undefined>,
  done?: string,
) => Promise<void>;

export function OwnMetaApp({
  data,
  busy,
  act,
  session,
  onSessionDone,
  initialStep,
  initialTest = null,
  initialAppName = null,
}: {
  data: ConnectionsResponse;
  busy: boolean;
  act: Act;
  session: OauthSessionResponse | null;
  onSessionDone: () => void;
  initialStep?: number;
  /** For screenshots of the last step with its results. */
  initialTest?: ConnectionTestResponse | null;
  initialAppName?: string | null;
}) {
  const [step, setStep] = useState(() => initialStep ?? firstOpenStep(data, session !== null));
  const [checked, setChecked] = useState<boolean[]>([false, false, false]);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [appName, setAppName] = useState<string | null>(initialAppName);
  const [token, setToken] = useState('');
  const [test, setTest] = useState<ConnectionTestResponse | null>(initialTest);
  const [copied, setCopied] = useState(false);
  const ids = { appId: useId(), secret: useId(), token: useId(), heading: useId() };

  const instagram = data.connections.find((c) => c.platform === 'instagram');
  const facebook = data.connections.find((c) => c.platform === 'facebook');
  const credential = instagram?.credential ?? null;
  const redirect = data.setup.redirectUri;
  const redirectOrigin = redirect ? new URL(redirect).origin : null;
  const here = typeof window === 'undefined' ? null : window.location.origin;
  const hereOk = !data.setup.localRedirect || here === redirectOrigin;
  const warnings = [...new Set([...(instagram?.warnings ?? []), ...(facebook?.warnings ?? [])])];
  const needsReconnect =
    instagram?.health === 'unhealthy' || facebook?.health === 'unhealthy' || warnings.length > 0;

  const nav = (
    <div className="flex flex-wrap gap-2 pt-2">
      <button
        type="button"
        className={button}
        disabled={step === 0}
        onClick={() => setStep((s) => s - 1)}
      >
        Back
      </button>
      {step < STEPS.length - 1 && (
        <button
          type="button"
          className={primary}
          disabled={step === 0 && !checked.every(Boolean)}
          onClick={() => setStep((s) => s + 1)}
        >
          Next
        </button>
      )}
    </div>
  );

  return (
    <section
      aria-labelledby={ids.heading}
      className="space-y-3 rounded border border-slate-200 bg-white p-4 text-sm"
    >
      <h2 id={ids.heading} className="text-base font-semibold">
        Post automatically with your own Meta app
      </h2>
      <p className="text-slate-600">
        Optional: posting by hand keeps working without any of this. With your own Meta app, the
        tool publishes your approved Instagram and Facebook Page posts at their time. Your App ID,
        App secret and tokens stay on this computer; nothing goes through Muovi Tech or anyone else.
      </p>
      <ol className="flex flex-wrap gap-1" aria-label="Steps">
        {STEPS.map((title, index) => (
          <li key={title}>
            <button
              type="button"
              aria-current={index === step ? 'step' : undefined}
              className={`rounded px-2 py-0.5 text-xs ${index === step ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}
              onClick={() => setStep(index)}
            >
              {index + 1}. {title}
            </button>
          </li>
        ))}
      </ol>
      <h3 className="font-semibold">
        Step {step + 1} of {STEPS.length}: {STEPS[step]}
      </h3>

      {step === 0 && (
        <div className="space-y-2">
          <p>Check these on Instagram and Facebook. Nothing here talks to Meta yet.</p>
          {[
            'The Instagram account is a professional account (Business or Creator).',
            'It is linked to the company’s Facebook Page.',
            'You are an admin of that Facebook Page.',
          ].map((label, index) => (
            <label key={label} className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={checked[index]}
                onChange={(e) =>
                  setChecked((c) => c.map((v, i) => (i === index ? e.target.checked : v)))
                }
              />
              {label}
            </label>
          ))}
          <p className="text-slate-600">
            Meta lists the same requirements in{' '}
            <Doc href={META_DOCS.igRequirements}>
              its guide to the Instagram API with Facebook Login
            </Doc>
            .
          </p>
          {nav}
        </div>
      )}

      {step === 1 && (
        <div className="space-y-2">
          <p>
            Create the app yourself, with your own Facebook account, on Meta for Developers. When
            Meta asks what kind of app it is, choose the app type for business use. Follow{' '}
            <Doc href={META_DOCS.createApp}>Meta’s guide to creating an app</Doc> and{' '}
            <Doc href={META_DOCS.appTypes}>its page on app types</Doc> for the screens.
          </p>
          <p>
            You do not need App Review: every app gets Standard Access, which covers the people who
            have a role on the app, and as its creator you have one (
            <Doc href={META_DOCS.accessLevels}>Meta on access levels</Doc>). The tool asks for these
            permissions when you connect: instagram_basic, instagram_content_publish,
            pages_read_engagement (Instagram), pages_manage_posts and publish_video (Facebook Page),
            pages_show_list (to list your Pages), and openid (a check that the login that comes back
            is the one this computer started).
          </p>
          {nav}
        </div>
      )}

      {step === 2 && (
        <div className="space-y-2">
          {redirect ? (
            <>
              <p>
                In your app’s Facebook Login settings, add this exact address as a redirect address
                the login may send people back to. It must match to the character (
                <Doc href={META_DOCS.manualFlow}>Meta on the login’s redirect_uri</Doc>):
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded bg-slate-100 px-2 py-1 break-all">{redirect}</code>
                <button
                  type="button"
                  className={button}
                  onClick={() => {
                    void navigator.clipboard?.writeText(redirect).then(() => setCopied(true));
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </>
          ) : (
            <p className={warn}>
              This server has no redirect address: set META_REDIRECT_URI to this API’s
              /connections/meta/callback, then restart.
            </p>
          )}
          {data.setup.localRedirect && (
            <p>
              Keep the app in development mode. Meta accepts a plain http address on “localhost”
              only while the app is in development mode (
              <Doc href={META_DOCS.httpsLogin}>Meta’s announcement</Doc>), and a development-mode
              app works only for people with a role on it (
              <Doc href={META_DOCS.appModes}>Meta on app modes</Doc>): you, posting to your own Page
              and account. That is all this needs.
            </p>
          )}
          {hereOk ? (
            <p className={ok}>
              Checked: this page is open at the redirect’s address, so the login comes back here.
            </p>
          ) : (
            <p className={warn}>
              The login comes back to {redirectOrigin}, not to this address. Open{' '}
              <a className="underline" href={`${redirectOrigin}/#/connections`}>
                {redirectOrigin}/#/connections
              </a>{' '}
              (the same app) before you connect.
            </p>
          )}
          {nav}
        </div>
      )}

      {step === 3 && (
        <div className="space-y-2">
          <p>
            Copy the App ID and App secret from your app’s settings on Meta for Developers. The
            secret stays on this computer, in the system keychain: the tool uses it only for calls
            from this computer to Meta, as Meta requires (
            <Doc href={META_DOCS.appTokens}>Meta on the app secret</Doc>), and never shows it again.
          </p>
          {data.setup.metaAppId && (
            <p className={ok}>
              Saved: App ID <strong>{data.setup.metaAppId}</strong>
              {appName && (
                <>
                  , confirmed by Meta as <strong>{appName}</strong>
                </>
              )}
              {data.setup.metaAppSource === 'environment'
                ? ' (from the environment)'
                : ' (in the keychain)'}
              .
            </p>
          )}
          {data.setup.canSaveMetaApp ? (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async (by) => {
                  const saved = await saveMetaApp(appId.trim(), appSecret.trim(), by);
                  setAppName(saved.appName);
                  setAppSecret('');
                  setAppId('');
                  return saved.connections;
                }, 'Meta accepted the App ID and App secret. They are saved in the keychain.');
              }}
            >
              <label className="block" htmlFor={ids.appId}>
                App ID
              </label>
              <input
                id={ids.appId}
                inputMode="numeric"
                autoComplete="off"
                className="w-64 rounded border border-slate-300 px-2 py-1"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
              />
              <label className="block" htmlFor={ids.secret}>
                App secret
              </label>
              <input
                id={ids.secret}
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="w-64 rounded border border-slate-300 px-2 py-1"
                value={appSecret}
                onChange={(e) => setAppSecret(e.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className={primary}
                  disabled={
                    busy || !/^\d{5,32}$/.test(appId.trim()) || appSecret.trim().length < 16
                  }
                >
                  {data.setup.metaAppId ? 'Check and replace' : 'Check with Meta and save'}
                </button>
                {data.setup.metaAppId && !credential && (
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() =>
                      void act(
                        (by) => forgetMetaApp(by),
                        'The Meta app is removed from the keychain.',
                      )
                    }
                  >
                    Remove from the keychain
                  </button>
                )}
              </div>
            </form>
          ) : (
            <p className="text-slate-600">{data.setup.cannotSaveReason}</p>
          )}
          {nav}
        </div>
      )}

      {step === 4 && (
        <div className="space-y-2">
          {credential ? (
            <div className={needsReconnect ? warn : ok}>
              <p>
                Connected to <strong>{credential.account?.pageName}</strong>
                {credential.account?.igUsername && (
                  <>
                    {' '}
                    and <strong>@{credential.account?.igUsername}</strong>
                  </>
                )}
                .
              </p>
              {warnings.length > 0 && (
                <ul className="list-disc pl-5">
                  {warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <p>
              Log in with the Facebook account that is an admin of the Page. Facebook asks you to
              allow the permissions listed in step 2; allow all of them. Then pick the Page.
            </p>
          )}

          {session && (
            <div className="space-y-2 rounded border border-sky-300 bg-sky-50 p-3">
              <p className="font-semibold">Pick the Page to publish to</p>
              {session.pages.length === 0 && <p>This Facebook account manages no Page.</p>}
              <ul className="space-y-1">
                {session.pages.map((page) => (
                  <li key={page.pageId} className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      className="rounded border border-slate-300 bg-white px-3 py-1"
                      onClick={() =>
                        void act(
                          async (by) => {
                            const next = await selectMetaPage(session.id, page.pageId, by);
                            onSessionDone();
                            return next;
                          },
                          page.igUsername
                            ? `Connected to ${page.pageName} and @${page.igUsername}.`
                            : `Connected to ${page.pageName}.`,
                        )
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

          {!data.setup.metaApp && (
            <p className={warn}>Save the App ID and App secret first (step 4).</p>
          )}
          {!hereOk && (
            <p className={warn}>
              Open{' '}
              <a className="underline" href={`${redirectOrigin}/#/connections`}>
                {redirectOrigin}/#/connections
              </a>{' '}
              to connect: the login comes back there.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primary}
              disabled={busy || !data.setup.metaApp || !data.setup.encryptionKey || !hereOk}
              onClick={() =>
                void act(async (by) => {
                  window.location.assign(await startMetaLogin(by));
                  return undefined;
                })
              }
            >
              {credential ? 'Reconnect with Facebook' : 'Connect with Facebook'}
            </button>
            {credential && (
              <>
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => void act(() => checkMetaToken(), 'Checked with Meta.')}
                >
                  Check the token now
                </button>
                <button
                  type="button"
                  className="rounded border border-red-300 px-3 py-1 text-red-900"
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Disconnect Meta? The stored token is deleted and Instagram and Facebook go back to posting by hand.',
                      )
                    ) {
                      void act((by) => disconnectMeta(by), 'Disconnected.');
                    }
                  }}
                >
                  Disconnect
                </button>
              </>
            )}
          </div>
          {credential && (
            <p className="text-slate-600">
              Token {credential.status}; the Page token does not expire. Checked daily; last checked{' '}
              {credential.lastCheckedAt
                ? new Date(credential.lastCheckedAt).toLocaleString()
                : 'never'}
              .
            </p>
          )}
          {data.setup.metaApp && data.setup.encryptionKey && (
            <details>
              <summary className="cursor-pointer">Or paste a long-lived Page access token</summary>
              <form
                className="space-y-1 pt-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async (by) => {
                    const next = await pasteMetaToken(token.trim(), by);
                    setToken('');
                    return next;
                  }, 'Token checked and saved.');
                }}
              >
                <label htmlFor={ids.token} className="block">
                  For example a system user’s token. It is checked with Meta, stored encrypted and
                  never shown again. Catalog songs need Facebook Login instead.
                </label>
                <div className="flex flex-wrap gap-2">
                  <input
                    id={ids.token}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    className="w-64 rounded border border-slate-300 px-2 py-1"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  <button
                    type="submit"
                    disabled={busy || token.trim().length < 20}
                    className={button}
                  >
                    Save token
                  </button>
                </div>
              </form>
            </details>
          )}
          {nav}
        </div>
      )}

      {step === 5 && (
        <div className="space-y-2">
          <p>
            Read-only checks: the permissions, the Page, the Instagram account and the account’s
            daily posting limit. Nothing is created or published.
          </p>
          <button
            type="button"
            className={primary}
            disabled={busy || !credential}
            onClick={() =>
              void act(async () => {
                setTest(await testMetaConnection());
                return undefined;
              })
            }
          >
            Run the test
          </button>
          {!credential && <p className={warn}>Connect first (step 5).</p>}
          {test && (
            <ul className="space-y-1" aria-label="Test results">
              {test.checks.map((c) => (
                <li key={c.id} className={c.ok ? ok : warn}>
                  <strong>
                    {c.ok ? 'OK' : 'Problem'}: {c.label}.
                  </strong>{' '}
                  {c.detail}
                </li>
              ))}
            </ul>
          )}
          {test && !test.ok && (
            <p>
              Fix what is listed, then <strong>reconnect</strong> (step 5) and test again.
            </p>
          )}
          <p className="text-slate-600">
            Then turn Instagram and Facebook to API mode under Platforms, below: that is allowed
            only while the connection is healthy. Nothing is published until the server’s
            PUBLISHING_ENABLED switch is on
            {data.publishingEnabled ? ' (it is on)' : ' (it is off: see the README)'}. Meta’s
            publishing guide gives a daily cap for API posts of 100 in one place and 50 in another (
            <Doc href={META_DOCS.publishing}>Meta’s publishing guide</Doc>); the test above shows
            what Meta reports for your account.
          </p>
          {nav}
        </div>
      )}
    </section>
  );
}
