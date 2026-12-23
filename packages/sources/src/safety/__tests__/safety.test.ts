import { describe, expect, it } from 'vitest';
import { fakeTokens } from '../../__tests__/helpers.js';
import { redactPii } from '../pii.js';
import { redactKnownValues, scanSecrets, shannonEntropy } from '../secrets.js';

describe('scanSecrets', () => {
  const cases: [string, string, string][] = [
    ['github-token', 'classic token', `use ${fakeTokens.github} for CI`],
    ['github-token', 'fine-grained token', `token: ${fakeTokens.githubPat}`],
    ['aws-access-key-id', 'AWS key id', `id ${fakeTokens.awsKeyId} in the config`],
    ['google-api-key', 'Google API key', `maps key ${fakeTokens.google}`],
    ['stripe-key', 'Stripe key', `charge with ${fakeTokens.stripe}`],
    ['slack-token', 'Slack token', `bot ${fakeTokens.slack}`],
    ['jwt', 'JWT', `session ${fakeTokens.jwt}`],
    ['private-key', 'private key block', `key:\n${fakeTokens.privateKey}\nend`],
    ['generic-secret', 'generic key=value', `API_KEY=${fakeTokens.generic}`],
    ['generic-secret', 'generic quoted token', `"access_token": "${fakeTokens.generic}"`],
    ['url-credentials', 'credentials in a URL', 'postgres://app:hunter2hunter2@db.example.com/app'],
  ];

  it.each(cases)('redacts a %s (%s)', (kind, _label, text) => {
    const result = scanSecrets(text);
    expect(result.findings.map((f) => f.kind)).toContain(kind);
    expect(result.text).toContain(`[REDACTED:${kind}]`);
    for (const token of Object.values(fakeTokens)) expect(result.text).not.toContain(token);
  });

  it('keeps the key name readable and only redacts the value', () => {
    expect(scanSecrets(`token=${fakeTokens.generic}`).text).toBe('token=[REDACTED:generic-secret]');
  });

  it('leaves ordinary text alone', () => {
    const text =
      'Merged #42: tokenizer handles emoji; password reset email copy; key=value docs; ' +
      'see https://example.com/docs/auth and version 2.3.0 from 2026-12-18.';
    expect(scanSecrets(text)).toEqual({ text, findings: [] });
  });

  it('does not flag low-entropy assignments', () => {
    expect(scanSecrets('password=aaaaaaaaaaaaaaaaaaaa').findings).toEqual([]);
  });

  it('redacts configured secret values echoed back verbatim', () => {
    const result = redactKnownValues('failed with secret plain-but-configured-value', [
      'plain-but-configured-value',
    ]);
    expect(result.text).toBe('failed with secret [REDACTED:configured-secret]');
  });

  it('measures entropy', () => {
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy(fakeTokens.generic)).toBeGreaterThan(3.5);
  });
});

describe('redactPii', () => {
  it('redacts e-mail addresses', () => {
    const result = redactPii('Write to help@example.com or ana.perez+shop@mail.example.org.');
    expect(result.text).toBe('Write to [REDACTED:email] or [REDACTED:email].');
    expect(result.findings).toHaveLength(2);
  });

  it.each([
    '+1 555 010 0199',
    '(555) 010-0199',
    '+54 9 11 5555-0000',
    '011 4555-0000',
    '+5491155550000',
  ])('redacts the phone number %s', (phone) => {
    const result = redactPii(`Call ${phone} today`);
    expect(result.text).toBe('Call [REDACTED:phone] today');
    expect(result.findings).toEqual([{ kind: 'phone' }]);
  });

  it.each([
    'Released 2026-12-18 with 1,250 orders',
    'Version 10.2.3.4 is out',
    'Merged #12345678',
    'Order id 1234567890',
    'We shipped 12 000 000 units',
    'Server 192.168.100.200',
    'From 2026-12-14 10:00 to 2026-12-21 10:00',
  ])('leaves "%s" alone', (text) => {
    expect(redactPii(text)).toEqual({ text, findings: [] });
  });
});
