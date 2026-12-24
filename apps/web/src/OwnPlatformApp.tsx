import { useId, useState } from 'react';
import type {
  ConnectionTestResponse,
  ConnectionsResponse,
  OwnAppProvider,
  OwnAppSetup,
} from '@social-autopilot/core';
import { X_POST_PRICES } from '@social-autopilot/core';
import {
  checkOwnApp,
  disconnectOwnApp,
  forgetOwnApp,
  saveOwnApp,
  startOwnAppLogin,
  testOwnApp,
} from './api';

/**
 * "Post automatically with your own app" for YouTube, LinkedIn (the person's own profile) and X
 * (issue #46, part C), built like the own Meta app (OwnMetaApp.tsx): one step per screen, each
 * with a link to the platform's own documentation and a check the tool can run. The company
 * creates its own developer app; the login, the code exchange and every API call go from this
 * computer to the platform with the company's own client id and secret. Nothing of Muovi Tech
 * is involved, and posting by hand keeps working without any of this.
 *
 * Menu names inside the platforms' dashboards are not quoted unless the linked documentation
 * says them: dashboards change, and a wrong name sends people looking for nothing.
 */

export const OWN_APP_DOCS = {
  google: {
    nativeApp: 'https://developers.google.com/identity/protocols/oauth2/native-app',
    youtubeAuth: 'https://developers.google.com/youtube/v3/guides/auth/installed-apps',
    audience: 'https://support.google.com/cloud/answer/15549945',
    expiration: 'https://developers.google.com/identity/protocols/oauth2#expiration',
    insert: 'https://developers.google.com/youtube/v3/docs/videos/insert',
    revisions: 'https://developers.google.com/youtube/v3/revision_history',
    quota: 'https://developers.google.com/youtube/v3/determine_quota_cost',
    shorts: 'https://support.google.com/youtube/answer/10059070',
  },
  linkedin: {
    access: 'https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access',
    authFlow:
      'https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow',
    share:
      'https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin',
    signIn:
      'https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2',
    posts:
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api',
    companyPages:
      'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-overview',
  },
  x: {
    apps: 'https://docs.x.com/resources/fundamentals/developer-apps',
    oauth: 'https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/authorization-code',
    pricing: X_POST_PRICES.source,
    post: 'https://docs.x.com/x-api/posts/create-post',
    media: 'https://docs.x.com/x-api/media/quickstart/media-upload-chunked',
  },
  tiktok: 'https://developers.tiktok.com/doc/content-posting-api-get-started',
} as const;

export const OWN_APP_STEPS = [
  'Before you start',
  'Create your own app',
  'Redirect address',
  'Client ID and secret',
  'Connect',
  'Test without posting',
] as const;

const NAME: Record<OwnAppProvider, { platform: string; company: string; login: string }> = {
  google: { platform: 'YouTube', company: 'Google', login: 'Connect with Google' },
  linkedin: { platform: 'LinkedIn', company: 'LinkedIn', login: 'Connect with LinkedIn' },
  x: { platform: 'X', company: 'X', login: 'Connect with X' },
};

const CHECKLIST: Record<OwnAppProvider, string[]> = {
  google: [
    'The Google account you will connect owns the company’s YouTube channel.',
    'You can create a project in Google Cloud with that account.',
  ],
  linkedin: [
    'Posts go to your own LinkedIn profile, as you: not to a company page.',
    'You can create an app on LinkedIn’s developer portal with your LinkedIn account.',
  ],
  x: [
    'The company accepts X’s pay-per-use price for every post the tool makes.',
    'You can create an app in X’s developer console for the X account the posts go to.',
  ],
};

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
export function firstOwnAppStep(data: ConnectionsResponse, provider: OwnAppProvider): number {
  const app = data.ownApps.find((a) => a.provider === provider);
  const credential = data.connections.find((c) => c.platform === app?.platform)?.credential;
  if (credential) return 5;
  if (app?.clientId && app.missing.length === 0) return 4;
  if (app?.clientId) return 3;
  return 0;
}

const xPrice = `$${X_POST_PRICES.postUsd} per post, $${X_POST_PRICES.postWithUrlUsd.toFixed(2)} per post with a link`;

type Act = (
  fn: (by: string) => Promise<ConnectionsResponse | undefined>,
  done?: string,
) => Promise<void>;

export function OwnPlatformApp({
  provider,
  data,
  busy,
  act,
  initialStep,
  initialTest = null,
  initialChecked = null,
}: {
  provider: OwnAppProvider;
  data: ConnectionsResponse;
  busy: boolean;
  act: Act;
  initialStep?: number;
  /** For screenshots of the last step with its results. */
  initialTest?: ConnectionTestResponse | null;
  initialChecked?: string | null;
}) {
  const app = data.ownApps.find((a) => a.provider === provider) as OwnAppSetup | undefined;
  const [step, setStep] = useState(() => initialStep ?? firstOwnAppStep(data, provider));
  const [checked, setChecked] = useState<boolean[]>(() => CHECKLIST[provider].map(() => false));
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saved, setSaved] = useState<string | null>(initialChecked);
  const [test, setTest] = useState<ConnectionTestResponse | null>(initialTest);
  const [copied, setCopied] = useState(false);
  const ids = { clientId: useId(), secret: useId(), heading: useId() };
  if (!app) return null;

  const name = NAME[provider];
  const connection = data.connections.find((c) => c.platform === app.platform);
  const credential = connection?.credential ?? null;
  const redirect = app.redirectUri;
  const redirectOrigin = redirect ? new URL(redirect).origin : null;
  const here = typeof window === 'undefined' ? null : window.location.origin;
  const hereOk = !app.localRedirect || here === redirectOrigin;
  const warnings = connection?.warnings ?? [];
  const secretNeeded = provider === 'linkedin';
  const ready = app.missing.length === 0;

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
      {step < OWN_APP_STEPS.length - 1 && (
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

  const goTo = redirectOrigin && (
    <a className="underline" href={`${redirectOrigin}/#/connections`}>
      {redirectOrigin}/#/connections
    </a>
  );

  return (
    <section
      aria-labelledby={ids.heading}
      className="space-y-3 rounded border border-slate-200 bg-white p-4 text-sm"
    >
      <h2 id={ids.heading} className="text-base font-semibold">
        Post to {name.platform} automatically with your own {name.company} app
      </h2>
      <p className="text-slate-600">
        Optional: posting by hand keeps working without any of this. With your own app, the tool
        publishes your approved {name.platform} posts at their time
        {provider === 'linkedin' && ', on your personal profile'}. The client secret and the tokens
        stay on this computer; nothing goes through Muovi Tech or anyone else. The video or pictures
        are uploaded from this computer: they do not need to be reachable from the internet.
      </p>
      <ol className="flex flex-wrap gap-1" aria-label="Steps">
        {OWN_APP_STEPS.map((title, index) => (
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
        Step {step + 1} of {OWN_APP_STEPS.length}: {OWN_APP_STEPS[step]}
      </h3>

      {step === 0 && (
        <div className="space-y-2">
          <p>Check these first. Nothing here talks to {name.company} yet.</p>
          {CHECKLIST[provider].map((label, index) => (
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
          {provider === 'x' && (
            <p className={warn}>
              X bills its API per use, with no subscription: {xPrice} (
              <Doc href={OWN_APP_DOCS.x.pricing}>X’s pricing page</Doc>, checked{' '}
              {X_POST_PRICES.checked}; X says prices may change). Every part of a thread is a post.
            </p>
          )}
          {provider === 'linkedin' && (
            <p className="text-slate-600">
              A company page cannot be posted to with a self-serve app: it needs LinkedIn’s
              Community Management API, which LinkedIn vets (
              <Doc href={OWN_APP_DOCS.linkedin.companyPages}>LinkedIn’s overview</Doc>). Company
              pages stay manual.
            </p>
          )}
          {nav}
        </div>
      )}

      {step === 1 && (
        <div className="space-y-2">
          {provider === 'google' && (
            <>
              <p>
                With the Google account that owns the channel, create a project in Google Cloud,
                turn on the YouTube Data API v3 for it, and create an OAuth client. Google’s guide
                for desktop apps says to choose the Desktop app type (
                <Doc href={OWN_APP_DOCS.google.nativeApp}>Google’s guide</Doc>,{' '}
                <Doc href={OWN_APP_DOCS.google.youtubeAuth}>the same guide on YouTube’s site</Doc>).
              </p>
              <p className={warn}>
                Who may log in: an app with the External user type in “Testing” status gets logins
                that expire after 7 days (
                <Doc href={OWN_APP_DOCS.google.expiration}>Google on refresh tokens</Doc>), so you
                would connect again every week. The Personal user type (only the Google account that
                created the app) is not subject to that 7-day expiry (
                <Doc href={OWN_APP_DOCS.google.audience}>Google on app audience</Doc>). The tool
                warns before a login expires.
              </p>
              <p>
                The login asks for youtube.upload (to publish) and youtube.readonly (to read your
                channel’s name). Videos from unverified projects are no longer forced private (
                <Doc href={OWN_APP_DOCS.google.revisions}>YouTube, 2026-11-02</Doc>), and a project
                may upload 100 videos a day by default (
                <Doc href={OWN_APP_DOCS.google.quota}>YouTube on quota</Doc>).
              </p>
            </>
          )}
          {provider === 'linkedin' && (
            <>
              <p>
                Create an app on LinkedIn’s developer portal and add two products to it: Sign In
                with LinkedIn using OpenID Connect (
                <Doc href={OWN_APP_DOCS.linkedin.signIn}>LinkedIn’s page</Doc>) and Share on
                LinkedIn (<Doc href={OWN_APP_DOCS.linkedin.share}>LinkedIn’s page</Doc>). Both are
                open to every developer without approval (
                <Doc href={OWN_APP_DOCS.linkedin.access}>LinkedIn on permissions</Doc>).
              </p>
              <p>
                The login asks for openid and profile (to know whose profile it is) and
                w_member_social (to post as you). A LinkedIn login lasts 60 days and this kind of
                app cannot renew it (
                <Doc href={OWN_APP_DOCS.linkedin.authFlow}>LinkedIn’s login guide</Doc>): the tool
                warns 14 and 3 days before, and you connect again.
              </p>
            </>
          )}
          {provider === 'x' && (
            <>
              <p>
                Create an app in X’s developer console and set up its OAuth 2.0 login (
                <Doc href={OWN_APP_DOCS.x.apps}>X on developer apps</Doc>). X counts Web App and
                Automated App types as confidential clients, which get a client secret (
                <Doc href={OWN_APP_DOCS.x.oauth}>X’s OAuth 2.0 guide</Doc>).
              </p>
              <p>
                The login asks for tweet.read, tweet.write, users.read, media (to upload pictures
                and videos) and offline.access (so the tool can renew the two-hour access token by
                itself).
              </p>
            </>
          )}
          {nav}
        </div>
      )}

      {step === 2 && (
        <div className="space-y-2">
          {redirect ? (
            <>
              <p>
                Add this exact address to your app as the address the login sends people back to. It
                must match to the character:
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
              This server has no redirect address for {name.platform}: set{' '}
              {app.missing.find((m) => m.endsWith('REDIRECT_URI'))} to this API’s /connections/apps/
              {provider}/callback, then restart.
            </p>
          )}
          {provider === 'google' && (
            <p className="text-slate-600">
              Google recommends a loopback address like this one (127.0.0.1) for desktop apps, and
              says the address must exactly match one the client allows (
              <Doc href={OWN_APP_DOCS.google.nativeApp}>Google’s guide</Doc>).
            </p>
          )}
          {provider === 'x' && (
            <p className="text-slate-600">
              X says: “For local development, use http://127.0.0.1 (not localhost)”, and the address
              must match exactly, trailing slash included (
              <Doc href={OWN_APP_DOCS.x.apps}>X on callback URLs</Doc>).
            </p>
          )}
          {provider === 'linkedin' && app.localRedirect && (
            <p className={warn}>
              Not confirmed: LinkedIn’s login guide asks for the redirect address “via HTTPS” and
              does not say whether a plain http address on this computer is accepted (
              <Doc href={OWN_APP_DOCS.linkedin.authFlow}>LinkedIn’s login guide</Doc>). If LinkedIn
              refuses this one, set LINKEDIN_REDIRECT_URI to an https address of this server and
              restart.
            </p>
          )}
          {hereOk ? (
            <p className={ok}>
              Checked: this page is open at the redirect’s address, so the login comes back here.
            </p>
          ) : (
            <p className={warn}>
              The login comes back to {redirectOrigin}, not to this address. Open {goTo} (the same
              app) before you connect.
            </p>
          )}
          {nav}
        </div>
      )}

      {step === 3 && (
        <div className="space-y-2">
          <p>
            Copy the client ID and client secret from your app’s settings. They stay on this
            computer, in the system keychain; the secret is never shown again.
            {provider === 'google' &&
              ' Google calls the secret optional for desktop clients: leave it empty if your client has none.'}
            {provider === 'x' &&
              ' A client without a secret (a public client) works too, but cannot be checked before the login.'}
          </p>
          {app.clientId && (
            <p className={ok}>
              Saved: client ID <strong className="break-all">{app.clientId}</strong>
              {app.hasClientSecret ? ' with its secret' : ' without a secret'}
              {app.source === 'environment' ? ' (from the environment)' : ' (in the keychain)'}.
              {saved && <> {saved}</>}
            </p>
          )}
          {app.canSave ? (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async (by) => {
                  const result = await saveOwnApp(
                    provider,
                    clientId.trim(),
                    clientSecret.trim() || null,
                    by,
                  );
                  setSaved(result.checked);
                  setClientId('');
                  setClientSecret('');
                  return result.connections;
                }, `${name.company} app saved in the keychain.`);
              }}
            >
              <label className="block" htmlFor={ids.clientId}>
                Client ID
              </label>
              <input
                id={ids.clientId}
                autoComplete="off"
                spellCheck={false}
                className="w-full max-w-md rounded border border-slate-300 px-2 py-1"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
              />
              <label className="block" htmlFor={ids.secret}>
                Client secret{secretNeeded ? '' : ' (if your app has one)'}
              </label>
              <input
                id={ids.secret}
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="w-full max-w-md rounded border border-slate-300 px-2 py-1"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className={primary}
                  disabled={
                    busy ||
                    clientId.trim().length < 4 ||
                    (secretNeeded && clientSecret.trim().length < 8)
                  }
                >
                  {app.clientId ? 'Check and replace' : `Check with ${name.company} and save`}
                </button>
                {app.clientId && !credential && (
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() =>
                      void act(
                        (by) => forgetOwnApp(provider, by),
                        `The ${name.company} app is removed from the keychain.`,
                      )
                    }
                  >
                    Remove from the keychain
                  </button>
                )}
              </div>
            </form>
          ) : (
            <p className="text-slate-600">{app.cannotSaveReason}</p>
          )}
          {nav}
        </div>
      )}

      {step === 4 && (
        <div className="space-y-2">
          {credential?.profile ? (
            <div className={warnings.length > 0 ? warn : ok}>
              <p>
                Connected to <strong>{credential.profile.name}</strong>
                {credential.profile.handle && (
                  <>
                    {' '}
                    (
                    {credential.profile.handle.startsWith('@')
                      ? credential.profile.handle
                      : `@${credential.profile.handle}`}
                    )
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
              Log in with the {name.company} account the posts go to, and allow every permission the
              login asks for. You come back here afterwards.
            </p>
          )}
          {!ready && <p className={warn}>Still needed on this server: {app.missing.join(', ')}.</p>}
          {!hereOk && <p className={warn}>Open {goTo} to connect: the login comes back there.</p>}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primary}
              disabled={busy || !ready || !hereOk}
              onClick={() =>
                void act(async (by) => {
                  window.location.assign(await startOwnAppLogin(provider, by));
                  return undefined;
                })
              }
            >
              {credential ? name.login.replace('Connect', 'Reconnect') : name.login}
            </button>
            {credential && (
              <>
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void act(() => checkOwnApp(provider), `Checked with ${name.company}.`)
                  }
                >
                  Check the login now
                </button>
                <button
                  type="button"
                  className="rounded border border-red-300 px-3 py-1 text-red-900"
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Disconnect ${name.platform}? The stored tokens are deleted and ${name.platform} goes back to posting by hand.`,
                      )
                    ) {
                      void act((by) => disconnectOwnApp(provider, by), 'Disconnected.');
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
              {credential.refreshable
                ? `The tool renews the access token by itself.`
                : `This login cannot be renewed by the tool${credential.expiresAt ? `: it expires on ${credential.expiresAt.slice(0, 10)}` : ''}.`}{' '}
              Checked daily; last checked{' '}
              {credential.lastCheckedAt
                ? new Date(credential.lastCheckedAt).toLocaleString()
                : 'never'}
              .
            </p>
          )}
          {nav}
        </div>
      )}

      {step === 5 && (
        <div className="space-y-2">
          <p>
            Read-only checks: the login, its permissions and the account. Nothing is created or
            published.
            {provider === 'x' &&
              ' Reading the account may be billed by X as a user read; the daily check does not read it.'}
          </p>
          <button
            type="button"
            className={primary}
            disabled={busy || !credential}
            onClick={() =>
              void act(async () => {
                setTest(await testOwnApp(provider));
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
          <p className="text-slate-600">
            Then turn {name.platform} to API mode under Platforms, below: that is allowed only while
            the connection is healthy. Nothing is published until the server’s PUBLISHING_ENABLED
            switch is on
            {data.publishingEnabled ? ' (it is on)' : ' (it is off: see the README)'}.
            {provider === 'x' && ` Each post costs ${xPrice} at X’s listed prices.`}
            {provider === 'google' && (
              <>
                {' '}
                A vertical video up to 3 minutes long shows as a Short (
                <Doc href={OWN_APP_DOCS.google.shorts}>YouTube’s help</Doc>).
              </>
            )}
          </p>
          {nav}
        </div>
      )}
    </section>
  );
}
