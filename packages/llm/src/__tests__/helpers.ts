// Test doubles: a scripted fetch (no network), a recording budget and an instant clock.
import { Buffer } from 'node:buffer';
import type { Budget, CostRecord, Reservation, ReserveResult } from '../budget.js';
import type { Clock } from '../metered.js';
import type { FetchLike } from '../types.js';

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The JSON body, or {} when the request had none. */
  body: Record<string, unknown>;
}

/**
 * One scripted answer. A JSON body is sent as application/json; a Uint8Array body is sent as is,
 * with the content type from `headers` (media downloads, audio).
 */
export type Scripted =
  | { status: number; body: unknown; headers?: Record<string, string> }
  | ((signal: AbortSignal) => Promise<Response>);

/** A fetch that answers from a script, in order, and records every request it gets. */
export function scriptedFetch(...script: Scripted[]) {
  const requests: RecordedRequest[] = [];
  const fetch: FetchLike = async (url, init) => {
    requests.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body:
        init.body === undefined || init.body === null
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>),
    });
    const next = script.shift();
    if (!next) throw new Error(`scriptedFetch: unexpected request #${requests.length} to ${url}`);
    if (typeof next === 'function') return next(init.signal as AbortSignal);
    if (next.body instanceof Uint8Array) {
      return new Response(next.body, { status: next.status, headers: next.headers });
    }
    if (next.body === null)
      return new Response(null, { status: next.status, headers: next.headers });
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  };
  return { fetch, requests };
}

export type BudgetEvent =
  | { type: 'reserve'; step: string; estimateUsd: number; provider: string; model: string }
  | { type: 'settle'; reservationId: string; cost: CostRecord }
  | { type: 'release'; reservationId: string };

/** Records every budget call; refuses when `refuse` is set. */
export function recordingBudget(refuse?: Extract<ReserveResult, { ok: false }>) {
  const events: BudgetEvent[] = [];
  let next = 0;
  const budget: Budget = {
    async reserve(input) {
      events.push({ type: 'reserve', ...input });
      if (refuse) return refuse;
      return { ok: true, reservationId: `r${++next}` };
    },
    async settle(reservation: Reservation, cost: CostRecord) {
      events.push({ type: 'settle', reservationId: reservation.reservationId, cost });
    },
    async release(reservation: Reservation) {
      events.push({ type: 'release', reservationId: reservation.reservationId });
    },
  };
  return { budget, events };
}

/** A clock whose sleeps return at once and advance `now`; records every sleep. */
export function instantClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => now,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  };
  return { clock, sleeps };
}

/** Narrows away undefined, failing the test when the value is missing. */
export function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value');
  return value;
}

/** Bytes that stand in for a media file. */
export const fakeBytes = (size: number, fill = 7) => new Uint8Array(size).fill(fill);

/** A minimal PCM WAV (mono, 16-bit) of `seconds` at `rate` Hz, base64-encoded. */
export function wavBase64(seconds: number, rate = 24_000): string {
  const dataBytes = Math.round(seconds * rate * 2);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString('base64');
}

/** The event types in order, e.g. ['reserve', 'settle']. */
export const eventTypes = (events: BudgetEvent[]) => events.map((e) => e.type);
