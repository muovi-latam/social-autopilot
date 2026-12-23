// A tiny, safe JSON path for reading one value out of a provider's response: dot and bracket
// access only (`data.images[0].url`, `output['file.url']`), no wildcards, filters or eval. Only
// own properties are read, so a path can never reach a prototype.

export type PathSegment = string | number;

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

/** Parses `a.b[0]['c d']`, with an optional leading `$` or `$.`. Throws on anything else. */
export function parsePath(expression: string): PathSegment[] {
  let rest = expression.trim();
  if (rest.startsWith('$')) rest = rest.slice(1).replace(/^\./, '');
  const segments: PathSegment[] = [];
  let i = 0;
  const fail = (why: string): never => {
    throw new Error(`invalid result path "${expression}": ${why}`);
  };
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '[') {
      const close = rest.indexOf(']', i);
      if (close < 0) fail('unclosed [');
      const inner = rest.slice(i + 1, close).trim();
      const quoted = /^(['"])(.*)\1$/.exec(inner);
      if (quoted) segments.push(quoted[2] ?? '');
      else if (/^\d+$/.test(inner)) segments.push(Number(inner));
      else fail(`[${inner}] is neither an index nor a quoted key`);
      i = close + 1;
      if (rest[i] === '.') i++;
    } else {
      const match = /^[A-Za-z_$][\w$-]*/.exec(rest.slice(i));
      if (!match) fail(`unexpected "${ch}" at ${i}`);
      const name = (match as RegExpExecArray)[0];
      segments.push(name);
      i += name.length;
      if (rest[i] === '.') {
        i++;
        if (i >= rest.length) fail('ends with a dot');
      } else if (i < rest.length && rest[i] !== '[') fail(`unexpected "${rest[i]}" at ${i}`);
    }
  }
  if (segments.length === 0) fail('empty');
  for (const s of segments)
    if (typeof s === 'string' && FORBIDDEN.has(s)) fail(`"${s}" is not allowed`);
  return segments;
}

/** The value at `path`, or undefined when any step is missing. */
export function getPath(value: unknown, path: readonly PathSegment[]): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return undefined;
      current = current[segment];
    } else {
      if (typeof current !== 'object' || current === null || Array.isArray(current))
        return undefined;
      if (!Object.hasOwn(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}
