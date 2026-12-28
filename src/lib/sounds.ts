let sharedCtx: AudioContext | null = null;
let unlocked = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedCtx) {
    sharedCtx = new AudioCtx();
  }
  return sharedCtx;
}

/**
 * Unlocks Web Audio on the first user gesture so subsequent async chimes
 * (device connect / transfer complete) play reliably on mobile and desktop browsers.
 */
export function unlockAudio(): void {
  if (unlocked) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  // Play a 1-sample silent buffer to satisfy iOS Safari audio unlock
  try {
    const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
    unlocked = true;
  } catch {
    // Retry on next gesture
  }
}

interface ToneSpec {
  freq: number;
  startOffset: number;
  duration: number;
  gain: number;
  type?: OscillatorType;
}

function playSequence(tones: ToneSpec[]): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const run = () => {
    const now = ctx.currentTime + 0.015;
    for (const tone of tones) {
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = tone.type ?? 'sine';
      osc.frequency.setValueAtTime(tone.freq, now + tone.startOffset);

      // Soft rounded envelope: quick gentle fade-in, smooth exponential decay
      const t0 = now + tone.startOffset;
      const peak = Math.max(0.001, tone.gain);
      gainNode.gain.setValueAtTime(0.0001, t0);
      gainNode.gain.linearRampToValueAtTime(peak, t0 + 0.018);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.duration);

      osc.connect(gainNode);
      gainNode.connect(ctx.destination);

      osc.start(t0);
      osc.stop(t0 + tone.duration + 0.02);
    }
  };

  if (ctx.state === 'suspended') {
    void ctx.resume().then(run).catch(() => {});
  } else {
    run();
  }
}

/**
 * Subtle ascending two-note glass chime when a paired device connects.
 */
export function playDeviceConnectedSound(): void {
  playSequence([
    { freq: 587.33, startOffset: 0, duration: 0.22, gain: 0.06, type: 'sine' }, // D5
    { freq: 880.0, startOffset: 0.09, duration: 0.34, gain: 0.075, type: 'sine' }, // A5
    { freq: 1760.0, startOffset: 0.09, duration: 0.22, gain: 0.015, type: 'triangle' }, // soft harmonic shimmer
  ]);
}

/**
 * Warm three-note major chord chime when a file transfer successfully completes.
 */
export function playTransferCompleteSound(): void {
  playSequence([
    { freq: 523.25, startOffset: 0, duration: 0.3, gain: 0.06, type: 'sine' }, // C5
    { freq: 659.25, startOffset: 0.085, duration: 0.34, gain: 0.065, type: 'sine' }, // E5
    { freq: 783.99, startOffset: 0.17, duration: 0.52, gain: 0.075, type: 'sine' }, // G5
    { freq: 1046.5, startOffset: 0.17, duration: 0.44, gain: 0.022, type: 'triangle' }, // C6 gentle overtone
  ]);
}
