'use client';

/**
 * A short, loud two-tone beep made with Web Audio (no file to load). Browsers
 * only allow sound after a user gesture, so the dashboard asks the waiter to
 * switch it on once; `unlock()` must run inside that click.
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

  beep(): void {
    const context = this.context;
    if (context?.state !== 'running') return;
    const start = context.currentTime;
    for (const [offset, frequency] of [
      [0, 880],
      [0.22, 660],
      [0.44, 880],
    ] as const) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'square';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.4, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.18);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + 0.2);
    }
  }
}
