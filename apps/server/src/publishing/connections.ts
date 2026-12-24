import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type {
  CatalogSong,
  Connection,
  ConnectionCheck,
  ConnectionHealth,
  ConnectionTestResponse,
  ConnectionsResponse,
  OauthSessionResponse,
  Platform,
  PublishMode,
  SaveMetaAppResponse,
} from '@social-autopilot/core';
import {
  CONNECTIONS_ISSUE_URL,
  EXPIRY_WARNING_DAYS,
  META_PLATFORMS,
  OWN_APP_PROVIDERS,
  hasApiMode,
  isMetaPlatform,
  ownAppProviderOf,
} from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import type { AppCredentialRow, CredentialRow } from '../store/index.js';
import {
  StoreError,
  authorizeOauthSession,
  createOauthSession,
  deleteCredential,
  deleteOauthSession,
  dropUserToken,
  findOauthSessionByState,
  getBrandPause,
  getCredential,
  getOauthSession,
  listConnections,
  listCredentials,
  saveCredential,
  setBrandPause,
  setConnectionMode,
  setConnectionPause,
  updateCredentialHealth,
} from '../store/index.js';
import type { SecretStore, UnavailableStore } from '../secrets/store.js';
import { isUnavailable } from '../secrets/store.js';
import type { AppHttp } from './apps/http.js';
import { createAppHttp } from './apps/http.js';
import { readCatalogSong, searchCatalogSongs } from './meta/audio.js';
import type { GraphClient } from './meta/graph.js';
import { GraphError } from './meta/graph.js';
import type { MetaApp } from './meta/oauth.js';
import {
  REQUIRED_SCOPES,
  authorizeUrl,
  checkAppCredentials,
  debugToken,
  exchangeCode,
  listManagedPages,
  longLivedUserToken,
  pageOfToken,
  pkceChallenge,
  randomToken,
  readInstagramAccount,
  readPublishingLimit,
  sha256Hex,
} from './meta/oauth.js';
import { describeError, redactValues } from './redact.js';
import type { OwnApps, OwnAppsConfig } from './ownApps.js';
import { createOwnApps, emptyOwnApps } from './ownApps.js';
import type { TokenCipher } from './tokenCrypto.js';
import {
  TokenDecryptError,
  credentialContext,
  sessionContext,
  userTokenContext,
} from './tokenCrypto.js';

/**
 * The Connections page's logic (issue #23): per platform the mode (manual by default, API for
 * Instagram and Facebook), the pause, and the Meta credential (Facebook Login or a pasted Page
 * token), its health and disconnecting. Tokens are decrypted only in memory, to call Meta, and
 * never returned, logged or put in an error message.
 */

const DAY_MS = 86_400_000;

/**
 * What the API mode needs from the environment; the names of what is missing. When the
 * company saves its own Meta app on the Connections page (issue #46), `meta` is set and
 * `missing` is updated in place, so the publisher, which holds the same array, sees it.
 */
export interface PublishingSetup {
  cipher: TokenCipher | null;
  meta: MetaApp | null;
  publicMedia: boolean;
  missing: string[];
  /** META_REDIRECT_URI, known even before the app is set up: the setup shows it. */
  redirectUri?: string | null;
  /** Where META_APP_ID and META_APP_SECRET came from; the environment cannot be changed here. */
  metaAppSource?: 'environment' | 'keychain' | null;
  /**
   * The company's own YouTube, LinkedIn and X apps (issue #46, part C): client ids, secrets and
   * redirect addresses, updated in place when the Connections page saves one. Their needs are
   * their own (ownApps.ts): `missing` above is the Meta connection's only.
   */
  ownApps?: OwnAppsConfig;
}

export const META_APP_NAMES = ['META_APP_ID', 'META_APP_SECRET'] as const;

export interface ConnectionsDeps {
  db: Kysely<Database>;
  brandId: string;
  setup: PublishingSetup;
  graph: GraphClient;
  /**
   * Where the Connections page saves the company's App ID and App secret: the system keychain
   * of the local app. Without it (Docker, tests that do not set it) they come from the
   * environment only.
   */
  secrets?: SecretStore | UnavailableStore | null;
  publishingEnabled: boolean;
  disabledPlatforms: readonly Platform[];
  /** The HTTP client of the own YouTube, LinkedIn and X apps (a fake one in tests). */
  http?: AppHttp;
  log?: (message: string) => void;
  now?: () => Date;
}

export interface PlatformHealth {
  health: ConnectionHealth;
  warnings: string[];
  missingScopes: string[];
}

const day = (date: Date) => date.toISOString().slice(0, 10);

/** A platform's health from its credential (pure; tested on its own). */
export function platformHealth(
  platform: Platform,
  credential: CredentialRow | null,
  now: Date,
): PlatformHealth {
  if (!isMetaPlatform(platform) || !credential) {
    return { health: 'not_connected', warnings: [], missingScopes: [] };
  }
  const warnings: string[] = [];
  const missingScopes = REQUIRED_SCOPES[platform].filter((s) => !credential.scopes.includes(s));
  let unhealthy = false;
  if (credential.status === 'revoked') {
    unhealthy = true;
    warnings.push(
      `Meta no longer accepts the token (revoked${credential.lastError ? `: ${credential.lastError}` : ''}); connect again`,
    );
  } else if (credential.status === 'error') {
    unhealthy = true;
    warnings.push(`The token cannot be used: ${credential.lastError ?? 'unknown error'}`);
  }
  const expiry = credential.expiresAt;
  if (credential.status === 'expired' || (expiry && expiry.getTime() <= now.getTime())) {
    unhealthy = true;
    warnings.push(`The token expired${expiry ? ` on ${day(expiry)}` : ''}; connect again`);
  } else if (expiry) {
    const days = Math.ceil((expiry.getTime() - now.getTime()) / DAY_MS);
    const [first = 14, last = 3] = EXPIRY_WARNING_DAYS;
    if (days <= last)
      warnings.push(`The token expires in ${days} day(s), on ${day(expiry)}: connect again now`);
    else if (days <= first) warnings.push(`The token expires in ${days} days, on ${day(expiry)}`);
  }
  const dataAccess = credential.dataAccessExpiresAt;
  if (dataAccess && dataAccess.getTime() <= now.getTime()) {
    unhealthy = true;
    warnings.push(`Meta's data access for this app expired on ${day(dataAccess)}; connect again`);
  }
  if (missingScopes.length > 0) {
    unhealthy = true;
    warnings.push(`Missing permission(s) for ${platform}: ${missingScopes.join(', ')}`);
  }
  if (platform === 'instagram' && !credential.account.igUserId) {
    unhealthy = true;
    warnings.push(
      `The Page ${credential.account.pageName} has no linked Instagram professional account`,
    );
  }
  if (unhealthy) return { health: 'unhealthy', warnings, missingScopes };
  return { health: warnings.length > 0 ? 'expiring' : 'healthy', warnings, missingScopes };
}

/** Whether the redirect is plain http on this computer (development mode only, at Meta). */
export function isLocalRedirect(uri: string | null | undefined): boolean {
  if (!uri) return false;
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/** The catalog songs' side of a credential: the user token Facebook Login gave. */
export function catalogAudioState(
  credential: CredentialRow,
  now: Date,
): { available: boolean; expiresAt: string | null; reason: string | null } {
  const expiresAt = credential.userTokenExpiresAt?.toISOString() ?? null;
  if (credential.method !== 'oauth') {
    return {
      available: false,
      expiresAt: null,
      reason: 'Catalog songs need Facebook Login: a pasted Page token cannot search them.',
    };
  }
  if (!credential.userTokenCiphertext) {
    return {
      available: false,
      expiresAt: null,
      reason: 'Connect again with Facebook to use catalog songs.',
    };
  }
  if (!credential.account.igUserId) {
    return {
      available: false,
      expiresAt,
      reason: 'The Page has no linked Instagram professional account.',
    };
  }
  const expiry = credential.userTokenExpiresAt;
  if (expiry && expiry.getTime() <= now.getTime()) {
    return {
      available: false,
      expiresAt,
      reason: `The Facebook login for catalog songs expired on ${day(expiry)}; connect again.`,
    };
  }
  if (expiry) {
    const days = Math.ceil((expiry.getTime() - now.getTime()) / DAY_MS);
    if (days <= (EXPIRY_WARNING_DAYS[0] ?? 14)) {
      return {
        available: true,
        expiresAt,
        reason: `Catalog songs work until ${day(expiry)}; connect again before then.`,
      };
    }
  }
  return { available: true, expiresAt, reason: null };
}

const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

export interface Connections {
  view(): Promise<ConnectionsResponse>;
  setMode(platform: Platform, mode: PublishMode, by: string): Promise<ConnectionsResponse>;
  setPause(platform: Platform | null, paused: boolean, by: string): Promise<ConnectionsResponse>;
  /** Starts Facebook Login: the dialog URL and the browser binding (an HttpOnly cookie). */
  startOauth(by: string): Promise<{ url: string; binding: string; maxAgeSeconds: number }>;
  /** Facebook sent the person back; returns the session to pick a Page in. */
  completeOauth(input: {
    code?: string | undefined;
    state?: string | undefined;
    binding?: string | undefined;
  }): Promise<string>;
  getSession(id: string, binding: string | undefined): Promise<OauthSessionResponse>;
  selectPage(
    id: string,
    binding: string | undefined,
    pageId: string,
    by: string,
  ): Promise<ConnectionsResponse>;
  pasteToken(token: string, by: string): Promise<ConnectionsResponse>;
  /** The redirect address the login uses, exactly as sent to Facebook. */
  redirectUri(): string | null;
  /** Checks the company's own App ID and App secret with Meta, then keeps them in the keychain. */
  saveMetaApp(input: {
    appId: string;
    appSecret: string;
    by: string;
  }): Promise<SaveMetaAppResponse>;
  /** Removes them from the keychain; refused while connected. */
  forgetMetaApp(by: string): Promise<ConnectionsResponse>;
  /** Read-only checks of the connection: nothing is created or published. */
  testConnection(): Promise<ConnectionTestResponse>;
  /** Searches Instagram's catalog songs (Audio API) with the login's user token. */
  searchSongs(query: string): Promise<CatalogSong[]>;
  /** One catalog song as Meta describes it, or null when Meta does not know it. */
  readSong(audioId: string): Promise<CatalogSong | null>;
  /** debug_token on the brand's credentials; logs the expiry and revocation warnings. */
  checkHealth(): Promise<ConnectionsResponse>;
  disconnect(by: string): Promise<ConnectionsResponse>;
  /** The company's own YouTube, LinkedIn and X apps (issue #46, part C). */
  apps: OwnApps;
  /** The decrypted token and health of a platform's credential, for publishing. */
  credentialFor(platform: Platform): Promise<
    | {
        ok: true;
        credential: CredentialRow;
        token: string;
        /** The login's user token, when there is one and it has not expired (catalog songs). */
        userToken: string | null;
        health: PlatformHealth;
      }
    | { ok: false; reason: string }
  >;
  /** Records a refused call (token revoked or expired) on the credential. */
  markRevoked(credentialId: string, reason: string): Promise<void>;
}

export const OAUTH_SESSION_SECONDS = 15 * 60;

export function createConnections(deps: ConnectionsDeps): Connections {
  const { db, brandId, setup, graph } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  setup.ownApps ??= emptyOwnApps();
  const apps = createOwnApps({
    db,
    brandId,
    cipher: setup.cipher,
    apps: setup.ownApps,
    http: deps.http ?? createAppHttp(),
    secrets: deps.secrets ?? null,
    log,
    now,
  });

  const requireApiSetup = () => {
    if (!setup.cipher || !setup.meta) {
      throw new StoreError(
        'conflict',
        `the API mode is not set up on this server; missing: ${setup.missing.join(', ')}`,
      );
    }
    return { cipher: setup.cipher, meta: setup.meta };
  };

  /** Turns a Graph or decryption error into a refusal with no secret in it. */
  const refusal = (what: string, error: unknown, secrets: (string | null | undefined)[] = []) => {
    const message = redactValues(describeError(error), secrets);
    if (error instanceof GraphError && error.transient) {
      return new StoreError(
        'conflict',
        `${what}: Meta is not answering right now (${message}); try again`,
      );
    }
    return new StoreError('invalid', `${what}: ${message}`);
  };

  /** The App ID saved here but not usable yet (no redirect address on this server). */
  let savedAppId: string | null = null;

  const cannotSaveReason = (): string | null => {
    if (setup.metaAppSource === 'environment') {
      return 'META_APP_ID or META_APP_SECRET is set in the environment, which always wins; change it there.';
    }
    if (!deps.secrets) return 'This server reads the Meta app from the environment only.';
    if (isUnavailable(deps.secrets)) {
      return `${deps.secrets.unavailable}; set META_APP_ID and META_APP_SECRET in the environment instead.`;
    }
    return null;
  };

  const recomputeMissing = () => {
    const app = setup.meta !== null;
    const next = setup.missing.filter(
      (name) => !(META_APP_NAMES as readonly string[]).includes(name),
    );
    if (!app && !savedAppId) next.unshift(...META_APP_NAMES);
    setup.missing.splice(0, setup.missing.length, ...next);
  };

  /** The decrypted tokens of the brand's credential, for read-only checks. */
  const openCredential = (credential: CredentialRow, cipher: TokenCipher) => {
    const token = cipher.open(
      { keyId: credential.keyId, ciphertext: credential.ciphertext },
      credentialContext(brandId, 'meta'),
    );
    let userToken: string | null = null;
    if (credential.userTokenCiphertext) {
      try {
        userToken = cipher.open(
          { keyId: credential.keyId, ciphertext: credential.userTokenCiphertext },
          userTokenContext(brandId, 'meta'),
        );
      } catch {
        userToken = null;
      }
    }
    return { token, userToken };
  };

  /** What catalog songs need: the Instagram account and a user token that has not expired. */
  async function songAccess() {
    const { cipher } = requireApiSetup();
    const credential = await getCredential(db, brandId, 'meta');
    if (!credential) throw new StoreError('conflict', 'connect the Meta account first');
    const state = catalogAudioState(credential, now());
    if (!state.available)
      throw new StoreError('conflict', state.reason ?? 'catalog songs are not available');
    const { userToken } = openCredential(credential, cipher);
    const igUserId = credential.account.igUserId;
    if (!userToken || !igUserId) {
      throw new StoreError('conflict', 'Connect again with Facebook to use catalog songs.');
    }
    return { userToken, igUserId };
  }

  async function view(): Promise<ConnectionsResponse> {
    const [rows, credential, pause, ...appCredentials] = await Promise.all([
      listConnections(db, brandId),
      getCredential(db, brandId, 'meta'),
      getBrandPause(db, brandId),
      ...OWN_APP_PROVIDERS.map((p) => apps.credential(p)),
    ]);
    const at = now();
    const connections: Connection[] = rows.map((row) => {
      const provider = ownAppProviderOf(row.platform);
      if (provider) {
        const own = row.credentialId
          ? ((appCredentials[OWN_APP_PROVIDERS.indexOf(provider)] ??
              null) as AppCredentialRow | null)
          : null;
        const h = apps.health(provider, own);
        return {
          platform: row.platform,
          mode: row.mode,
          apiAvailable: true,
          paused: row.pausedAt !== null,
          pausedBy: row.pausedBy,
          health: h.health,
          warnings: h.warnings,
          credential: own
            ? {
                provider: own.provider,
                method: own.method,
                status: own.status,
                account: null,
                profile: own.profile,
                refreshable: own.refreshTokenCiphertext !== null,
                scopes: own.scopes,
                missingScopes: h.missingScopes,
                expiresAt: own.expiresAt?.toISOString() ?? null,
                dataAccessExpiresAt: null,
                lastCheckedAt: own.lastCheckedAt?.toISOString() ?? null,
                lastSuccessAt: own.lastSuccessAt?.toISOString() ?? null,
                lastError: own.lastError,
                connectedBy: own.connectedBy,
                connectedAt: own.connectedAt.toISOString(),
                catalogAudio: { available: false, expiresAt: null, reason: null },
              }
            : null,
        };
      }
      const cred = isMetaPlatform(row.platform) && row.credentialId ? credential : null;
      const health = platformHealth(row.platform, cred, at);
      return {
        platform: row.platform,
        mode: row.mode,
        apiAvailable: hasApiMode(row.platform),
        paused: row.pausedAt !== null,
        pausedBy: row.pausedBy,
        health: health.health,
        warnings: health.warnings,
        credential: cred
          ? {
              provider: cred.provider,
              method: cred.method,
              status: cred.status,
              account: cred.account,
              profile: null,
              refreshable: false,
              scopes: cred.scopes,
              missingScopes: health.missingScopes,
              expiresAt: cred.expiresAt?.toISOString() ?? null,
              dataAccessExpiresAt: cred.dataAccessExpiresAt?.toISOString() ?? null,
              lastCheckedAt: cred.lastCheckedAt?.toISOString() ?? null,
              lastSuccessAt: cred.lastSuccessAt?.toISOString() ?? null,
              lastError: cred.lastError,
              connectedBy: cred.connectedBy,
              connectedAt: cred.connectedAt.toISOString(),
              catalogAudio: catalogAudioState(cred, at),
            }
          : null,
      };
    });
    return {
      brandId,
      publishingEnabled: deps.publishingEnabled,
      disabledPlatforms: [...deps.disabledPlatforms],
      brandPaused: pause.pausedAt !== null,
      setup: {
        encryptionKey: setup.cipher !== null,
        metaApp: setup.meta !== null,
        publicMedia: setup.publicMedia,
        missing: [...setup.missing],
        metaAppId: setup.meta?.appId ?? savedAppId,
        metaAppSource: setup.meta || savedAppId ? (setup.metaAppSource ?? null) : null,
        canSaveMetaApp: cannotSaveReason() === null,
        cannotSaveReason: cannotSaveReason(),
        redirectUri: setup.redirectUri ?? setup.meta?.redirectUri ?? null,
        localRedirect: isLocalRedirect(setup.redirectUri ?? setup.meta?.redirectUri),
      },
      connections,
      ownApps: apps.setupView(),
      issueUrl: CONNECTIONS_ISSUE_URL,
    };
  }

  /** Encrypts and stores a Page token for Instagram and Facebook, after checking it. */
  async function storePageToken(
    token: string,
    method: 'oauth' | 'pasted_token',
    by: string,
    knownPage?: { pageId: string },
    userToken?: string,
  ) {
    const { cipher, meta } = requireApiSetup();
    const info = await debugToken(graph, meta, token).catch((error: unknown) => {
      throw refusal('the token could not be checked', error, [token]);
    });
    if (!info.isValid) {
      throw new StoreError(
        'invalid',
        `Meta says this token is not valid${info.error ? ` (${redactValues(info.error, [token])})` : ''}`,
      );
    }
    if (info.type && info.type.toUpperCase() !== 'PAGE') {
      throw new StoreError('invalid', `this is a ${info.type} token; paste a Page access token`);
    }
    const page = await pageOfToken(graph, token).catch((error: unknown) => {
      throw refusal('the Page of this token could not be read', error, [token]);
    });
    if (knownPage && page.pageId !== knownPage.pageId) {
      throw new StoreError('invalid', 'the token Meta returned is for another Page');
    }
    const sealed = cipher.seal(token, credentialContext(brandId, 'meta'));
    // The user token, for the Audio API only: kept when Meta says it is valid, with its expiry.
    let user: { ciphertext: string; expiresAt: Date | null } | null = null;
    if (userToken) {
      const userInfo = await debugToken(graph, meta, userToken).catch(() => null);
      if (userInfo?.isValid) {
        const userSealed = cipher.seal(userToken, userTokenContext(brandId, 'meta'));
        if (userSealed.keyId === sealed.keyId) {
          user = { ciphertext: userSealed.ciphertext, expiresAt: userInfo.expiresAt };
        }
      }
    }
    await saveCredential(db, {
      brandId,
      provider: 'meta',
      platforms: META_PLATFORMS,
      method,
      keyId: sealed.keyId,
      ciphertext: sealed.ciphertext,
      account: {
        pageId: page.pageId,
        pageName: page.pageName,
        igUserId: page.igUserId,
        igUsername: page.igUsername,
      },
      scopes: info.scopes,
      expiresAt: info.expiresAt,
      dataAccessExpiresAt: info.dataAccessExpiresAt,
      userToken: user,
      by,
    });
    log(`connections: Meta connected for Page ${page.pageName} (${method}) by ${by}`);
  }

  async function requireSession(id: string, binding: string | undefined) {
    const session = await getOauthSession(db, id);
    if (!session || session.brandId !== brandId)
      throw new StoreError('not_found', `login session ${id} not found`);
    if (!binding || !sameHash(sha256Hex(binding), session.bindingHash)) {
      throw new StoreError(
        'invalid',
        'this login was started in another browser; start it again here',
      );
    }
    if (session.expiresAt.getTime() < now().getTime()) {
      await deleteOauthSession(db, id);
      throw new StoreError('invalid', 'the login took longer than 15 minutes; start it again');
    }
    return session;
  }

  return {
    view,
    apps,

    async setMode(platform, mode, by) {
      const provider = ownAppProviderOf(platform);
      if (mode === 'api' && provider) {
        const gaps = apps.missing(provider);
        if (gaps.length > 0) {
          throw new StoreError(
            'conflict',
            `API publishing on ${platform} needs ${gaps.join(', ')}`,
          );
        }
        const own = await apps.credential(provider);
        if (!own) throw new StoreError('conflict', `connect ${platform} first`);
        const h = apps.health(provider, own);
        if (h.health !== 'healthy' && h.health !== 'expiring') {
          throw new StoreError(
            'conflict',
            `the ${platform} connection is not healthy (${h.warnings.join('; ')}); reconnect first`,
          );
        }
      } else if (mode === 'api') {
        if (!hasApiMode(platform)) {
          throw new StoreError(
            'invalid',
            `${platform} is manual only for now; API publishing is tracked in ${CONNECTIONS_ISSUE_URL}`,
          );
        }
        if (setup.missing.length > 0) {
          throw new StoreError(
            'conflict',
            `API publishing needs ${setup.missing.join(', ')} set on the server`,
          );
        }
        const credential = await getCredential(db, brandId, 'meta');
        if (!credential) throw new StoreError('conflict', 'connect the Meta account first');
        const health = platformHealth(platform, credential, now());
        if (health.health !== 'healthy' && health.health !== 'expiring') {
          throw new StoreError(
            'conflict',
            `the ${platform} connection is not healthy (${health.warnings.join('; ')}); reconnect first`,
          );
        }
      }
      await setConnectionMode(db, { brandId, platform, mode, by });
      log(`connections: ${platform} set to ${mode} by ${by}`);
      return view();
    },

    async setPause(platform, paused, by) {
      if (platform) await setConnectionPause(db, { brandId, platform, paused, by });
      else await setBrandPause(db, { brandId, paused, by });
      log(`connections: ${platform ?? 'brand'} ${paused ? 'paused' : 'resumed'} by ${by}`);
      return view();
    },

    async startOauth(by) {
      const { cipher, meta } = requireApiSetup();
      const id = randomUUID();
      const state = randomToken();
      const binding = randomToken();
      const verifier = randomToken(48);
      const nonce = randomToken(16);
      const sealed = cipher.seal(verifier, sessionContext(id, 'verifier'));
      await createOauthSession(db, {
        id,
        brandId,
        stateHash: sha256Hex(state),
        bindingHash: sha256Hex(binding),
        nonce,
        keyId: sealed.keyId,
        verifierCiphertext: sealed.ciphertext,
        by,
      });
      return {
        url: authorizeUrl(graph, meta, { state, codeChallenge: pkceChallenge(verifier), nonce }),
        binding,
        maxAgeSeconds: OAUTH_SESSION_SECONDS,
      };
    },

    async completeOauth({ code, state, binding }) {
      const { cipher, meta } = requireApiSetup();
      if (!state)
        throw new StoreError('invalid', 'the login came back without its state; start again');
      const session = await findOauthSessionByState(db, sha256Hex(state));
      if (!session || session.brandId !== brandId || session.provider !== 'meta') {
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
      if (session.expiresAt.getTime() < now().getTime()) {
        await deleteOauthSession(db, session.id);
        throw new StoreError('invalid', 'the login took longer than 15 minutes; start it again');
      }
      if (session.status !== 'started') {
        // A reload of the callback: the code is not exchanged twice; the login goes on.
        throw new StoreError(
          'invalid',
          'this login was already used; pick the Page on the Connections page',
        );
      }
      if (!code) {
        await deleteOauthSession(db, session.id);
        throw new StoreError('invalid', 'Facebook Login was cancelled or refused');
      }
      let userToken: string | null = null;
      try {
        const verifier = cipher.open(
          { keyId: session.keyId, ciphertext: session.verifierCiphertext },
          sessionContext(session.id, 'verifier'),
        );
        const shortLived = await exchangeCode(graph, meta, { code, codeVerifier: verifier });
        userToken = (await longLivedUserToken(graph, meta, shortLived)).token;
        const pages = await listManagedPages(graph, userToken);
        const sealed = cipher.seal(userToken, sessionContext(session.id, 'user_token'));
        if (sealed.keyId !== session.keyId)
          throw new TokenDecryptError('the encryption key changed during the login');
        const ok = await authorizeOauthSession(db, {
          id: session.id,
          userTokenCiphertext: sealed.ciphertext,
          pages: pages.map((p) => ({
            pageId: p.pageId,
            pageName: p.pageName,
            igUserId: p.igUserId,
            igUsername: p.igUsername,
          })),
        });
        if (!ok) throw new StoreError('conflict', 'this login was already completed');
        return session.id;
      } catch (error) {
        await deleteOauthSession(db, session.id);
        if (error instanceof StoreError) throw error;
        throw refusal('Facebook Login could not be completed', error, [code, userToken]);
      }
    },

    async getSession(id, binding) {
      const session = await requireSession(id, binding);
      if (session.status !== 'authorized')
        throw new StoreError('conflict', 'the login is not finished yet');
      return {
        id: session.id,
        expiresAt: session.expiresAt.toISOString(),
        pages: session.pages ?? [],
      };
    },

    async selectPage(id, binding, pageId, by) {
      const { cipher } = requireApiSetup();
      const session = await requireSession(id, binding);
      if (session.status !== 'authorized' || !session.userTokenCiphertext) {
        throw new StoreError('conflict', 'the login is not finished yet');
      }
      if (!(session.pages ?? []).some((p) => p.pageId === pageId)) {
        throw new StoreError(
          'invalid',
          `Page ${pageId} is not one of the Pages this login can manage`,
        );
      }
      let userToken: string | null = null;
      let pageToken: string | null = null;
      try {
        userToken = cipher.open(
          { keyId: session.keyId, ciphertext: session.userTokenCiphertext },
          sessionContext(session.id, 'user_token'),
        );
        const pages = await listManagedPages(graph, userToken);
        pageToken = pages.find((p) => p.pageId === pageId)?.accessToken ?? null;
        if (!pageToken)
          throw new StoreError('invalid', `Meta returned no Page token for Page ${pageId}`);
        await storePageToken(pageToken, 'oauth', by, { pageId }, userToken);
      } catch (error) {
        if (error instanceof StoreError) throw error;
        throw refusal('the Page could not be connected', error, [userToken, pageToken]);
      } finally {
        await deleteOauthSession(db, session.id);
      }
      return view();
    },

    async pasteToken(token, by) {
      await storePageToken(token, 'pasted_token', by);
      return view();
    },

    redirectUri: () => setup.redirectUri ?? setup.meta?.redirectUri ?? null,

    async saveMetaApp({ appId, appSecret, by }) {
      const reason = cannotSaveReason();
      const store = deps.secrets;
      if (reason || !store || isUnavailable(store)) {
        throw new StoreError('conflict', reason ?? 'no keychain to save the Meta app in');
      }
      const current = setup.meta?.appId ?? savedAppId;
      // The app serves every brand of this installation: any brand's connection uses it.
      const connected = (await listCredentials(db)).some((c) => c.provider === 'meta');
      if (connected && current && current !== appId) {
        throw new StoreError(
          'conflict',
          'Meta is connected through another app: disconnect first, then save the new app',
        );
      }
      let checked: Awaited<ReturnType<typeof checkAppCredentials>>;
      try {
        checked = await checkAppCredentials(graph, { appId, appSecret });
      } catch (error) {
        throw refusal('the App ID and App secret could not be checked', error, [appSecret]);
      }
      if (!checked.ok) throw new StoreError('invalid', checked.reason);
      try {
        await store.set('META_APP_ID', appId);
        await store.set('META_APP_SECRET', appSecret);
      } catch (error) {
        await store.delete('META_APP_ID').catch(() => false);
        throw new StoreError(
          'conflict',
          `the keychain could not save the Meta app: ${redactValues(describeError(error), [appSecret])}`,
        );
      }
      setup.metaAppSource = 'keychain';
      const redirectUri = setup.redirectUri ?? setup.meta?.redirectUri ?? null;
      if (redirectUri) {
        setup.meta = { appId, appSecret, redirectUri };
        savedAppId = null;
      } else {
        savedAppId = appId;
      }
      recomputeMissing();
      log(`connections: Meta app ${appId} checked and saved in the keychain by ${by}`);
      return { appName: checked.appName, connections: await view() };
    },

    async forgetMetaApp(by) {
      const reason = cannotSaveReason();
      const store = deps.secrets;
      if (reason || !store || isUnavailable(store)) {
        throw new StoreError('conflict', reason ?? 'no keychain to remove the Meta app from');
      }
      if ((await listCredentials(db)).some((c) => c.provider === 'meta')) {
        throw new StoreError(
          'conflict',
          'disconnect Meta first (on every brand connected through it): the connection uses this app',
        );
      }
      for (const name of META_APP_NAMES) await store.delete(name);
      setup.meta = null;
      setup.metaAppSource = null;
      savedAppId = null;
      recomputeMissing();
      log(`connections: Meta app removed from the keychain by ${by}`);
      return view();
    },

    async testConnection() {
      const { cipher, meta } = requireApiSetup();
      const credential = await getCredential(db, brandId, 'meta');
      if (!credential) throw new StoreError('conflict', 'connect the Meta account first');
      const checks: ConnectionCheck[] = [];
      const secrets: (string | null)[] = [];
      const fail = (error: unknown) => redactValues(describeError(error), secrets);
      let opened: { token: string; userToken: string | null };
      try {
        opened = openCredential(credential, cipher);
      } catch (error) {
        throw new StoreError(
          'conflict',
          `the stored token cannot be read: ${describeError(error)}`,
        );
      }
      secrets.push(opened.token, opened.userToken);

      try {
        const info = await debugToken(graph, meta, opened.token);
        const missing = [
          ...new Set([...REQUIRED_SCOPES.instagram, ...REQUIRED_SCOPES.facebook]),
        ].filter((scope) => !info.scopes.includes(scope));
        checks.push({
          id: 'permissions',
          label: 'Permissions',
          ok: info.isValid && missing.length === 0,
          detail: !info.isValid
            ? `Meta says the token is not valid${info.error ? `: ${redactValues(info.error, secrets)}` : ''}. Reconnect.`
            : missing.length > 0
              ? `Missing: ${missing.join(', ')}. Reconnect and allow every permission the login asks for.`
              : `Every permission publishing needs is granted (${[...REQUIRED_SCOPES.instagram, ...REQUIRED_SCOPES.facebook].filter((v, i, a) => a.indexOf(v) === i).join(', ')}).`,
        });
      } catch (error) {
        checks.push({ id: 'permissions', label: 'Permissions', ok: false, detail: fail(error) });
      }

      try {
        const page = await pageOfToken(graph, opened.token);
        const same = page.pageId === credential.account.pageId;
        checks.push({
          id: 'page',
          label: 'Facebook Page',
          ok: same,
          detail: same
            ? `Reachable: ${page.pageName}.`
            : 'The token now answers for another Page. Reconnect and pick the Page again.',
        });
      } catch (error) {
        checks.push({ id: 'page', label: 'Facebook Page', ok: false, detail: fail(error) });
      }

      const igUserId = credential.account.igUserId;
      if (!igUserId) {
        checks.push({
          id: 'instagram',
          label: 'Instagram account',
          ok: false,
          detail:
            'The Page has no linked Instagram professional account. Link one to the Page, then reconnect.',
        });
      } else if (opened.userToken) {
        try {
          const account = await readInstagramAccount(graph, igUserId, opened.userToken);
          checks.push({
            id: 'instagram',
            label: 'Instagram account',
            ok: account.id === igUserId,
            detail: `Reachable: @${account.username ?? credential.account.igUsername ?? igUserId}.`,
          });
        } catch (error) {
          checks.push({
            id: 'instagram',
            label: 'Instagram account',
            ok: false,
            detail: fail(error),
          });
        }
        try {
          const limit = await readPublishingLimit(graph, igUserId, opened.userToken);
          const hours = limit.durationSeconds ? Math.round(limit.durationSeconds / 3600) : 24;
          checks.push({
            id: 'publishing_limit',
            label: 'Daily posting limit',
            ok: true,
            detail:
              limit.total !== null
                ? `Meta allows this account ${limit.total} API posts every ${hours} hours; ${limit.used ?? 0} used so far.`
                : 'Meta did not say how many API posts this account may publish.',
          });
        } catch (error) {
          checks.push({
            id: 'publishing_limit',
            label: 'Daily posting limit',
            ok: false,
            detail: fail(error),
          });
        }
      } else {
        // A pasted Page token: the Page's own answer says which Instagram account it links.
        checks.push({
          id: 'instagram',
          label: 'Instagram account',
          ok: true,
          detail: `Linked to the Page: @${credential.account.igUsername ?? igUserId} (read through the Page).`,
        });
      }

      const songs = catalogAudioState(credential, now());
      checks.push({
        id: 'catalog_audio',
        label: 'Instagram catalog songs',
        ok: songs.available,
        detail: songs.reason ?? 'Available for Reels.',
      });
      const result = {
        ok: checks.every((c) => c.ok || c.id === 'catalog_audio'),
        checks: checks.map((c) => ({ ...c, detail: redactValues(c.detail, secrets) })),
        checkedAt: now().toISOString(),
      };
      log(`connections: connection test ${result.ok ? 'passed' : 'found problems'}`);
      return result;
    },

    async searchSongs(query) {
      const access = await songAccess();
      try {
        return await searchCatalogSongs(graph, { ...access, query });
      } catch (error) {
        throw refusal('the catalog songs could not be searched', error, [access.userToken]);
      }
    },

    async readSong(audioId) {
      const access = await songAccess();
      try {
        return await readCatalogSong(graph, { ...access, audioId });
      } catch (error) {
        if (error instanceof GraphError && !error.transient && error.kind === 'permanent') {
          return null;
        }
        throw refusal('the catalog song could not be read', error, [access.userToken]);
      }
    },

    async checkHealth() {
      await checkMetaHealth();
      await apps.checkHealth();
      const result = await view();
      for (const connection of result.connections) {
        if (connection.credential && connection.warnings.length > 0) {
          log(`connections: WARNING ${connection.platform}: ${connection.warnings.join('; ')}`);
        }
      }
      return result;
    },

    async disconnect(by) {
      await deleteCredential(db, { brandId, provider: 'meta', platforms: META_PLATFORMS, by });
      log(`connections: Meta disconnected by ${by}; Instagram and Facebook are manual again`);
      return view();
    },

    async credentialFor(platform) {
      if (!isMetaPlatform(platform))
        return { ok: false, reason: `${platform} is not a Meta platform` };
      return metaCredentialFor(platform);
    },

    async markRevoked(credentialId, reason) {
      await updateCredentialHealth(db, credentialId, { status: 'revoked', lastError: reason });
    },
  };

  async function checkMetaHealth(): Promise<void> {
    const credential = await getCredential(db, brandId, 'meta');
    if (!credential) return;
    if (!setup.cipher || !setup.meta) {
      log(`connections: health check skipped, missing ${setup.missing.join(', ')}`);
      return;
    }
    let token: string;
    try {
      token = setup.cipher.open(
        { keyId: credential.keyId, ciphertext: credential.ciphertext },
        credentialContext(brandId, 'meta'),
      );
    } catch (error) {
      await updateCredentialHealth(db, credential.id, {
        status: 'error',
        checked: true,
        lastError: describeError(error),
      });
      log(`connections: WARNING the Meta token cannot be decrypted: ${describeError(error)}`);
      return;
    }
    try {
      const info = await debugToken(graph, setup.meta, token);
      const at = now();
      const expired = info.expiresAt !== null && info.expiresAt.getTime() <= at.getTime();
      await updateCredentialHealth(db, credential.id, {
        status: info.isValid ? 'valid' : expired ? 'expired' : 'revoked',
        scopes: info.scopes,
        expiresAt: info.expiresAt,
        dataAccessExpiresAt: info.dataAccessExpiresAt,
        checked: true,
        success: info.isValid,
        lastError: info.isValid
          ? null
          : redactValues(info.error ?? 'Meta says the token is not valid', [token]),
      });
    } catch (error) {
      // The check itself failed (network, Meta down): the facts stay as they were.
      await updateCredentialHealth(db, credential.id, {
        status: credential.status,
        checked: true,
        lastError: `health check failed: ${redactValues(describeError(error), [token])}`,
      });
    }
    if (credential.userTokenCiphertext) {
      const { userToken } = openCredential(credential, setup.cipher);
      const userInfo = userToken
        ? await debugToken(graph, setup.meta, userToken).catch(() => undefined)
        : null;
      // A user token Meta refuses (or that cannot be read) is useless: drop it. A failed
      // check (undefined) changes nothing.
      if (userInfo === null || (userInfo && !userInfo.isValid)) {
        await dropUserToken(db, credential.id);
        log(
          'connections: WARNING the Facebook login for catalog songs is no longer valid; connect again to use them',
        );
      }
    }
  }

  async function metaCredentialFor(platform: Platform): Promise<
    | {
        ok: true;
        credential: CredentialRow;
        token: string;
        userToken: string | null;
        health: PlatformHealth;
      }
    | { ok: false; reason: string }
  > {
    if (!setup.cipher) return { ok: false, reason: 'TOKEN_ENCRYPTION_KEY is not set' };
    const [credential, rows] = await Promise.all([
      getCredential(db, brandId, 'meta'),
      listConnections(db, brandId),
    ]);
    const row = rows.find((r) => r.platform === platform);
    if (!credential || !row?.credentialId)
      return { ok: false, reason: `${platform} is not connected` };
    const health = platformHealth(platform, credential, now());
    if (health.health === 'unhealthy' || health.health === 'not_connected') {
      return {
        ok: false,
        reason: `the ${platform} connection is not healthy: ${health.warnings.join('; ')}`,
      };
    }
    try {
      const { token, userToken } = openCredential(credential, setup.cipher);
      const songs = catalogAudioState(credential, now());
      return {
        ok: true,
        credential,
        token,
        userToken: songs.available ? userToken : null,
        health,
      };
    } catch (error) {
      return { ok: false, reason: describeError(error) };
    }
  }
}
