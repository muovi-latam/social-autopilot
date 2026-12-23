import {
  SIGNAL_LIMITS,
  costInputSchema,
  signalInputSchema,
  SOURCE_COST_STEP,
  type SignalInput,
  type SourceCost,
  type SourcePlugin,
  type SourceWarning,
} from './contract.js';
import { redactPii } from './safety/pii.js';
import { redactKnownValues, scanSecrets } from './safety/secrets.js';
import { collapseWhitespace, truncate } from './text.js';

export interface RunSourceOptions {
  /** The plugin's config as stored (unvalidated). */
  config: unknown;
  since: Date;
  until: Date;
  /** All secrets available to the brand; only the ones the plugin declares are passed on. */
  secrets?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface SourceRunResult {
  signals: SignalInput[];
  costs: SourceCost[];
  warnings: SourceWarning[];
}

export class SourceConfigError extends Error {
  constructor(
    readonly sourceId: string,
    readonly issues: string[],
  ) {
    super(`Invalid config for source "${sourceId}": ${issues.join('; ')}`);
    this.name = 'SourceConfigError';
  }
}

const MAX_PAYLOAD_DEPTH = 6;
const MAX_PAYLOAD_ARRAY = 50;
const MAX_PAYLOAD_KEYS = 50;

export function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
}

/** Counts what each guard removed from one signal, for one warning per signal. */
class Redactions {
  private readonly kinds = new Map<string, number>();

  add(kinds: readonly { kind: string }[]): void {
    for (const { kind } of kinds) this.kinds.set(kind, (this.kinds.get(kind) ?? 0) + 1);
  }

  get empty(): boolean {
    return this.kinds.size === 0;
  }

  describe(): string {
    return [...this.kinds.entries()].map(([kind, count]) => `${kind} x${count}`).join(', ');
  }
}

/** Secret scanner, configured-secret echo, then PII guard, then whitespace and length. */
function cleanText(
  text: string,
  secretValues: readonly string[],
  redactions: Redactions,
  max: number,
  collapse: boolean,
): string {
  const scanned = scanSecrets(text);
  const echoed = redactKnownValues(scanned.text, secretValues);
  const pii = redactPii(echoed.text);
  redactions.add(scanned.findings);
  redactions.add(echoed.findings);
  redactions.add(pii.findings);
  const out = collapse ? collapseWhitespace(pii.text) : pii.text.trim();
  return truncate(out, max);
}

function cleanJson(
  value: unknown,
  depth: number,
  secretValues: readonly string[],
  redactions: Redactions,
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    return cleanText(value, secretValues, redactions, SIGNAL_LIMITS.payloadStringMax, false);
  }
  if (depth >= MAX_PAYLOAD_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_PAYLOAD_ARRAY)
      .map((item) => cleanJson(item, depth + 1, secretValues, redactions))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, MAX_PAYLOAD_KEYS)) {
      const cleanKey = cleanText(key, secretValues, redactions, 100, true);
      const cleaned = cleanJson(item, depth + 1, secretValues, redactions);
      if (cleaned !== undefined) out[cleanKey] = cleaned;
    }
    return out;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== 'string' && !(value instanceof Date)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Runs one source plugin with every safety rule applied to what it returns.
 * Plugins cannot opt out: the server only stores what comes out of here.
 */
export async function runSource<Config>(
  plugin: SourcePlugin<Config>,
  options: RunSourceOptions,
): Promise<SourceRunResult> {
  if (!(options.since < options.until)) {
    throw new RangeError('runSource: `since` must be before `until`');
  }
  const parsed = plugin.configSchema.safeParse(options.config);
  if (!parsed.success) {
    throw new SourceConfigError(
      plugin.id,
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }

  const secrets: Record<string, string | undefined> = {};
  for (const spec of plugin.secrets) {
    const value = options.secrets?.[spec.name];
    if (spec.required && !value) {
      throw new SourceConfigError(plugin.id, [`missing required secret "${spec.name}"`]);
    }
    secrets[spec.name] = value;
  }
  const secretValues = Object.values(secrets).filter((v): v is string => Boolean(v));

  const abortSignal = options.signal ?? new AbortController().signal;
  abortSignal.throwIfAborted();

  const raw = await plugin.collect({
    config: parsed.data,
    since: options.since,
    until: options.until,
    secrets: Object.freeze(secrets),
    signal: abortSignal,
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    sleep: options.sleep ?? abortableSleep(abortSignal),
  });

  const warnings: SourceWarning[] = [];
  const warn = (code: string, message: string, externalKey?: string) => {
    warnings.push(externalKey === undefined ? { code, message } : { code, message, externalKey });
  };

  for (const warning of raw.warnings ?? []) {
    const redactions = new Redactions();
    warn(
      warning.code,
      cleanText(warning.message, secretValues, redactions, 500, true),
      warning.externalKey,
    );
  }

  const signals: SignalInput[] = [];
  const seen = new Set<string>();
  for (const candidate of raw.signals as unknown[]) {
    if (!isRecord(candidate)) {
      warn('signal_rejected', 'A signal was not an object.');
      continue;
    }
    const externalKey = typeof candidate.externalKey === 'string' ? candidate.externalKey : '';
    if (!externalKey || scanSecrets(externalKey).findings.length > 0) {
      warn('signal_rejected', 'A signal had no usable externalKey.');
      continue;
    }
    const observedAt = validDate(candidate.observedAt);
    if (!observedAt) {
      warn('signal_rejected', 'Signal has no valid observedAt.', externalKey);
      continue;
    }
    if (seen.has(externalKey)) {
      warn('signal_duplicate', 'Duplicate externalKey in one run; kept the first.', externalKey);
      continue;
    }

    const redactions = new Redactions();
    const summary = cleanText(
      typeof candidate.summary === 'string' ? candidate.summary : '',
      secretValues,
      redactions,
      SIGNAL_LIMITS.summaryMax,
      true,
    );

    let sourceUrl: string | undefined;
    if (typeof candidate.sourceUrl === 'string' && candidate.sourceUrl) {
      const urlRedactions = new Redactions();
      const cleanedUrl = cleanText(
        candidate.sourceUrl,
        secretValues,
        urlRedactions,
        SIGNAL_LIMITS.sourceUrlMax + 1,
        true,
      );
      if (!urlRedactions.empty) {
        warn('source_url_dropped', `sourceUrl dropped: ${urlRedactions.describe()}`, externalKey);
      } else if (cleanedUrl.length <= SIGNAL_LIMITS.sourceUrlMax) {
        sourceUrl = cleanedUrl;
      } else {
        warn('source_url_dropped', 'sourceUrl longer than the cap.', externalKey);
      }
    }

    let payload = cleanJson(candidate.payload ?? {}, 0, secretValues, redactions);
    if (!isRecord(payload)) payload = {};
    if (Buffer.byteLength(JSON.stringify(payload)) > SIGNAL_LIMITS.payloadBytesMax) {
      warn('payload_dropped', 'Payload larger than the cap; stored without it.', externalKey);
      payload = {};
    }

    const result = signalInputSchema.safeParse({
      source: typeof candidate.source === 'string' ? candidate.source : plugin.id,
      externalKey,
      kind: candidate.kind,
      summary,
      sourceUrl,
      observedAt,
      payload,
    });
    if (!result.success) {
      warn(
        'signal_rejected',
        `Invalid signal: ${result.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')}`,
        externalKey,
      );
      continue;
    }
    if (!redactions.empty) {
      warn('redacted', `Redacted ${redactions.describe()}.`, externalKey);
    }
    if (signals.length >= SIGNAL_LIMITS.signalsPerRunMax) {
      warn('signals_capped', `More than ${SIGNAL_LIMITS.signalsPerRunMax} signals; rest dropped.`);
      break;
    }
    seen.add(externalKey);
    signals.push(result.data);
  }

  const costs: SourceCost[] = [];
  for (const cost of raw.costs) {
    const result = costInputSchema.safeParse(cost);
    if (!result.success) {
      warn('cost_rejected', 'A cost entry was invalid and was not recorded.');
      continue;
    }
    costs.push({ ...result.data, step: SOURCE_COST_STEP });
  }

  return { signals, costs, warnings };
}
