// Request templates for the generic HTTP adapter. Strings may hold `{{field}}` placeholders; a
// string that is exactly one placeholder takes the field's value as is (a number stays a number).
// Secrets are never written in the config: a value of the form `{ env: NAME }` (with an optional
// `prefix`, e.g. `Bearer `) is read from the environment when the model is built.

export interface EnvRef {
  env: string;
  prefix?: string;
}

export const isEnvRef = (value: unknown): value is EnvRef =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { env?: unknown }).env === 'string' &&
  Object.keys(value).every((k) => k === 'env' || k === 'prefix');

export type TemplateVars = Record<string, string | number | undefined>;

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;
const WHOLE = /^\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}$/;

/** Placeholder names used anywhere in a template. */
export function placeholders(template: unknown): string[] {
  if (typeof template === 'string')
    return [...template.matchAll(PLACEHOLDER)].map((m) => m[1] ?? '');
  if (Array.isArray(template)) return template.flatMap(placeholders);
  if (template && typeof template === 'object' && !isEnvRef(template)) {
    return Object.values(template).flatMap(placeholders);
  }
  return [];
}

/** `{{` openings that are not a valid placeholder, e.g. `{{a.b}}` or an unclosed `{{x`. */
export function malformedPlaceholders(template: unknown): string[] {
  if (typeof template === 'string') {
    const rest = template.replace(PLACEHOLDER, '');
    const bad = rest.match(/\{\{[^}]*\}?\}?/g);
    return bad ?? [];
  }
  if (Array.isArray(template)) return template.flatMap(malformedPlaceholders);
  if (template && typeof template === 'object' && !isEnvRef(template)) {
    return Object.values(template).flatMap(malformedPlaceholders);
  }
  return [];
}

/** Env variable names referenced anywhere in a template. */
export function envRefs(template: unknown): string[] {
  if (isEnvRef(template)) return [template.env];
  if (Array.isArray(template)) return template.flatMap(envRefs);
  if (template && typeof template === 'object') return Object.values(template).flatMap(envRefs);
  return [];
}

/**
 * Fills a template. `encode` is applied to substituted values inside a larger string (used for
 * URLs). A placeholder whose value is undefined is an error, never an empty string.
 */
export function render(
  template: unknown,
  vars: TemplateVars,
  env: Record<string, string | undefined>,
  encode: (value: string) => string = (v) => v,
): unknown {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template);
    if (whole) return value(whole[1] ?? '', vars);
    return template.replace(PLACEHOLDER, (_, name: string) => encode(String(value(name, vars))));
  }
  if (isEnvRef(template)) {
    const secret = env[template.env];
    if (!secret) throw new Error(`environment variable ${template.env} is not set`);
    return `${template.prefix ?? ''}${secret}`;
  }
  if (Array.isArray(template)) return template.map((t) => render(t, vars, env, encode));
  if (template && typeof template === 'object') {
    return Object.fromEntries(
      Object.entries(template).map(([k, v]) => [k, render(v, vars, env, encode)]),
    );
  }
  return template;
}

function value(name: string, vars: TemplateVars): string | number {
  const v = vars[name];
  if (v === undefined) throw new Error(`template field {{${name}}} has no value for this request`);
  return v;
}
