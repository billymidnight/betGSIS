// GSFE match sounds (WebAudio synth, no assets).
//   Aggressor: a sharp two-step "zip". Rising when you lift the offer, falling when you hit the bid.
//   Rester:    a bell "ding" when someone trades against your resting order.
//              Higher bell when your bid got hit (you bought), lower when your offer got lifted.
const KEY = 'gsfe_sound_on';
let ctx: AudioContext | null = null;

function ac(): AudioContext | null {
  try {
    if (!ctx) ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

export function gsfeSoundOn(): boolean {
  try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
}
export function setGsfeSoundOn(on: boolean) {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

function tone(c: AudioContext, freq: number, start: number, dur: number, type: OscillatorType, vol: number, glideTo?: number) {
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, start);
  if (glideTo) o.frequency.exponentialRampToValueAtTime(glideTo, start + dur);
  g.gain.setValueAtTime(0.0001, start);
  g.gain.exponentialRampToValueAtTime(vol, start + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  o.connect(g).connect(c.destination);
  o.start(start);
  o.stop(start + dur + 0.02);
}

// Throttle so a sweep through many levels is one sound, not a machine gun.
let lastAggr = 0, lastHit = 0;

export function soundAggress(side: 'B' | 'S') {
  if (!gsfeSoundOn()) return;
  const now = performance.now();
  if (now - lastAggr < 60) return;
  lastAggr = now;
  const c = ac(); if (!c) return;
  const t = c.currentTime;
  const [a, b] = side === 'B' ? [740, 1180] : [1180, 740];
  tone(c, a, t, 0.07, 'square', 0.07);
  tone(c, b, t + 0.065, 0.11, 'square', 0.07);
  tone(c, b * 2, t + 0.065, 0.09, 'sine', 0.03);
}

export function soundRestingHit(mySide: 'B' | 'S') {
  if (!gsfeSoundOn()) return;
  const now = performance.now();
  if (now - lastHit < 80) return;
  lastHit = now;
  const c = ac(); if (!c) return;
  const t = c.currentTime;
  const base = mySide === 'B' ? 1318.5 : 987.8;   // E6 / B5
  tone(c, base, t, 0.55, 'sine', 0.12);
  tone(c, base * 2.01, t, 0.35, 'sine', 0.04);
  tone(c, base * 3.0, t + 0.005, 0.18, 'triangle', 0.02);
}
