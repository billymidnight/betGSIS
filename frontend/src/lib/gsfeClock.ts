// Shared time base for the GSFE countdown.
//
// The database stores the absolute instant a clock ends. Each browser works out
// how far its own timer is from database time, then counts down to that instant.
// Nobody's PC clock setting matters, and refreshing or joining late lands on the
// same second as everyone else.
import { useEffect, useState } from 'react';

export interface ClockSample { offset: number; err: number }

// One probe: the server read its clock somewhere between send and receive, so
// assume the midpoint. The error can never exceed half the round trip.
export async function probe(serverNow: () => Promise<number>, local: () => number): Promise<ClockSample> {
  const t0 = local();
  const server = await serverNow();
  const t1 = local();
  return { offset: server - (t0 + t1) / 2, err: (t1 - t0) / 2 };
}

// Several probes; the fastest round trip has the tightest error bound.
export async function measureOffset(serverNow: () => Promise<number>, local: () => number, samples = 6): Promise<ClockSample> {
  let best: ClockSample | null = null;
  for (let i = 0; i < samples; i++) {
    const s = await probe(serverNow, local);
    if (!best || s.err < best.err) best = s;
  }
  return best as ClockSample;
}

// Timestamps arrive as ISO text from the database. Accept the variants that
// some browsers choke on (6-digit fractions, a space, a "+00" offset).
export function parseTs(v: string | null | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return t;
  const m = String(v).trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d\d)$/, '$1:00');
  const t2 = Date.parse(m);
  return Number.isNaN(t2) ? null : t2;
}

// Whole seconds to show: 1:00 at the start, 0:00 exactly at the bell.
export const secondsLeft = (remainingMs: number) => Math.max(0, Math.ceil(remainingMs / 1000));

export function fmtClock(secs: number): string {
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ── live state ──────────────────────────────────────────────────────────────
// performance.now() is immune to the user (or Windows) changing the PC clock.
const local = () => performance.now();
let current: ClockSample | null = null;
const listeners = new Set<() => void>();

export const serverNowMs = (): number | null => (current ? local() + current.offset : null);

// Keeps the offset fresh while GSFE is on screen. Returns a stop function.
export function startClockSync(serverNow: () => Promise<number>): () => void {
  let stopped = false, busy = false, backoff = 2000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wall = Date.now() - local();

  const sync = async () => {
    if (busy || stopped) return;
    busy = true;
    clearTimeout(timer);
    let next = 60000;
    try {
      const s = await measureOffset(serverNow, local);
      if (stopped) return;
      current = s;
      backoff = 2000;
      listeners.forEach((f) => f());
    } catch {
      next = backoff;
      backoff = Math.min(30000, backoff * 2);
    } finally {
      busy = false;
      wall = Date.now() - local();
      if (!stopped) timer = setTimeout(sync, next);
    }
  };
  const onVisible = () => { if (!document.hidden) sync(); };
  // A laptop waking from sleep makes the two local clocks disagree: resync.
  const watch = setInterval(() => { if (Math.abs(Date.now() - local() - wall) > 250) sync(); }, 1000);

  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', sync);
  sync();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(watch);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', sync);
  };
}

// Runs `onTick(remainingMs)` now, on every shared second boundary, at zero, and
// after each resync. remainingMs is null until the first sync lands.
function follow(endsMs: number, onTick: (remaining: number | null) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    clearTimeout(timer);
    const now = serverNowMs();
    const rem = now === null ? null : endsMs - now;
    onTick(rem);
    if (rem !== null && rem > 0) timer = setTimeout(run, (rem % 1000) + 1);
  };
  listeners.add(run);
  run();
  return () => { listeners.delete(run); clearTimeout(timer); };
}

// Calls `cb` once when `beforeMs` are left. Skipped if that moment has already
// passed (someone joining late shouldn't hear an old warning).
export function atRemaining(endsMs: number, beforeMs: number, cb: () => void): () => void {
  let settled = false;
  return follow(endsMs - beforeMs, (r) => {
    if (settled || r === null || r > 0) return;
    settled = true;
    if (r > -1500) cb();
  });
}

// Seconds left, re-rendering once per second. null = still syncing.
export function useSecondsLeft(endsMs: number): number | null {
  const [secs, setSecs] = useState<number | null>(null);
  useEffect(() => follow(endsMs, (r) => setSecs(r === null ? null : secondsLeft(r))), [endsMs]);
  return secs;
}

// True once the clock has hit zero. Only re-renders at that moment.
export function useClockDone(endsMs: number | null): boolean {
  const [doneFor, setDoneFor] = useState<number | null>(null);
  useEffect(() => {
    if (endsMs === null) return;
    return follow(endsMs, (r) => { if (r !== null) setDoneFor(r <= 0 ? endsMs : null); });
  }, [endsMs]);
  return endsMs !== null && doneFor === endsMs;
}

// Once the clock hits zero, calls `record` (spread out a little so everyone
// doesn't hit the database at once) and retries until stopped.
export function whenClockEnds(endsMs: number, record: () => Promise<unknown>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async () => {
    try { await record(); } catch { /* retry */ }
    if (!stopped) timer = setTimeout(attempt, 1500);
  };
  const unfollow = follow(endsMs, (r) => {
    if (r !== null && r <= 0 && timer === undefined) timer = setTimeout(attempt, Math.random() * 300);
  });
  return () => { stopped = true; unfollow(); clearTimeout(timer); };
}
