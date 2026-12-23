/**
 * Secret scanner. Runs on every string a source produces, before it is stored or
 * shown to a model. It redacts in place and reports what kind of secret it found,
 * never the value.
 *
 * The patterns are the publicly documented token formats; they favour catching a
 * leak over a clean summary, because a redacted word costs nothing and a leaked
 * key costs a rotation.
 */

export interface SecretFinding {
  kind: string;
}

interface SecretPattern {
  kind: string;
  pattern: RegExp;
  /** Redact only this capture group (the value), keeping the `key=` part readable. */
  valueGroup?: number;
  /** Extra check on the matched value. */
  accept?: (value: string) => boolean;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const looksRandom = (value: string): boolean =>
  value.length >= 16 && shannonEntropy(value) >= 3.5 && /\d/.test(value) && /[a-zA-Z]/.test(value);

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'private-key',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { kind: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b/g },
  { kind: 'github-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g },
  { kind: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  {
    kind: 'aws-secret-access-key',
    pattern: /(aws_?secret_?access_?key["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{40})/gi,
    valueGroup: 2,
  },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'google-oauth-token', pattern: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { kind: 'stripe-key', pattern: /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { kind: 'stripe-webhook-secret', pattern: /\bwhsec_[0-9A-Za-z]{24,}\b/g },
  { kind: 'slack-token', pattern: /\bxox[abposr]-[0-9A-Za-z-]{10,}/g },
  {
    kind: 'slack-webhook',
    pattern: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]+/g,
  },
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    kind: 'url-credentials',
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi,
    valueGroup: 2,
  },
  {
    kind: 'bearer-token',
    pattern: /(\bbearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/gi,
    valueGroup: 2,
    accept: looksRandom,
  },
  {
    kind: 'generic-secret',
    pattern:
      /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|pwd|auth|credential|private[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"'`,;()<>[\]{}]{16,})/gi,
    valueGroup: 2,
    accept: looksRandom,
  },
];

export const redactionMarker = (kind: string): string => `[REDACTED:${kind}]`;

export interface ScanResult {
  text: string;
  findings: SecretFinding[];
}

/** Redacts every known secret format in `text`. */
export function scanSecrets(text: string): ScanResult {
  const findings: SecretFinding[] = [];
  let out = text;
  for (const { kind, pattern, valueGroup, accept } of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, ...groups: unknown[]) => {
      if (valueGroup === undefined) {
        if (accept && !accept(match)) return match;
        findings.push({ kind });
        return redactionMarker(kind);
      }
      const parts = groups.slice(0, 3).map((g) => (typeof g === 'string' ? g : ''));
      const value = parts[valueGroup - 1] ?? '';
      if (value.startsWith('[REDACTED:')) return match;
      if (accept && !accept(value)) return match;
      findings.push({ kind });
      const before = parts.slice(0, valueGroup - 1).join('');
      const after = parts.slice(valueGroup).join('');
      return `${before}${redactionMarker(kind)}${after}`;
    });
  }
  return { text: out, findings };
}

/**
 * Redacts the literal values of the secrets the plugin was given, in case a
 * plugin echoes its own credentials (an error message, a URL with a token).
 */
export function redactKnownValues(text: string, values: readonly string[]): ScanResult {
  const findings: SecretFinding[] = [];
  let out = text;
  for (const value of values) {
    if (value.length < 8 || !out.includes(value)) continue;
    out = out.split(value).join(redactionMarker('configured-secret'));
    findings.push({ kind: 'configured-secret' });
  }
  return { text: out, findings };
}
