import React, { useState } from 'react';
import { fmtClock, useSecondsLeft } from '../../lib/gsfeClock';

// Countdown everyone sees. Ticks on its own so the ladder doesn't re-render.
export function ClockBar({ startedMs, endsMs, ended }: { startedMs: number; endsMs: number; ended: boolean }) {
  const live = useSecondsLeft(endsMs);
  const secs = ended ? 0 : live;
  const total = Math.max(1, Math.round((endsMs - startedMs) / 1000));
  const tone = secs === null ? '' : secs === 0 ? 'ended' : secs <= 10 ? 'hot' : secs <= 30 ? 'warm' : '';
  return (
    <div className={`gx-clock ${tone}`}>
      <div className="gx-clock-fill" style={{ transform: `scaleX(${secs === null ? 1 : Math.min(1, secs / total)})` }} />
      <span className="gx-clock-k">{secs === 0 ? 'CLOCK ENDED' : 'TRADING HALTS IN'}</span>
      <span className="gx-clock-v">{secs === null ? 'syncing…' : fmtClock(secs)}</span>
    </div>
  );
}

// Bookie-only: set minutes + seconds and start, or stop a running clock.
export function ClockControls({ status, running, onClock }: {
  status: string; running: boolean; onClock: (seconds: number | null) => Promise<void>;
}) {
  const [min, setMin] = useState('2');
  const [sec, setSec] = useState('0');
  const [busy, setBusy] = useState(false);
  const total = Math.floor(Number(min) || 0) * 60 + Math.floor(Number(sec) || 0);
  const ok = total >= 1 && total <= 86400 && Number(min) >= 0 && Number(sec) >= 0;
  const go = async (s: number | null) => {
    setBusy(true);
    try { await onClock(s); } finally { setBusy(false); }
  };
  if (running) {
    return <button className="gx-bk warn" disabled={busy} title="Call the clock off. Trading stays open" onClick={() => go(null)}>■ STOP CLOCK</button>;
  }
  const label = status === 'pending' ? 'LAUNCH + CLOCK' : status === 'halted' ? 'RESUME + CLOCK' : 'START CLOCK';
  return (
    <span className="gx-clock-set">
      <input type="number" min={0} aria-label="Clock minutes" value={min} onChange={(e) => setMin(e.target.value)} /><em>m</em>
      <input type="number" min={0} max={59} aria-label="Clock seconds" value={sec} onChange={(e) => setSec(e.target.value)} /><em>s</em>
      <button className="gx-bk go" disabled={busy || !ok} title="Opens trading for this long, then halts automatically" onClick={() => go(total)}>⏱ {label}</button>
    </span>
  );
}
