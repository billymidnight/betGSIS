// GSFE match sounds (WebAudio synth, no assets).
//   Aggressor: a sharp two-step "zip". Rising when you lift the offer, falling when you hit the bid.
//   Rester:    a gunshot when someone trades against your resting order.
//   Launch:    an opening bell for everyone when a market first opens.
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

// Shared context, for playing the AI voice clips.
export const gsfeAudio = ac;

// Browsers keep sound blocked until the person clicks or presses a key.
export const gsfeAudioReady = () => ctx !== null && ctx.state === 'running';
export function onGsfeAudioChange(cb: () => void): () => void {
  const c = ac();
  if (!c) return () => {};
  c.addEventListener('statechange', cb);
  return () => c.removeEventListener('statechange', cb);
}

// A burst of filtered noise: the crack and the rumble of the gunshot.
function noise(c: AudioContext, start: number, dur: number, vol: number, type: BiquadFilterType, from: number, to: number) {
  const buf = c.createBuffer(1, Math.ceil(c.sampleRate * dur), c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource();
  const f = c.createBiquadFilter();
  const g = c.createGain();
  src.buffer = buf;
  f.type = type;
  f.frequency.setValueAtTime(from, start);
  f.frequency.exponentialRampToValueAtTime(to, start + dur);
  g.gain.setValueAtTime(vol, start);
  g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  src.connect(f).connect(g).connect(c.destination);
  src.start(start);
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
  // Gunshot: sharp crack, chest thump, rolling tail. Slightly deeper when your
  // offer got lifted than when your bid got hit.
  const k = mySide === 'B' ? 1 : 0.8;
  noise(c, t, 0.05, 0.45, 'highpass', 1800 * k, 900 * k);
  noise(c, t, 0.22, 0.4, 'lowpass', 5200 * k, 300 * k);
  tone(c, 170 * k, t, 0.2, 'sine', 0.4, 42);
  noise(c, t + 0.05, 0.7, 0.09, 'lowpass', 1100 * k, 120);
}

// Closing bell: an electric exchange bell ringing for about two seconds,
// a hammer rattling a metal gong 20 times a second, then ringing out.
export function soundHaltBell() {
  if (!gsfeSoundOn()) return;
  const c = ac(); if (!c) return;
  const t = c.currentTime, ring = 2.1, tail = 1.2;
  const out = c.createGain();
  out.gain.setValueAtTime(0.0001, t);
  out.gain.exponentialRampToValueAtTime(0.22, t + 0.02);
  out.gain.setValueAtTime(0.22, t + ring);
  out.gain.exponentialRampToValueAtTime(0.0001, t + ring + tail);
  // the hammer: switches the bell on and off ~20 times a second
  const strike = c.createGain();
  strike.gain.value = 0.55;
  const lfo = c.createOscillator(), depth = c.createGain();
  lfo.type = 'square'; lfo.frequency.value = 20;
  depth.gain.setValueAtTime(0.45, t);
  depth.gain.setValueAtTime(0.45, t + ring);
  depth.gain.linearRampToValueAtTime(0, t + ring + 0.05);
  lfo.connect(depth).connect(strike.gain);
  strike.connect(out).connect(c.destination);
  // inharmonic partials give the metallic gong colour
  for (const [f, v] of [[1046, 0.5], [1572, 0.32], [2214, 0.2], [2930, 0.12], [3850, 0.06]] as const) {
    const o = c.createOscillator(), g = c.createGain();
    o.type = 'sine'; o.frequency.value = f; g.gain.value = v;
    o.connect(g).connect(strike);
    o.start(t); o.stop(t + ring + tail + 0.05);
  }
  lfo.start(t); lfo.stop(t + ring + tail + 0.05);
}

// Opening bell: three strikes of a brass bell.
export function soundLaunch() {
  if (!gsfeSoundOn()) return;
  const c = ac(); if (!c) return;
  for (let i = 0; i < 3; i++) {
    const t = c.currentTime + i * 0.34;
    const ring = i === 2 ? 1.9 : 0.8;
    tone(c, 784, t, ring, 'sine', 0.16);
    tone(c, 784 * 2.0, t, ring * 0.7, 'sine', 0.07);
    tone(c, 784 * 2.76, t, ring * 0.5, 'sine', 0.05);
    tone(c, 784 * 5.4, t, 0.12, 'triangle', 0.03);
  }
}
