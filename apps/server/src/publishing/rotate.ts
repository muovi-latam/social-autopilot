import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';
import { listCredentials, replaceCiphertext } from '../store/index.js';
import type { TokenCipher } from './tokenCrypto.js';
import { credentialContext, userTokenContext } from './tokenCrypto.js';

/**
 * Key rotation (issue #23): re-encrypts every stored token whose key is not the current one.
 *
 * 1. Generate a new key (`openssl rand -base64 32`).
 * 2. Put it in TOKEN_ENCRYPTION_KEY and the old one in TOKEN_ENCRYPTION_OLD_KEYS.
 * 3. Run `npm run tokens:rotate` (src/tokens/rotate.ts).
 * 4. Remove the old key from TOKEN_ENCRYPTION_OLD_KEYS once it reports nothing left.
 *
 * Logins in progress (OAuth sessions, 15 minutes at most) are deleted rather than re-encrypted:
 * the person starts the login again. Nothing is printed but counts and row ids.
 */
export async function rotateTokens(
  db: Kysely<Database>,
  cipher: TokenCipher,
): Promise<{ rotated: number; current: number; failed: string[]; sessionsDropped: number }> {
  let rotated = 0;
  let current = 0;
  const failed: string[] = [];
  for (const credential of await listCredentials(db)) {
    if (!cipher.isStale(credential.keyId)) {
      current++;
      continue;
    }
    const context = credentialContext(credential.brandId, credential.provider);
    const userContext = userTokenContext(credential.brandId, credential.provider);
    try {
      const sealed = cipher.seal(
        cipher.open({ keyId: credential.keyId, ciphertext: credential.ciphertext }, context),
        context,
      );
      const user = credential.userTokenCiphertext
        ? cipher.seal(
            cipher.open(
              { keyId: credential.keyId, ciphertext: credential.userTokenCiphertext },
              userContext,
            ),
            userContext,
          )
        : null;
      const ok = await replaceCiphertext(db, {
        id: credential.id,
        fromKeyId: credential.keyId,
        keyId: sealed.keyId,
        ciphertext: sealed.ciphertext,
        ...(user ? { userTokenCiphertext: user.ciphertext } : {}),
      });
      if (ok) rotated++;
      else failed.push(credential.id);
    } catch {
      failed.push(credential.id);
    }
  }
  const dropped = await db
    .deleteFrom('oauth_sessions')
    .where('key_id', '<>', cipher.currentKeyId)
    .executeTakeFirst();
  return { rotated, current, failed, sessionsDropped: Number(dropped.numDeletedRows) };
}
