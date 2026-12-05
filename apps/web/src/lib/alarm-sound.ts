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
 * The alarm: an order has waited too long (the venue's threshold). Loud,
 * harsh (square wave), high–low–high, repeated while anything still waits.
 */
export const ALARM_SOUND: Sound = {
  wave: 'square',
  peak: 0.4,
  tones: [
    { offset: 0, frequency: 880, duration: 0.18 },
    { offset: 0.22, frequency: 660, duration: 0.18 },
    { offset: 0.44, frequency: 880, duration: 0.18 },
  ],
};

/**
 * A new order has just arrived (A-212): a short, soft chime (sine wave), two
 * rising notes, once per arrival. Unlike the alarm in waveform, pitch, rhythm
 * and loudness, so a waiter can tell "new" from "waiting too long" by ear.
 */
export const ARRIVAL_SOUND: Sound = {
  wave: 'sine',
  peak: 0.3,
  tones: [
    { offset: 0, frequency: 1047, duration: 0.14 },
    { offset: 0.15, frequency: 1568, duration: 0.3 },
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
 * neither sound plays.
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

  /** The alarm: something has waited too long. */
  beep(): void {
    play(this.context, ALARM_SOUND);
  }

  /** A new order has arrived (A-212). */
  chime(): void {
    play(this.context, ARRIVAL_SOUND);
  }
}
