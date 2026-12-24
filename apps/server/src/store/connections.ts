import type { Kysely, Selectable, Transaction } from 'kysely';
import type {
  ConnectedAccount,
  CredentialMethod,
  CredentialProvider,
  CredentialStatus,
  OwnAppProvider,
  Platform,
  ProfileAccount,
  PublishMode,
} from '@social-autopilot/core';
import {
  connectedAccountSchema,
  platformSchema,
  profileAccountSchema,
} from '@social-autopilot/core';
import type { Database, PlatformCredentialsTable } from '../db/types.js';
import { StoreError } from './errors.js';

/**
 * Platform connections and their credentials (issue #23, migration 0008). The credential rows
 * hold only ciphertext; encrypting and decrypting is the caller's job (publishing/tokenCrypto.ts)
 * so no function here ever sees a token in plain text.
 */

type Db = Kysely<Database> | Transaction<Database>;

export interface ConnectionRow {
  platform: Platform;
  mode: PublishMode;
  credentialId: string | null;
  pausedAt: Date | null;
  pausedBy: string | null;
}

/** What every stored credential has, whatever its provider. */
interface CredentialBase {
  id: string;
  brandId: string;
  method: CredentialMethod;
  keyId: string;
  ciphertext: string;
  scopes: string[];
  status: CredentialStatus;
  expiresAt: Date | null;
  dataAccessExpiresAt: Date | null;
  lastCheckedAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  connectedBy: string;
  connectedAt: Date;
}

/** The Meta credential (Instagram and the Facebook Page). */
export interface CredentialRow extends CredentialBase {
  provider: 'meta';
  account: ConnectedAccount;
  /** The login's long-lived user token, encrypted with `keyId` (migration 0012); null if none. */
  userTokenCiphertext: string | null;
  userTokenExpiresAt: Date | null;
}

/**
 * An own app's credential (issue #46, part C): `ciphertext` is the access token, and the
 * refresh token, when the platform gave one, is sealed with the same key (migration 0013).
 */
export interface AppCredentialRow extends CredentialBase {
  provider: OwnAppProvider;
  profile: ProfileAccount;
  refreshTokenCiphertext: string | null;
  refreshTokenExpiresAt: Date | null;
}

export type AnyCredentialRow = CredentialRow | AppCredentialRow;

const baseOf = (row: Selectable<PlatformCredentialsTable>) => ({
  id: row.id,
  brandId: row.brand_id,
  method: row.method,
  keyId: row.token_key_id,
  ciphertext: row.token_ciphertext,
  scopes: row.scopes,
  status: row.status,
  expiresAt: row.expires_at,
  dataAccessExpiresAt: row.data_access_expires_at,
  lastCheckedAt: row.last_checked_at,
  lastSuccessAt: row.last_success_at,
  lastError: row.last_error,
  connectedBy: row.connected_by,
  connectedAt: row.connected_at,
});

const toCredential = (row: Selectable<PlatformCredentialsTable>): CredentialRow => ({
  ...baseOf(row),
  provider: 'meta',
  account: connectedAccountSchema.parse(row.account),
  userTokenCiphertext: row.user_token_ciphertext,
  userTokenExpiresAt: row.user_token_expires_at,
});

const toAppCredential = (row: Selectable<PlatformCredentialsTable>): AppCredentialRow => ({
  ...baseOf(row),
  provider: row.provider as OwnAppProvider,
  profile: profileAccountSchema.parse(row.account),
  refreshTokenCiphertext: row.refresh_token_ciphertext,
  refreshTokenExpiresAt: row.refresh_token_expires_at,
});

const toAnyCredential = (row: Selectable<PlatformCredentialsTable>): AnyCredentialRow =>
  row.provider === 'meta' ? toCredential(row) : toAppCredential(row);

/** Every platform with its mode and pause; a platform never set up is manual and not paused. */
export async function listConnections(db: Db, brandId: string): Promise<ConnectionRow[]> {
  const rows = await db
    .selectFrom('platform_connections')
    .selectAll()
    .where('brand_id', '=', brandId)
    .execute();
  return platformSchema.options.map((platform) => {
    const row = rows.find((r) => r.platform === platform);
    return {
      platform,
      mode: row?.mode ?? 'manual',
      credentialId: row?.credential_id ?? null,
      pausedAt: row?.paused_at ?? null,
      pausedBy: row?.paused_by ?? null,
    };
  });
}

export async function getConnection(
  db: Db,
  brandId: string,
  platform: Platform,
): Promise<ConnectionRow> {
  const all = await listConnections(db, brandId);
  const found = all.find((c) => c.platform === platform);
  if (!found) throw new StoreError('invalid', `unknown platform ${platform}`);
  return found;
}

async function ensureConnection(db: Db, brandId: string, platform: Platform) {
  await db
    .insertInto('platform_connections')
    .values({ brand_id: brandId, platform })
    .onConflict((oc) => oc.columns(['brand_id', 'platform']).doNothing())
    .execute();
}

/**
 * Sets the publishing mode of a platform, and of the brand's posts on it that are not
 * published yet, so a post's mode always says how it will go out.
 */
export async function setConnectionMode(
  db: Kysely<Database>,
  input: { brandId: string; platform: Platform; mode: PublishMode; by: string },
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await ensureConnection(trx, input.brandId, input.platform);
    await trx
      .updateTable('platform_connections')
      .set({ mode: input.mode, updated_by: input.by, updated_at: new Date() })
      .where('brand_id', '=', input.brandId)
      .where('platform', '=', input.platform)
      .execute();
    await trx
      .updateTable('posts')
      .set({ publish_mode: input.mode, updated_at: new Date() })
      .where('brand_id', '=', input.brandId)
      .where('platform', '=', input.platform)
      .where('status', 'in', ['draft', 'approved', 'scheduled', 'failed', 'rejected'])
      .where('publish_mode', '<>', input.mode)
      .execute();
  });
}

export async function setConnectionPause(
  db: Kysely<Database>,
  input: { brandId: string; platform: Platform; paused: boolean; by: string },
): Promise<void> {
  await ensureConnection(db, input.brandId, input.platform);
  await db
    .updateTable('platform_connections')
    .set({
      paused_at: input.paused ? new Date() : null,
      paused_by: input.paused ? input.by : null,
      updated_by: input.by,
      updated_at: new Date(),
    })
    .where('brand_id', '=', input.brandId)
    .where('platform', '=', input.platform)
    .execute();
}

export async function getBrandPause(db: Db, brandId: string) {
  const row = await db
    .selectFrom('brands')
    .select(['publishing_paused_at', 'publishing_paused_by'])
    .where('id', '=', brandId)
    .executeTakeFirst();
  return {
    pausedAt: row?.publishing_paused_at ?? null,
    pausedBy: row?.publishing_paused_by ?? null,
  };
}

export async function setBrandPause(
  db: Db,
  input: { brandId: string; paused: boolean; by: string },
): Promise<void> {
  await db
    .updateTable('brands')
    .set({
      publishing_paused_at: input.paused ? new Date() : null,
      publishing_paused_by: input.paused ? input.by : null,
      updated_at: new Date(),
    })
    .where('id', '=', input.brandId)
    .execute();
}

export async function getCredential(
  db: Db,
  brandId: string,
  provider: 'meta',
): Promise<CredentialRow | null> {
  const row = await db
    .selectFrom('platform_credentials')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('provider', '=', provider)
    .executeTakeFirst();
  return row ? toCredential(row) : null;
}

/** A brand's credential for one of its own apps (issue #46, part C). */
export async function getAppCredential(
  db: Db,
  brandId: string,
  provider: OwnAppProvider,
): Promise<AppCredentialRow | null> {
  const row = await db
    .selectFrom('platform_credentials')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('provider', '=', provider)
    .executeTakeFirst();
  return row ? toAppCredential(row) : null;
}

/** Every stored credential, of every brand; only one provider's when `provider` is given. */
export async function listCredentials(
  db: Db,
  provider?: CredentialProvider,
): Promise<AnyCredentialRow[]> {
  let query = db.selectFrom('platform_credentials').selectAll().orderBy('connected_at');
  if (provider) query = query.where('provider', '=', provider);
  const rows = await query.execute();
  return rows.map(toAnyCredential);
}

/**
 * Stores (or replaces) a brand's credential for a provider, already encrypted, and links the
 * provider's platforms to it. Their modes do not change.
 */
export async function saveCredential(
  db: Kysely<Database>,
  input: {
    brandId: string;
    provider: CredentialProvider;
    platforms: readonly Platform[];
    method: CredentialMethod;
    keyId: string;
    ciphertext: string;
    /** The Meta Page and Instagram account, or the account an own app connected. */
    account: ConnectedAccount | ProfileAccount;
    scopes: string[];
    expiresAt: Date | null;
    dataAccessExpiresAt: Date | null;
    /** The login's user token, sealed with the same key; null for a pasted Page token. */
    userToken?: { ciphertext: string; expiresAt: Date | null } | null;
    /** An own app's refresh token, sealed with the same key (migration 0013). */
    refreshToken?: { ciphertext: string; expiresAt: Date | null } | null;
    by: string;
  },
): Promise<AnyCredentialRow> {
  return db.transaction().execute(async (trx) => {
    const now = new Date();
    const values = {
      method: input.method,
      token_key_id: input.keyId,
      token_ciphertext: input.ciphertext,
      account: JSON.stringify(input.account),
      scopes: input.scopes,
      status: 'valid' as const,
      expires_at: input.expiresAt,
      data_access_expires_at: input.dataAccessExpiresAt,
      user_token_ciphertext: input.userToken?.ciphertext ?? null,
      user_token_expires_at: input.userToken?.ciphertext ? input.userToken.expiresAt : null,
      refresh_token_ciphertext: input.refreshToken?.ciphertext ?? null,
      refresh_token_expires_at: input.refreshToken?.ciphertext
        ? input.refreshToken.expiresAt
        : null,
      last_checked_at: now,
      last_success_at: now,
      last_error: null,
      connected_by: input.by,
      connected_at: now,
      updated_at: now,
    };
    const row = await trx
      .insertInto('platform_credentials')
      .values({ brand_id: input.brandId, provider: input.provider, ...values })
      .onConflict((oc) => oc.columns(['brand_id', 'provider']).doUpdateSet(values))
      .returningAll()
      .executeTakeFirstOrThrow();
    for (const platform of input.platforms) {
      await ensureConnection(trx, input.brandId, platform);
      await trx
        .updateTable('platform_connections')
        .set({ credential_id: row.id, updated_by: input.by, updated_at: now })
        .where('brand_id', '=', input.brandId)
        .where('platform', '=', platform)
        .execute();
    }
    return toAnyCredential(row);
  });
}

/**
 * A renewed access token (and the refresh token, when the platform sent a new one), sealed by
 * the caller with the key the row already uses. Only the row with that key is updated, so a
 * rotation running at the same moment is never overwritten with the old key.
 */
export async function replaceAppTokens(
  db: Db,
  input: {
    id: string;
    keyId: string;
    ciphertext: string;
    expiresAt: Date | null;
    scopes?: string[];
    refreshToken?: { ciphertext: string; expiresAt: Date | null } | null;
  },
): Promise<boolean> {
  const now = new Date();
  const result = await db
    .updateTable('platform_credentials')
    .set({
      token_ciphertext: input.ciphertext,
      expires_at: input.expiresAt,
      status: 'valid',
      last_checked_at: now,
      last_success_at: now,
      last_error: null,
      ...(input.scopes ? { scopes: input.scopes } : {}),
      ...(input.refreshToken
        ? {
            refresh_token_ciphertext: input.refreshToken.ciphertext,
            refresh_token_expires_at: input.refreshToken.expiresAt,
          }
        : {}),
      updated_at: now,
    })
    .where('id', '=', input.id)
    .where('token_key_id', '=', input.keyId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/**
 * Re-encrypted ciphertext (key rotation); nothing else changes. The user token, when there is
 * one, is re-encrypted in the same update: both always share one key.
 */
export async function replaceCiphertext(
  db: Db,
  input: {
    id: string;
    fromKeyId: string;
    keyId: string;
    ciphertext: string;
    userTokenCiphertext?: string | null;
    refreshTokenCiphertext?: string | null;
  },
): Promise<boolean> {
  const result = await db
    .updateTable('platform_credentials')
    .set({
      token_key_id: input.keyId,
      token_ciphertext: input.ciphertext,
      ...(input.userTokenCiphertext !== undefined
        ? { user_token_ciphertext: input.userTokenCiphertext }
        : {}),
      ...(input.refreshTokenCiphertext !== undefined
        ? { refresh_token_ciphertext: input.refreshTokenCiphertext }
        : {}),
      updated_at: new Date(),
    })
    .where('id', '=', input.id)
    .where('token_key_id', '=', input.fromKeyId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** What a health check (or a refused call) learned about a credential. */
export async function updateCredentialHealth(
  db: Db,
  id: string,
  facts: {
    status: CredentialStatus;
    scopes?: string[];
    expiresAt?: Date | null;
    dataAccessExpiresAt?: Date | null;
    checked?: boolean;
    success?: boolean;
    lastError?: string | null;
  },
): Promise<void> {
  const now = new Date();
  await db
    .updateTable('platform_credentials')
    .set({
      status: facts.status,
      ...(facts.scopes ? { scopes: facts.scopes } : {}),
      ...(facts.expiresAt !== undefined ? { expires_at: facts.expiresAt } : {}),
      ...(facts.dataAccessExpiresAt !== undefined
        ? { data_access_expires_at: facts.dataAccessExpiresAt }
        : {}),
      ...(facts.checked ? { last_checked_at: now } : {}),
      ...(facts.success ? { last_success_at: now } : {}),
      ...(facts.lastError !== undefined ? { last_error: facts.lastError } : {}),
      updated_at: now,
    })
    .where('id', '=', id)
    .execute();
}

/** The user token is no longer usable (Meta refused it): only the catalog songs need it. */
export async function dropUserToken(db: Db, id: string): Promise<void> {
  await db
    .updateTable('platform_credentials')
    .set({ user_token_ciphertext: null, user_token_expires_at: null, updated_at: new Date() })
    .where('id', '=', id)
    .execute();
}

/** A successful platform call with the credential. */
export async function markCredentialSuccess(db: Db, id: string): Promise<void> {
  await db
    .updateTable('platform_credentials')
    .set({ last_success_at: new Date(), updated_at: new Date() })
    .where('id', '=', id)
    .execute();
}

/**
 * Disconnect: deletes the credential (its ciphertext goes with the row) and sends the provider's
 * platforms, and their posts not published yet, back to manual, so nothing waits on a connection
 * that no longer exists.
 */
export async function deleteCredential(
  db: Kysely<Database>,
  input: {
    brandId: string;
    provider: CredentialProvider;
    platforms: readonly Platform[];
    by: string;
  },
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const deleted = await trx
      .deleteFrom('platform_credentials')
      .where('brand_id', '=', input.brandId)
      .where('provider', '=', input.provider)
      .executeTakeFirst();
    for (const platform of input.platforms) {
      await ensureConnection(trx, input.brandId, platform);
      await trx
        .updateTable('platform_connections')
        .set({ mode: 'manual', credential_id: null, updated_by: input.by, updated_at: new Date() })
        .where('brand_id', '=', input.brandId)
        .where('platform', '=', platform)
        .execute();
      await trx
        .updateTable('posts')
        .set({ publish_mode: 'manual', updated_at: new Date() })
        .where('brand_id', '=', input.brandId)
        .where('platform', '=', platform)
        .where('status', 'in', ['draft', 'approved', 'scheduled', 'failed', 'rejected'])
        .where('publish_mode', '=', 'api')
        .execute();
    }
    return Number(deleted.numDeletedRows) > 0;
  });
}

// --- OAuth sessions -------------------------------------------------------------------------

export interface OauthSessionRow {
  id: string;
  brandId: string;
  provider: CredentialProvider;
  stateHash: string;
  bindingHash: string;
  nonce: string;
  keyId: string;
  verifierCiphertext: string;
  userTokenCiphertext: string | null;
  pages: ConnectedAccount[] | null;
  status: 'started' | 'authorized' | 'used';
  createdBy: string;
  expiresAt: Date;
}

const toSession = (row: Selectable<Database['oauth_sessions']>): OauthSessionRow => ({
  id: row.id,
  brandId: row.brand_id,
  provider: row.provider,
  stateHash: row.state_hash,
  bindingHash: row.binding_hash,
  nonce: row.nonce,
  keyId: row.key_id,
  verifierCiphertext: row.verifier_ciphertext,
  userTokenCiphertext: row.user_token_ciphertext,
  pages: row.pages ? connectedAccountSchema.array().parse(row.pages) : null,
  status: row.status,
  createdBy: row.created_by,
  expiresAt: row.expires_at,
});

export async function createOauthSession(
  db: Db,
  input: {
    id: string;
    brandId: string;
    stateHash: string;
    bindingHash: string;
    nonce: string;
    keyId: string;
    verifierCiphertext: string;
    by: string;
    /** `meta` unless an own app's login (issue #46, part C). */
    provider?: CredentialProvider;
  },
): Promise<OauthSessionRow> {
  // Expired sessions are removed whenever a new one starts.
  await db.deleteFrom('oauth_sessions').where('expires_at', '<', new Date()).execute();
  const row = await db
    .insertInto('oauth_sessions')
    .values({
      id: input.id,
      brand_id: input.brandId,
      provider: input.provider ?? 'meta',
      state_hash: input.stateHash,
      binding_hash: input.bindingHash,
      nonce: input.nonce,
      key_id: input.keyId,
      verifier_ciphertext: input.verifierCiphertext,
      created_by: input.by,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return toSession(row);
}

export async function findOauthSessionByState(db: Db, stateHash: string) {
  const row = await db
    .selectFrom('oauth_sessions')
    .selectAll()
    .where('state_hash', '=', stateHash)
    .executeTakeFirst();
  return row ? toSession(row) : null;
}

export async function getOauthSession(db: Db, id: string) {
  const row = await db
    .selectFrom('oauth_sessions')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? toSession(row) : null;
}

/** The person came back from Facebook: the session now holds the user token and the Pages. */
export async function authorizeOauthSession(
  db: Db,
  input: { id: string; userTokenCiphertext: string; pages: ConnectedAccount[] },
): Promise<boolean> {
  const result = await db
    .updateTable('oauth_sessions')
    .set({
      status: 'authorized',
      user_token_ciphertext: input.userTokenCiphertext,
      pages: JSON.stringify(input.pages),
    })
    .where('id', '=', input.id)
    .where('status', '=', 'started')
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** A session is used once: its secrets are gone afterwards. */
export async function deleteOauthSession(db: Db, id: string): Promise<void> {
  await db.deleteFrom('oauth_sessions').where('id', '=', id).execute();
}
