import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type {
  ConnectionCheck,
  ConnectionTestResponse,
  OwnAppPlatform,
  OwnAppProvider,
  OwnAppSetup,
  ProfileAccount,
} from '@social-autopilot/core';
import {
  EXPIRY_WARNING_DAYS,
  OWN_APP_PLATFORM,
  OWN_APP_PROVIDERS,
  X_POST_PRICES,
} from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import type { AppCredentialRow } from '../store/index.js';
import {
  StoreError,
  createOauthSession,
  deleteCredential,
  deleteOauthSession,
  findOauthSessionByState,
  getAppCredential,
  listCredentials,
  replaceAppTokens,
  saveCredential,
  updateCredentialHealth,
} from '../store/index.js';
import type { SecretStore, UnavailableStore } from '../secrets/store.js';
import { isUnavailable } from '../secrets/store.js';
import type { AppHttp } from './apps/http.js';
import type { OwnAppClient, OwnAppSpec, TokenSet } from './apps/oauth.js';
import { OWN_APP_SPECS } from './apps/oauth.js';
import { GraphError } from './meta/graph.js';
import { pkceChallenge, randomToken, sha256Hex } from './meta/oauth.js';
import { describeError, redactValues } from './redact.js';
import type { TokenCipher } from './tokenCrypto.js';
import { credentialContext, refreshTokenContext, sessionContext } from './tokenCrypto.js';

/**
 * The company's own YouTube, LinkedIn and X apps (issue #46, part C), built exactly like the own
 * Meta app of part B (connections.ts): the client id and secret saved from the Connections page
 * into the keychain after a check with the platform (the environment always wins), the login in
 * the person's browser and back to this server, `state` and PKCE bound to the browser that
 * started it, the code exchanged here, the tokens stored only encrypted, a read-only test, and
 * a daily health check that renews a token where the platform allows it. Nothing of Muovi Tech
 * is involved, there is no relay and no browser automation. Posting by hand stays the default.
 *
 * Tokens are decrypted only in memory, to call the platform, and never returned, logged or put
 * in an error message.
 */

export interface OwnAppConfig {
  clientId: string | null;
  clientSecret: string | null;
  redirectUri: string | null;
  source: 'environment' | 'keychain' | null;
}

export type OwnAppsConfig = Record<OwnAppProvider, OwnAppConfig>;

export const emptyOwnApps = (): OwnAppsConfig => ({
  google: { clientId: null, clientSecret: null, redirectUri: null, source: null },
  linkedin: { clientId: null, clientSecret: null, redirectUri: null, source: null },
  x: { clientId: null, clientSecret: null, redirectUri: null, source: null },
});

export interface PlatformHealthLike {
  health: 'not_connected' | 'healthy' | 'expiring' | 'unhealthy';
  warnings: string[];
  missingScopes: string[];
}

const DAY_MS = 86_400_000;
const day = (date: Date) => date.toISOString().slice(0, 10);
/** An access token closer than this to its expiry is renewed before it is used. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
export const OWN_OAUTH_SESSION_SECONDS = 15 * 60;

const PLATFORM_NAME: Record<OwnAppProvider, string> = {
  google: 'YouTube',
  linkedin: 'LinkedIn',
  x: 'X',
};

/** An own app's health from its credential (pure; tested on its own). */
export function appHealth(
  provider: OwnAppProvider,
  credential: AppCredentialRow | null,
  now: Date,
): PlatformHealthLike {
  if (!credential) return { health: 'not_connected', warnings: [], missingScopes: [] };
  const spec = OWN_APP_SPECS[provider];
  const name = PLATFORM_NAME[provider];
  const warnings: string[] = [];
  let unhealthy = false;
  // An empty list means the platform's answer did not say (X may not): not counted as missing.
  const missingScopes =
    credential.scopes.length === 0
      ? []
      : spec.required.filter((s) => !credential.scopes.includes(s));
  if (credential.status === 'revoked') {
    unhealthy = true;
    warnings.push(
      `${name} no longer accepts the login${credential.lastError ? ` (${credential.lastError})` : ''}; connect again`,
    );
  } else if (credential.status === 'error') {
    unhealthy = true;
    warnings.push(`The ${name} login cannot be used: ${credential.lastError ?? 'unknown error'}`);
  }
  const refreshable = credential.refreshTokenCiphertext !== null;
  // A login the tool renews by itself lasts as long as its refresh token; otherwise as long as
  // the access token (LinkedIn: 60 days).
  const expiry = refreshable ? credential.refreshTokenExpiresAt : credential.expiresAt;
  if (credential.status === 'expired' || (expiry && expiry.getTime() <= now.getTime())) {
    unhealthy = true;
    warnings.push(`The ${name} login expired${expiry ? ` on ${day(expiry)}` : ''}; connect again`);
  } else if (expiry) {
    const days = Math.ceil((expiry.getTime() - now.getTime()) / DAY_MS);
    const [first = 14, last = 3] = EXPIRY_WARNING_DAYS;
    const why =
      provider === 'google' && refreshable
        ? ' (Google gives an app in "Testing" status 7 days)'
        : provider === 'linkedin'
          ? ' (LinkedIn logins last 60 days and cannot be renewed by this app)'
          : '';
    if (days <= last) {
      warnings.push(
        `The ${name} login expires in ${days} day(s), on ${day(expiry)}${why}: connect again now`,
      );
    } else if (days <= first) {
      warnings.push(`The ${name} login expires in ${days} days, on ${day(expiry)}${why}`);
    }
  }
  if (missingScopes.length > 0) {
    unhealthy = true;
    warnings.push(
      `Missing permission(s) for ${name}: ${missingScopes.join(', ')}; connect again and allow them`,
    );
  }
  if (unhealthy) return { health: 'unhealthy', warnings, missingScopes };
  return { health: warnings.length > 0 ? 'expiring' : 'healthy', warnings, missingScopes };
}

const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

export interface OwnAppsDeps {
  db: Kysely<Database>;
  brandId: string;
  cipher: TokenCipher | null;
  /** The client ids, secrets and redirect addresses; updated in place when the page saves one. */
  apps: OwnAppsConfig;
  http: AppHttp;
  secrets?: SecretStore | UnavailableStore | null;
  log?: (message: string) => void;
  now?: () => Date;
}

export interface OwnAppAccess {
  ok: true;
  credential: AppCredentialRow;
  token: string;
  profile: ProfileAccount;
  health: PlatformHealthLike;
}

export interface OwnApps {
  /** What each app needs and has, for the Connections page. No secret. */
  setupView(): OwnAppSetup[];
  /** The setting names one app still needs; empty when it can connect. */
  missing(provider: OwnAppProvider): string[];
  credential(provider: OwnAppProvider): Promise<AppCredentialRow | null>;
  health(provider: OwnAppProvider, credential: AppCredentialRow | null): PlatformHealthLike;
  saveApp(
    provider: OwnAppProvider,
    input: { clientId: string; clientSecret?: string | undefined; by: string },
  ): Promise<string>;
  forgetApp(provider: OwnAppProvider, by: string): Promise<void>;
  redirectUri(provider: OwnAppProvider): string | null;
  startOauth(
    provider: OwnAppProvider,
    by: string,
  ): Promise<{ url: string; binding: string; maxAgeSeconds: number }>;
  completeOauth(
    provider: OwnAppProvider,
    input: { code?: string | undefined; state?: string | undefined; binding?: string | undefined },
  ): Promise<ProfileAccount>;
  testConnection(provider: OwnAppProvider): Promise<ConnectionTestResponse>;
  /** The daily check: renews or inspects each login, records what it learned. */
  checkHealth(): Promise<void>;
  disconnect(provider: OwnAppProvider, by: string): Promise<void>;
  /** A usable access token for publishing, renewed first when it is about to expire. */
  access(platform: OwnAppPlatform): Promise<OwnAppAccess | { ok: false; reason: string }>;
  markRevoked(credentialId: string, reason: string): Promise<void>;
}

const providerOfPlatform = (platform: OwnAppPlatform): OwnAppProvider =>
  OWN_APP_PROVIDERS.find((p) => OWN_APP_PLATFORM[p] === platform) as OwnAppProvider;

export function isLoopbackRedirect(uri: string | null | undefined): boolean {
  if (!uri) return false;
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function createOwnApps(deps: OwnAppsDeps): OwnApps {
  const { db, brandId, http } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  /** Checked with the platform since saved, in this process. */
  const checked = new Set<OwnAppProvider>();

  const spec = (provider: OwnAppProvider): OwnAppSpec => OWN_APP_SPECS[provider];

  const missing = (provider: OwnAppProvider): string[] => {
    const app = deps.apps[provider];
    const s = spec(provider);
    return [
      ...(deps.cipher ? [] : ['TOKEN_ENCRYPTION_KEY']),
      ...(app.clientId ? [] : [s.settings.id]),
      ...(s.secretRequired && !app.clientSecret ? [s.settings.secret] : []),
      ...(app.redirectUri ? [] : [s.settings.redirect]),
    ];
  };

  const cannotSaveReason = (provider: OwnAppProvider): string | null => {
    const s = spec(provider);
    if (deps.apps[provider].source === 'environment') {
      return `${s.settings.id} or ${s.settings.secret} is set in the environment, which always wins; change it there.`;
    }
    if (!deps.secrets) return `This server reads the ${s.name} app from the environment only.`;
    if (isUnavailable(deps.secrets)) {
      return `${deps.secrets.unavailable}; set ${s.settings.id} and ${s.settings.secret} in the environment instead.`;
    }
    return null;
  };

  const client = (provider: OwnAppProvider): OwnAppClient => {
    const app = deps.apps[provider];
    const gaps = missing(provider);
    if (gaps.length > 0 || !app.clientId || !app.redirectUri || !deps.cipher) {
      throw new StoreError(
        'conflict',
        `the ${PLATFORM_NAME[provider]} app is not set up on this server; missing: ${gaps.join(', ')}`,
      );
    }
    return { clientId: app.clientId, clientSecret: app.clientSecret, redirectUri: app.redirectUri };
  };

  const requireCipher = (): TokenCipher => {
    if (!deps.cipher) throw new StoreError('conflict', 'TOKEN_ENCRYPTION_KEY is not set');
    return deps.cipher;
  };

  const refusal = (what: string, error: unknown, secrets: (string | null | undefined)[] = []) => {
    const message = redactValues(describeError(error), secrets);
    if (error instanceof GraphError && error.transient) {
      return new StoreError(
        'conflict',
        `${what}: the platform is not answering right now (${message}); try again`,
      );
    }
    return new StoreError('invalid', `${what}: ${message}`);
  };

  const open = (credential: AppCredentialRow, cipher: TokenCipher) => {
    const provider = credential.provider;
    const token = cipher.open(
      { keyId: credential.keyId, ciphertext: credential.ciphertext },
      credentialContext(brandId, provider),
    );
    const refresh = credential.refreshTokenCiphertext
      ? cipher.open(
          { keyId: credential.keyId, ciphertext: credential.refreshTokenCiphertext },
          refreshTokenContext(brandId, provider),
        )
      : null;
    return { token, refresh };
  };

  /** Renews the access token and stores the new one; returns it. */
  async function renew(credential: AppCredentialRow, cipher: TokenCipher, refresh: string) {
    const provider = credential.provider;
    const tokens = await spec(provider).refresh(http, client(provider), refresh, now().getTime());
    const sealed = cipher.seal(tokens.accessToken, credentialContext(brandId, provider));
    let newRefresh: { ciphertext: string; expiresAt: Date | null } | null = null;
    if (tokens.refreshToken) {
      const r = cipher.seal(tokens.refreshToken, refreshTokenContext(brandId, provider));
      newRefresh = { ciphertext: r.ciphertext, expiresAt: tokens.refreshExpiresAt };
    }
    if (sealed.keyId !== credential.keyId) {
      // The key changed since the row was written: a rotation must run first.
      throw new StoreError('conflict', 'the encryption key changed; run the token rotation first');
    }
    await replaceAppTokens(db, {
      id: credential.id,
      keyId: credential.keyId,
      ciphertext: sealed.ciphertext,
      expiresAt: tokens.expiresAt,
      ...(tokens.scopes ? { scopes: tokens.scopes } : {}),
      ...(newRefresh ? { refreshToken: newRefresh } : {}),
    });
    return tokens;
  }

  const health = (provider: OwnAppProvider, credential: AppCredentialRow | null) =>
    appHealth(provider, credential, now());

  return {
    missing,
    health,
    credential: (provider) => getAppCredential(db, brandId, provider),
    redirectUri: (provider) => deps.apps[provider].redirectUri,

    setupView() {
      return OWN_APP_PROVIDERS.map((provider) => {
        const app = deps.apps[provider];
        const reason = cannotSaveReason(provider);
        return {
          provider,
          platform: OWN_APP_PLATFORM[provider],
          clientId: app.clientId,
          hasClientSecret: app.clientSecret !== null,
          source: app.clientId ? app.source : null,
          canSave: reason === null,
          cannotSaveReason: reason,
          redirectUri: app.redirectUri,
          localRedirect: isLoopbackRedirect(app.redirectUri),
          missing: missing(provider),
          checked: checked.has(provider),
        };
      });
    },

    async saveApp(provider, { clientId, clientSecret, by }) {
      const s = spec(provider);
      const reason = cannotSaveReason(provider);
      const store = deps.secrets;
      if (reason || !store || isUnavailable(store)) {
        throw new StoreError('conflict', reason ?? `no keychain to save the ${s.name} app in`);
      }
      if (s.secretRequired && !clientSecret) {
        throw new StoreError('invalid', `the ${s.name} app needs its client secret too`);
      }
      const current = deps.apps[provider].clientId;
      const connected = (await listCredentials(db, provider)).length > 0;
      if (connected && current && current !== clientId) {
        throw new StoreError(
          'conflict',
          `${PLATFORM_NAME[provider]} is connected through another app: disconnect first, then save the new one`,
        );
      }
      const redirectUri = deps.apps[provider].redirectUri;
      let result;
      try {
        result = await s.checkClient(http, {
          clientId,
          clientSecret: clientSecret ?? null,
          redirectUri: redirectUri ?? 'http://127.0.0.1/',
        });
      } catch (error) {
        throw refusal(`the ${s.name} client id and secret could not be checked`, error, [
          clientSecret,
        ]);
      }
      if (result.ok === false) throw new StoreError('invalid', result.reason);
      try {
        await store.set(s.settings.id, clientId);
        if (clientSecret) await store.set(s.settings.secret, clientSecret);
        else await store.delete(s.settings.secret);
      } catch (error) {
        await store.delete(s.settings.id).catch(() => false);
        throw new StoreError(
          'conflict',
          `the keychain could not save the ${s.name} app: ${redactValues(describeError(error), [clientSecret])}`,
        );
      }
      deps.apps[provider] = {
        clientId,
        clientSecret: clientSecret ?? null,
        redirectUri,
        source: 'keychain',
      };
      if (result.ok) checked.add(provider);
      else checked.delete(provider);
      log(`connections: ${s.name} app ${clientId} saved in the keychain by ${by}`);
      return result.ok ? result.detail : `Saved. ${result.detail}`;
    },

    async forgetApp(provider, by) {
      const s = spec(provider);
      const reason = cannotSaveReason(provider);
      const store = deps.secrets;
      if (reason || !store || isUnavailable(store)) {
        throw new StoreError('conflict', reason ?? `no keychain to remove the ${s.name} app from`);
      }
      if ((await listCredentials(db, provider)).length > 0) {
        throw new StoreError(
          'conflict',
          `disconnect ${PLATFORM_NAME[provider]} first (on every brand connected through it): the connection uses this app`,
        );
      }
      await store.delete(s.settings.id);
      await store.delete(s.settings.secret);
      deps.apps[provider] = {
        clientId: null,
        clientSecret: null,
        redirectUri: deps.apps[provider].redirectUri,
        source: null,
      };
      checked.delete(provider);
      log(`connections: ${s.name} app removed from the keychain by ${by}`);
    },

    async startOauth(provider, by) {
      const c = client(provider);
      const cipher = requireCipher();
      const id = randomUUID();
      const state = randomToken();
      const binding = randomToken();
      const verifier = randomToken(48);
      const sealed = cipher.seal(verifier, sessionContext(id, 'verifier'));
      await createOauthSession(db, {
        id,
        brandId,
        provider,
        stateHash: sha256Hex(state),
        bindingHash: sha256Hex(binding),
        nonce: randomToken(16),
        keyId: sealed.keyId,
        verifierCiphertext: sealed.ciphertext,
        by,
      });
      return {
        url: spec(provider).authorizeUrl(c, { state, codeChallenge: pkceChallenge(verifier) }),
        binding,
        maxAgeSeconds: OWN_OAUTH_SESSION_SECONDS,
      };
    },

    async completeOauth(provider, { code, state, binding }) {
      const c = client(provider);
      const cipher = requireCipher();
      const s = spec(provider);
      if (!state)
        throw new StoreError('invalid', 'the login came back without its state; start again');
      const session = await findOauthSessionByState(db, sha256Hex(state));
      if (!session || session.brandId !== brandId || session.provider !== provider) {
        throw new StoreError(
          'invalid',
          'the login state does not match any login started here; start again',
        );
      }
      if (!binding || !sameHash(sha256Hex(binding), session.bindingHash)) {
        throw new StoreError(
          'invalid',
          'the login state belongs to another browser; start again here',
        );
      }
      // Used once, whatever happens next.
      await deleteOauthSession(db, session.id);
      if (session.expiresAt.getTime() < now().getTime()) {
        throw new StoreError('invalid', 'the login took longer than 15 minutes; start it again');
      }
      if (session.status !== 'started') {
        throw new StoreError('invalid', 'this login was already used; start it again');
      }
      if (!code) throw new StoreError('invalid', `the ${s.name} login was cancelled or refused`);
      let tokens: TokenSet | null = null;
      try {
        const verifier = cipher.open(
          { keyId: session.keyId, ciphertext: session.verifierCiphertext },
          sessionContext(session.id, 'verifier'),
        );
        tokens = await s.exchange(http, c, { code, codeVerifier: verifier, now: now().getTime() });
        const profile = await s.profile(http, tokens.accessToken);
        const sealed = cipher.seal(tokens.accessToken, credentialContext(brandId, provider));
        const refresh = tokens.refreshToken
          ? cipher.seal(tokens.refreshToken, refreshTokenContext(brandId, provider))
          : null;
        await saveCredential(db, {
          brandId,
          provider,
          platforms: [OWN_APP_PLATFORM[provider]],
          method: 'oauth',
          keyId: sealed.keyId,
          ciphertext: sealed.ciphertext,
          account: profile,
          scopes: tokens.scopes ?? [],
          expiresAt: tokens.expiresAt,
          dataAccessExpiresAt: null,
          refreshToken: refresh
            ? { ciphertext: refresh.ciphertext, expiresAt: tokens.refreshExpiresAt }
            : null,
          by: session.createdBy,
        });
        log(
          `connections: ${PLATFORM_NAME[provider]} connected as ${profile.name} by ${session.createdBy}`,
        );
        return profile;
      } catch (error) {
        if (error instanceof StoreError) throw error;
        throw refusal(`the ${s.name} login could not be completed`, error, [
          code,
          tokens?.accessToken,
          tokens?.refreshToken,
        ]);
      }
    },

    async testConnection(provider) {
      const s = spec(provider);
      const cipher = deps.cipher;
      const credential = await getAppCredential(db, brandId, provider);
      if (!cipher || !credential) {
        throw new StoreError('conflict', `connect ${PLATFORM_NAME[provider]} first`);
      }
      const c = client(provider);
      const checks: ConnectionCheck[] = [];
      const secrets: (string | null)[] = [];
      const fail = (error: unknown) => redactValues(describeError(error), secrets);
      let opened: { token: string; refresh: string | null };
      try {
        opened = open(credential, cipher);
      } catch (error) {
        throw new StoreError(
          'conflict',
          `the stored token cannot be read: ${describeError(error)}`,
        );
      }
      secrets.push(opened.token, opened.refresh);
      let token = opened.token;
      let scopes: string[] | null = credential.scopes.length > 0 ? credential.scopes : null;

      // The token: renewed (Google, X) or inspected (LinkedIn); nothing is posted.
      try {
        if (opened.refresh) {
          const tokens = await renew(credential, cipher, opened.refresh);
          secrets.push(tokens.accessToken, tokens.refreshToken);
          token = tokens.accessToken;
          scopes = tokens.scopes ?? scopes;
          checks.push({
            id: 'token',
            label: 'Login',
            ok: true,
            detail: `${s.name} renewed the access token${tokens.expiresAt ? ` (valid until ${tokens.expiresAt.toISOString()})` : ''}; the tool renews it by itself.`,
          });
        } else if (s.inspect) {
          const info = await s.inspect(http, c, opened.token);
          scopes = info.scopes ?? scopes;
          checks.push({
            id: 'token',
            label: 'Login',
            ok: info.active,
            detail: info.active
              ? `${s.name} says the login is active${info.expiresAt ? ` until ${day(info.expiresAt)}` : ''}. It cannot be renewed by this app: connect again before then.`
              : `${s.name} says the login is ${info.status ?? 'not active'}. Connect again.`,
          });
        }
      } catch (error) {
        checks.push({ id: 'token', label: 'Login', ok: false, detail: fail(error) });
      }

      const missingScopes = scopes ? s.required.filter((r) => !scopes.includes(r)) : [];
      checks.push({
        id: 'permissions',
        label: 'Permissions',
        ok: missingScopes.length === 0,
        detail:
          missingScopes.length > 0
            ? `Missing: ${missingScopes.join(', ')}. Connect again and allow every permission the login asks for.`
            : scopes
              ? `Granted: ${scopes.join(', ')}.`
              : `${s.name} did not list the permissions it granted; publishing will show if one is missing.`,
      });

      try {
        const profile = await s.profile(http, token);
        const same = profile.id === credential.profile.id;
        checks.push({
          id: 'account',
          label:
            provider === 'google'
              ? 'YouTube channel'
              : provider === 'linkedin'
                ? 'LinkedIn profile'
                : 'X account',
          ok: same,
          detail: same
            ? `Reachable: ${profile.name}${profile.handle ? ` (${profile.handle.startsWith('@') ? '' : '@'}${profile.handle})` : ''}.`
            : 'The login now answers for another account. Connect again with the right one.',
        });
      } catch (error) {
        checks.push({ id: 'account', label: 'Account', ok: false, detail: fail(error) });
      }

      if (provider === 'google') {
        checks.push({
          id: 'quota',
          label: 'Daily uploads',
          ok: true,
          detail:
            'YouTube gives each project 100 uploads a day by default (videos.insert has its own quota). Uploads from unverified projects are no longer forced private since 2026-11-02.',
        });
      }
      if (provider === 'x') {
        checks.push({
          id: 'cost',
          label: 'Cost',
          ok: true,
          detail: `X bills per use: $${X_POST_PRICES.postUsd} per post, $${X_POST_PRICES.postWithUrlUsd.toFixed(2)} with a URL (X's pricing page, ${X_POST_PRICES.checked}); a thread is one post per part. Reading the account for this test may be billed as a user read.`,
        });
      }
      const result = {
        ok: checks.every((ch) => ch.ok),
        checks: checks.map((ch) => ({ ...ch, detail: redactValues(ch.detail, secrets) })),
        checkedAt: now().toISOString(),
      };
      log(`connections: ${s.name} connection test ${result.ok ? 'passed' : 'found problems'}`);
      return result;
    },

    async checkHealth() {
      const cipher = deps.cipher;
      if (!cipher) return;
      for (const provider of OWN_APP_PROVIDERS) {
        const credential = await getAppCredential(db, brandId, provider);
        if (!credential) continue;
        const s = spec(provider);
        if (missing(provider).length > 0) {
          log(
            `connections: ${s.name} health check skipped, missing ${missing(provider).join(', ')}`,
          );
          continue;
        }
        let opened: { token: string; refresh: string | null };
        try {
          opened = open(credential, cipher);
        } catch (error) {
          await updateCredentialHealth(db, credential.id, {
            status: 'error',
            checked: true,
            lastError: describeError(error),
          });
          continue;
        }
        const secrets = [opened.token, opened.refresh];
        try {
          if (opened.refresh) {
            const tokens = await renew(credential, cipher, opened.refresh);
            secrets.push(tokens.accessToken, tokens.refreshToken);
          } else if (s.inspect) {
            const info = await s.inspect(http, client(provider), opened.token);
            await updateCredentialHealth(db, credential.id, {
              status: info.active ? 'valid' : info.status === 'expired' ? 'expired' : 'revoked',
              ...(info.scopes ? { scopes: info.scopes } : {}),
              ...(info.expiresAt ? { expiresAt: info.expiresAt } : {}),
              checked: true,
              success: info.active,
              lastError: info.active
                ? null
                : `${s.name} says the login is ${info.status ?? 'not active'}`,
            });
          } else {
            await updateCredentialHealth(db, credential.id, {
              status: credential.status,
              checked: true,
            });
          }
        } catch (error) {
          const message = redactValues(describeError(error), secrets);
          const refused = error instanceof GraphError && error.kind === 'token';
          await updateCredentialHealth(db, credential.id, {
            status: refused ? 'revoked' : credential.status,
            checked: true,
            lastError: refused ? message : `health check failed: ${message}`,
          });
        }
        const after = await getAppCredential(db, brandId, provider);
        const h = health(provider, after);
        if (h.warnings.length > 0) {
          log(`connections: WARNING ${PLATFORM_NAME[provider]}: ${h.warnings.join('; ')}`);
        }
      }
    },

    async disconnect(provider, by) {
      const s = spec(provider);
      const credential = await getAppCredential(db, brandId, provider);
      if (credential && deps.cipher && s.revoke && missing(provider).length === 0) {
        // Best effort: the token is deleted here whatever the platform answers.
        try {
          const opened = open(credential, deps.cipher);
          await s.revoke(http, client(provider), opened.refresh ?? opened.token);
        } catch (error) {
          log(
            `connections: ${s.name} did not confirm the revocation: ${redactValues(describeError(error), [])}`,
          );
        }
      }
      await deleteCredential(db, {
        brandId,
        provider,
        platforms: [OWN_APP_PLATFORM[provider]],
        by,
      });
      log(`connections: ${PLATFORM_NAME[provider]} disconnected by ${by}; it is manual again`);
    },

    async access(platform) {
      const provider = providerOfPlatform(platform);
      const cipher = deps.cipher;
      if (!cipher) return { ok: false, reason: 'TOKEN_ENCRYPTION_KEY is not set' };
      const gaps = missing(provider);
      if (gaps.length > 0)
        return {
          ok: false,
          reason: `the ${PLATFORM_NAME[provider]} app is not set up: missing ${gaps.join(', ')}`,
        };
      let credential = await getAppCredential(db, brandId, provider);
      if (!credential) return { ok: false, reason: `${platform} is not connected` };
      let h = health(provider, credential);
      if (h.health === 'unhealthy') {
        return {
          ok: false,
          reason: `the ${platform} connection is not healthy: ${h.warnings.join('; ')}`,
        };
      }
      try {
        const opened = open(credential, cipher);
        let token = opened.token;
        const due =
          credential.expiresAt === null ||
          credential.expiresAt.getTime() - now().getTime() < REFRESH_MARGIN_MS;
        if (opened.refresh && due) {
          try {
            token = (await renew(credential, cipher, opened.refresh)).accessToken;
          } catch (error) {
            if (error instanceof GraphError && error.kind === 'token') {
              await updateCredentialHealth(db, credential.id, {
                status: 'revoked',
                lastError: redactValues(describeError(error), [opened.refresh, opened.token]),
              });
            }
            throw error;
          }
          credential = (await getAppCredential(db, brandId, provider)) ?? credential;
          h = health(provider, credential);
        } else if (!opened.refresh && credential.expiresAt && credential.expiresAt <= now()) {
          return { ok: false, reason: `the ${platform} login expired; connect again` };
        }
        return { ok: true, credential, token, profile: credential.profile, health: h };
      } catch (error) {
        if (error instanceof GraphError && error.transient) throw error;
        return { ok: false, reason: redactValues(describeError(error), []) };
      }
    },

    async markRevoked(credentialId, reason) {
      await updateCredentialHealth(db, credentialId, { status: 'revoked', lastError: reason });
    },
  };
}
