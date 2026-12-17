// Ringtone and ringback made with WebAudio, as in the reference.
let ac: AudioContext | null = null;
let toneT: ReturnType<typeof setInterval> | null = null;
let live: OscillatorNode[] = [];

export function unlockAudio(): void {
  try {
    ac = ac || new AudioContext();
    void ac.resume();
  } catch {
    /* no WebAudio */
  }
}

function beep(f: number[], d: number, v = 0.12): void {
  if (!ac) return;
  const g = ac.createGain();
  g.gain.value = v;
  g.connect(ac.destination);
  f.forEach((x) => {
    const o = ac!.createOscillator();
    o.frequency.value = x;
    o.connect(g);
    o.start();
    o.stop(ac!.currentTime + d);
    live.push(o);
  });
}

export function tone(kind?: 'ring' | 'back'): void {
  if (toneT) clearInterval(toneT);
  toneT = null;
  live.forEach((o) => {
    try {
      o.stop();
    } catch {
      /* already stopped */
    }
  });
  live = [];
  if (!kind) return;
  const f = kind === 'ring' ? () => beep([880, 1100], 0.9) : () => beep([425], 1, 0.05);
  f();
  toneT = setInterval(f, kind === 'ring' ? 2500 : 4000);
}
