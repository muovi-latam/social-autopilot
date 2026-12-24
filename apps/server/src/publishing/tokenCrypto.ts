import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Encryption at rest of platform tokens (issue #23): AES-256-GCM with a 12-byte random IV and
 * a 16-byte tag, under a 32-byte key from the environment (TOKEN_ENCRYPTION_KEY).
 *
 * - Each ciphertext is stored with the id of its key (the first 16 hex characters of the key's
 *   SHA-256), so the key can be rotated: put the new key in TOKEN_ENCRYPTION_KEY, the old one in
 *   TOKEN_ENCRYPTION_OLD_KEYS, run `npm run tokens:rotate`, then drop the old key.
 * - The ciphertext is bound to where it is stored (associated data, e.g.
 *   `credential:<brand id>:meta`), so a ciphertext copied to another row does not decrypt.
 * - Any change to the ciphertext, the IV, the tag or the associated data fails to decrypt
 *   (`TokenDecryptError`); the error never includes the plaintext, the key or the ciphertext.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

export class TokenDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenDecryptError';
  }
}

export interface Sealed {
  keyId: string;
  /** base64 of IV ‖ tag ‖ ciphertext */
  ciphertext: string;
}

export interface TokenCipher {
  /** The id of the key new ciphertexts are written with. */
  readonly currentKeyId: string;
  seal(plaintext: string, context: string): Sealed;
  open(sealed: Sealed, context: string): string;
  /** Whether a ciphertext's key is not the current one (it should be rotated). */
  isStale(keyId: string): boolean;
}

export const keyIdOf = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 16);

function decodeKey(base64: string): Buffer {
  const key = Buffer.from(base64.trim(), 'base64');
  if (key.length !== 32) throw new Error('an encryption key must be 32 bytes (base64)');
  return key;
}

/** A cipher over the current key and, for reading during a rotation, older ones. */
export function createTokenCipher(
  currentKey: string,
  oldKeys: readonly string[] = [],
): TokenCipher {
  const current = decodeKey(currentKey);
  const currentKeyId = keyIdOf(current);
  const keys = new Map<string, Buffer>([[currentKeyId, current]]);
  for (const old of oldKeys) {
    const key = decodeKey(old);
    keys.set(keyIdOf(key), key);
  }
  return {
    currentKeyId,
    seal(plaintext, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', current, iv);
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return { keyId: currentKeyId, ciphertext: Buffer.concat([iv, tag, body]).toString('base64') };
    },
    open(sealed, context) {
      const key = keys.get(sealed.keyId);
      if (!key) {
        throw new TokenDecryptError(
          `no key with id ${sealed.keyId}: add the key it was written with to TOKEN_ENCRYPTION_OLD_KEYS`,
        );
      }
      const raw = Buffer.from(sealed.ciphertext, 'base64');
      if (raw.length < IV_BYTES + TAG_BYTES + 1)
        throw new TokenDecryptError('ciphertext too short');
      const iv = raw.subarray(0, IV_BYTES);
      const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const body = raw.subarray(IV_BYTES + TAG_BYTES);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(Buffer.from(context, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      } catch {
        throw new TokenDecryptError(
          'the stored token failed its integrity check (tampered, or the wrong key)',
        );
      }
    },
    isStale: (keyId) => keyId !== currentKeyId,
  };
}

/** Associated data of a stored credential and of an OAuth session's secrets. */
export const credentialContext = (brandId: string, provider: string) =>
  `credential:${brandId}:${provider}`;
export const sessionContext = (sessionId: string, field: 'verifier' | 'user_token') =>
  `oauth_session:${sessionId}:${field}`;
/** Associated data of a credential's user token (the Audio API's), apart from its Page token. */
export const userTokenContext = (brandId: string, provider: string) =>
  `credential:${brandId}:${provider}:user_token`;
/** Associated data of an own app's refresh token (issue #46, part C), apart from its access token. */
export const refreshTokenContext = (brandId: string, provider: string) =>
  `credential:${brandId}:${provider}:refresh_token`;
