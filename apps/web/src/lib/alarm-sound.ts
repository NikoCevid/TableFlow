'use client';

/** One note: when (s after the start), how high (Hz), how long (s). */
export interface Tone {
  readonly offset: number;
  readonly frequency: number;
  readonly duration: number;
}

/** How a sound is played: its waveform and loudness (peak gain), and its notes. */
export interface Sound {
  readonly wave: OscillatorType;
  readonly peak: number;
  readonly tones: readonly Tone[];
}

/**
 * The board's one sound (A-213, 10): a new ticket, and a ticket that has
 * waited too long, sound the same, ONCE per ticket (and the overdue one again
 * every 2 minutes; see `ticketSounds`). Loud enough for a noisy bar from a
 * tablet speaker: a triangle wave (fuller than a sine at the same level),
 * near full gain, three rising notes.
 */
export const ORDER_SOUND: Sound = {
  wave: 'triangle',
  peak: 0.9,
  tones: [
    { offset: 0, frequency: 1047, duration: 0.18 },
    { offset: 0.2, frequency: 1319, duration: 0.18 },
    { offset: 0.4, frequency: 1568, duration: 0.4 },
  ],
};

/** The part of an AudioContext a sound needs (a fake one in tests). */
export type AudioOutput = Pick<
  AudioContext,
  'state' | 'currentTime' | 'destination' | 'createOscillator' | 'createGain'
>;

/** Plays `sound` on `output`, only while it runs: a suspended or closed one is silent. */
export function play(output: AudioOutput | null, sound: Sound): void {
  if (output?.state !== 'running') return;
  const start = output.currentTime;
  for (const tone of sound.tones) {
    const oscillator = output.createOscillator();
    const gain = output.createGain();
    oscillator.type = sound.wave;
    oscillator.frequency.value = tone.frequency;
    const at = start + tone.offset;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(sound.peak, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + tone.duration);
    oscillator.connect(gain).connect(output.destination);
    oscillator.start(at);
    oscillator.stop(at + tone.duration + 0.02);
  }
}

/**
 * The board's sounds, made with Web Audio (no file to load). Browsers only
 * allow sound after a user gesture, so the dashboard asks the waiter to
 * switch it on once; `unlock()` must run inside that click. While it is off,
 * nothing plays.
 */
export class AlarmSound {
  private context: AudioContext | null = null;

  /** `onStateChange(running)`: the browser suspended or resumed the sound. */
  constructor(private readonly onStateChange: (running: boolean) => void = () => undefined) {}

  get enabled(): boolean {
    return this.context !== null && this.context.state === 'running';
  }

  async unlock(): Promise<boolean> {
    if (typeof window === 'undefined' || !('AudioContext' in window)) return false;
    if (this.context === null) {
      const context = new AudioContext();
      context.addEventListener('statechange', () => {
        if (this.context === context) this.onStateChange(context.state === 'running');
      });
      this.context = context;
    }
    try {
      await this.context.resume();
    } catch {
      return false;
    }
    return this.enabled;
  }

  async disable(): Promise<void> {
    const context = this.context;
    this.context = null;
    await context?.close();
  }

  /** A ticket sounds: it is new, or it has waited too long (A-213). */
  ring(): void {
    play(this.context, ORDER_SOUND);
  }
}
