/**
 * Keeps platform tokens and other secrets out of logs and error messages (issue #23).
 *
 * Every message the publishing code logs or stores (`last_error`, `publications.error`) and
 * every line the HTTP server logs passes through `redactSecrets`. It removes:
 * - Meta access tokens by their shape (they start with `EAA`), Instagram tokens (`IGQ`/`IGA`),
 *   and an app access token (`<app id>|<secret>`);
 * - the value of any `access_token`, `input_token`, `fb_exchange_token`, `client_secret`,
 *   `code`, `code_verifier`, `state`, `token`, `appsecret_proof` parameter, in a query string, a
 *   form body or JSON;
 * - `Authorization` and `Cookie` header values.
 * Redaction is a safety net: the code also never puts a token in a message on purpose.
 */

export const REDACTED = '[redacted]';

/** Field names whose values are always secret, in objects passed to the logger. */
export const SECRET_FIELDS = [
  'token',
  'access_token',
  'accessToken',
  'input_token',
  'fb_exchange_token',
  'client_secret',
  'clientSecret',
  'appSecret',
  'code',
  'code_verifier',
  'codeVerifier',
  'state',
  'appsecret_proof',
  'authorization',
  'cookie',
  'set-cookie',
  'token_ciphertext',
  'verifier_ciphertext',
  'user_token_ciphertext',
  'TOKEN_ENCRYPTION_KEY',
  'TOKEN_ENCRYPTION_OLD_KEYS',
  'META_APP_SECRET',
  'MEDIA_URL_SECRET',
  // The own YouTube, LinkedIn and X apps (issue #46, part C).
  'refresh_token',
  'refreshToken',
  'refresh_token_ciphertext',
  'GOOGLE_CLIENT_SECRET',
  'LINKEDIN_CLIENT_SECRET',
  'X_CLIENT_SECRET',
] as const;

const PARAMS = [
  'access_token',
  'input_token',
  'fb_exchange_token',
  'client_secret',
  'code',
  'code_verifier',
  'state',
  'token',
  'appsecret_proof',
  'sig',
  'refresh_token',
].join('|');

const PATTERNS: [RegExp, string][] = [
  // query strings and form bodies: name=value
  [new RegExp(`\\b(${PARAMS})=([^&\\s"'<>]+)`, 'gi'), `$1=${REDACTED}`],
  // JSON: "name": "value"
  [
    new RegExp(
      `"(${PARAMS}|accessToken|refreshToken|token_ciphertext|authorization|cookie|set-cookie)"\\s*:\\s*"[^"]*"`,
      'gi',
    ),
    `"$1":"${REDACTED}"`,
  ],
  // headers
  [/\b(authorization|cookie|set-cookie)(\s*[:=]\s*)("?)[^\n"]+/gi, `$1$2$3${REDACTED}`],
  [/\b(OAuth|Bearer|Basic)\s+[A-Za-z0-9._~+/=|-]{8,}/g, `$1 ${REDACTED}`],
  // Google access and refresh tokens (ya29. and 1//)
  [/\bya29\.[A-Za-z0-9._-]{8,}/g, REDACTED],
  [/\b1\/\/[A-Za-z0-9._-]{8,}/g, REDACTED],
  // token shapes: Meta user/Page/system-user tokens, Instagram tokens
  [/\bEAA[A-Za-z0-9]{16,}/g, REDACTED],
  [/\bIG[QA][A-Za-z0-9_-]{16,}/g, REDACTED],
  // an app access token: app id | app secret
  [/\b\d{5,32}\|[A-Za-z0-9_-]{16,}/g, REDACTED],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Removes known secret values (the actual strings) as well as known shapes. */
export function redactValues(text: string, values: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const value of values) {
    if (value && value.length >= 6) out = out.split(value).join(REDACTED);
  }
  return redactSecrets(out);
}

/** A log function that redacts every message before passing it on. */
export const redactingLog =
  (log: (message: string) => void) =>
  (message: string): void =>
    log(redactSecrets(message));

/** An error's message, redacted, for storing or showing. */
export function describeError(error: unknown): string {
  const raw =
    error instanceof Error
      ? `${error.name === 'Error' ? '' : `${error.name}: `}${error.message}`
      : String(error);
  return redactSecrets(raw).slice(0, 1000);
}
