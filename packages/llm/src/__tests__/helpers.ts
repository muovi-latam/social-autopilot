// Test doubles: a scripted fetch (no network), a recording budget and an instant clock.
import type { Budget, CostRecord, Reservation, ReserveResult } from '../budget.js';
import type { Clock } from '../metered.js';
import type { FetchLike } from '../types.js';

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Scripted =
  | { status: number; body: unknown; headers?: Record<string, string> }
  | ((signal: AbortSignal) => Promise<Response>);

/** A fetch that answers from a script, in order, and records every request it gets. */
export function scriptedFetch(...script: Scripted[]) {
  const requests: RecordedRequest[] = [];
  const fetch: FetchLike = async (url, init) => {
    requests.push({
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    const next = script.shift();
    if (!next) throw new Error(`scriptedFetch: unexpected request #${requests.length} to ${url}`);
    if (typeof next === 'function') return next(init.signal as AbortSignal);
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
