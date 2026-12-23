import { loadConfig } from '../config.js';
import { createDatabase } from '../db/database.js';
import { rotateTokens } from '../publishing/rotate.js';
import { createTokenCipher } from '../publishing/tokenCrypto.js';

/** `npm run tokens:rotate`: re-encrypts stored platform tokens with TOKEN_ENCRYPTION_KEY. */
async function main() {
  const config = loadConfig();
  if (!config.TOKEN_ENCRYPTION_KEY) {
    console.error('TOKEN_ENCRYPTION_KEY is not set: nothing to rotate to');
    process.exitCode = 1;
    return;
  }
  const cipher = createTokenCipher(
    config.TOKEN_ENCRYPTION_KEY,
    config.TOKEN_ENCRYPTION_OLD_KEYS ?? [],
  );
  const db = createDatabase(config.DATABASE_URL);
  try {
    const result = await rotateTokens(db, cipher);
    console.log(
      `key ${cipher.currentKeyId}: ${result.rotated} token(s) re-encrypted, ${result.current} already current, ` +
        `${result.sessionsDropped} login session(s) dropped`,
    );
    if (result.failed.length > 0) {
      console.error(
        `could not re-encrypt ${result.failed.length} credential(s) (${result.failed.join(', ')}): ` +
          'add the key they were written with to TOKEN_ENCRYPTION_OLD_KEYS and run again',
      );
      process.exitCode = 1;
    }
  } finally {
    await db.destroy();
  }
}

await main();
