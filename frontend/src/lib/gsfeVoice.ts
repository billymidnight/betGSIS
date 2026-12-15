// AI voice warnings for the synced clock: 30 seconds left and 10 seconds left.
// Each clip is fetched as soon as the clock starts, then played off the synced
// clock, so every trader hears it at the same moment. If a clip isn't ready the
// browser's own voice says it instead.
import { fetchGsfeClockVoice } from './api/api';
import { atRemaining } from './gsfeClock';
import { gsfeAudio, gsfeSoundOn } from './gsfeSounds';

const WARNINGS = [
  { secs: 30, words: 'Thirty seconds' },
  { secs: 10, words: 'Ten seconds' },
];
const LEAD_MS = 5000;   // only warn if the clock was started at least 5s before it

function speak(text: string) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.1;
    window.speechSynthesis.speak(u);
  } catch { /* no voice available */ }
}

function armOne(contractId: number, name: string, endsMs: number, secs: number, words: string): () => void {
  let stopped = false;
  let clip: AudioBuffer | null = null;
  let source: AudioBufferSourceNode | null = null;

  (async () => {
    try {
      const r = await fetchGsfeClockVoice(contractId, secs);
      const bytes = Uint8Array.from(atob(r.audio_b64), (ch) => ch.charCodeAt(0));
      const ctx = gsfeAudio();
      if (ctx && !stopped) clip = await ctx.decodeAudioData(bytes.buffer);
    } catch { /* fall back to the browser voice */ }
  })();

  const cancel = atRemaining(endsMs, secs * 1000, () => {
    if (stopped || !gsfeSoundOn()) return;
    const ctx = gsfeAudio();
    if (ctx && clip && ctx.state === 'running') {
      source = ctx.createBufferSource();
      source.buffer = clip;
      source.connect(ctx.destination);
      source.start();
    } else {
      speak(`${words} left on ${name}!`);
    }
  });

  return () => {
    stopped = true;
    cancel();
    try { source?.stop(); } catch { /* already finished */ }
  };
}

export function armClockVoice(contractId: number, name: string, startedMs: number, endsMs: number): () => void {
  const stops = WARNINGS
    .filter((w) => endsMs - startedMs >= w.secs * 1000 + LEAD_MS)
    .map((w) => armOne(contractId, name, endsMs, w.secs, w.words));
  return () => stops.forEach((stop) => stop());
}
