/**
 * PII guard. Signals are aggregates and events: they never carry contact details.
 * This redacts e-mail addresses and phone numbers wherever a source let one through
 * (a PR title quoting a bug report, a feed item, a team note).
 *
 * Names cannot be detected reliably by a pattern; keeping them out is the plugin's
 * job (see README: never read fields that hold people's names or customer text).
 */

export interface PiiFinding {
  kind: 'email' | 'phone';
}

export interface PiiResult {
  text: string;
  findings: PiiFinding[];
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** A run of digits with phone-style separators, optionally starting with `+`. */
const PHONE_CANDIDATE = /(?<![\w.+/-])\+?\(?\d[\d\s().-]{5,}\d(?![\w/-]|\.\d)/g;

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function isPhone(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return false;
  if (ISO_DATE_PREFIX.test(candidate)) return false;
  // Versions and IP addresses: digits separated only by dots.
  if (/^[\d.]+$/.test(candidate)) return false;
  // Thousands grouping in a count: "12 000 000", "1.250.000".
  if (/^\d{1,3}(?:[ .\u00a0]\d{3})+$/.test(candidate)) return false;
  // An unformatted digit run is more likely an id or a count than a phone, unless it is E.164.
  const hasSeparator = /[\s().-]/.test(candidate);
  return candidate.startsWith('+') || hasSeparator;
}

export function redactPii(text: string): PiiResult {
  const findings: PiiFinding[] = [];
  let out = text.replace(EMAIL, () => {
    findings.push({ kind: 'email' });
    return '[REDACTED:email]';
  });
  out = out.replace(PHONE_CANDIDATE, (match) => {
    const trimmed = match.trim();
    if (!isPhone(trimmed)) return match;
    findings.push({ kind: 'phone' });
    return match.replace(trimmed, '[REDACTED:phone]');
  });
  return { text: out, findings };
}
