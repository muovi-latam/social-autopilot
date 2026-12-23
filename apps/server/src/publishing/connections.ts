import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type {
  Connection,
  ConnectionHealth,
  ConnectionsResponse,
  OauthSessionResponse,
  Platform,
  PublishMode,
} from '@social-autopilot/core';
import {
  API_PLATFORMS,
  CONNECTIONS_ISSUE_URL,
  EXPIRY_WARNING_DAYS,
  hasApiMode,
} from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import type { CredentialRow } from '../store/index.js';
import {
  StoreError,
  authorizeOauthSession,
  createOauthSession,
  deleteCredential,
  deleteOauthSession,
  findOauthSessionByState,
  getBrandPause,
  getCredential,
  getOauthSession,
  listConnections,
  saveCredential,
  setBrandPause,
  setConnectionMode,
  setConnectionPause,
  updateCredentialHealth,
} from '../store/index.js';
import type { GraphClient } from './meta/graph.js';
import { GraphError } from './meta/graph.js';
import type { MetaApp } from './meta/oauth.js';
import {
  REQUIRED_SCOPES,
  authorizeUrl,
  debugToken,
  exchangeCode,
  listManagedPages,
  longLivedUserToken,
  pageOfToken,
  pkceChallenge,
  randomToken,
  sha256Hex,
} from './meta/oauth.js';
import { describeError, redactValues } from './redact.js';
import type { TokenCipher } from './tokenCrypto.js';
import { TokenDecryptError, credentialContext, sessionContext } from './tokenCrypto.js';

/**
 * The Connections page's logic (issue #23): per platform the mode (manual by default, API for
 * Instagram and Facebook), the pause, and the Meta credential (Facebook Login or a pasted Page
 * token), its health and disconnecting. Tokens are decrypted only in memory, to call Meta, and
 * never returned, logged or put in an error message.
 */

const DAY_MS = 86_400_000;

/** What the API mode needs from the environment; the names of what is missing. */
export interface PublishingSetup {
  cipher: TokenCipher | null;
  meta: MetaApp | null;
  publicMedia: boolean;
  missing: string[];
}

export interface ConnectionsDeps {
  db: Kysely<Database>;
  brandId: string;
  setup: PublishingSetup;
  graph: GraphClient;
  publishingEnabled: boolean;
  disabledPlatforms: readonly Platform[];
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
  if (!hasApiMode(platform) || !credential) {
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
  /** debug_token on the brand's credentials; logs the expiry and revocation warnings. */
  checkHealth(): Promise<ConnectionsResponse>;
  disconnect(by: string): Promise<ConnectionsResponse>;
  /** The decrypted token and health of a platform's credential, for publishing. */
  credentialFor(
    platform: Platform,
  ): Promise<
    | { ok: true; credential: CredentialRow; token: string; health: PlatformHealth }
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

  async function view(): Promise<ConnectionsResponse> {
    const [rows, credential, pause] = await Promise.all([
      listConnections(db, brandId),
      getCredential(db, brandId, 'meta'),
      getBrandPause(db, brandId),
    ]);
    const at = now();
    const connections: Connection[] = rows.map((row) => {
      const cred = hasApiMode(row.platform) && row.credentialId ? credential : null;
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
              scopes: cred.scopes,
              missingScopes: health.missingScopes,
              expiresAt: cred.expiresAt?.toISOString() ?? null,
              dataAccessExpiresAt: cred.dataAccessExpiresAt?.toISOString() ?? null,
              lastCheckedAt: cred.lastCheckedAt?.toISOString() ?? null,
              lastSuccessAt: cred.lastSuccessAt?.toISOString() ?? null,
              lastError: cred.lastError,
              connectedBy: cred.connectedBy,
              connectedAt: cred.connectedAt.toISOString(),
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
        missing: setup.missing,
      },
      connections,
      issueUrl: CONNECTIONS_ISSUE_URL,
    };
  }

  /** Encrypts and stores a Page token for Instagram and Facebook, after checking it. */
  async function storePageToken(
    token: string,
    method: 'oauth' | 'pasted_token',
    by: string,
    knownPage?: { pageId: string },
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
    await saveCredential(db, {
      brandId,
      provider: 'meta',
      platforms: API_PLATFORMS,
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

    async setMode(platform, mode, by) {
      if (mode === 'api') {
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
      if (!session || session.brandId !== brandId) {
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
        await storePageToken(pageToken, 'oauth', by, { pageId });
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

    async checkHealth() {
      const credential = await getCredential(db, brandId, 'meta');
      if (!credential) return view();
      if (!setup.cipher || !setup.meta) {
        log(`connections: health check skipped, missing ${setup.missing.join(', ')}`);
        return view();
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
        return view();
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
      const result = await view();
      for (const connection of result.connections) {
        if (connection.credential && connection.warnings.length > 0) {
          log(`connections: WARNING ${connection.platform}: ${connection.warnings.join('; ')}`);
        }
      }
      return result;
    },

    async disconnect(by) {
      await deleteCredential(db, { brandId, provider: 'meta', platforms: API_PLATFORMS, by });
      log(`connections: Meta disconnected by ${by}; Instagram and Facebook are manual again`);
      return view();
    },

    async credentialFor(platform) {
      if (!hasApiMode(platform)) return { ok: false, reason: `${platform} has no API mode yet` };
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
        const token = setup.cipher.open(
          { keyId: credential.keyId, ciphertext: credential.ciphertext },
          credentialContext(brandId, 'meta'),
        );
        return { ok: true, credential, token, health };
      } catch (error) {
        return { ok: false, reason: describeError(error) };
      }
    },

    async markRevoked(credentialId, reason) {
      await updateCredentialHealth(db, credentialId, { status: 'revoked', lastError: reason });
    },
  };
}
