import { describe, expect, it } from 'vitest';
import { type AudioOutput, ORDER_SOUND, play } from './alarm-sound.ts';

/** A fake output that records what would be played. */
function output(state: AudioContextState) {
  const played: { wave: string; frequency: number; peak: number }[] = [];
  const fake = {
    state,
    currentTime: 10,
    destination: {},
    createGain: () => {
      const gain = {
        peak: 0,
        gain: {
          setValueAtTime: () => undefined,
          exponentialRampToValueAtTime: (value: number) => {
            gain.peak = Math.max(gain.peak, value);
          },
        },
      };
      return gain;
    },
    createOscillator: () => {
      const oscillator = {
        type: '',
        frequency: { value: 0 },
        connect: (gain: { peak: number }) => ({
          connect: () => {
            played.push({
              wave: oscillator.type,
              frequency: oscillator.frequency.value,
              peak: gain.peak,
            });
          },
        }),
        start: () => undefined,
        stop: () => undefined,
      };
      return oscillator;
    },
  };
  return { fake: fake as unknown as AudioOutput, played };
}

describe('the board sound (A-212, A-213)', () => {
  it('plays only while the sound is on (the context runs)', () => {
    for (const state of ['suspended', 'closed'] as const) {
      const { fake, played } = output(state);
      play(fake, ORDER_SOUND);
      expect(played).toEqual([]);
    }
    play(null, ORDER_SOUND);
  });

  it('is loud: near full gain, louder than the soft chime of A-212 (0.3)', () => {
    const { fake, played } = output('running');
    play(fake, ORDER_SOUND);
    expect(played.map((tone) => tone.wave)).toEqual(['triangle', 'triangle', 'triangle']);
    expect(played.map((tone) => tone.frequency)).toEqual([1047, 1319, 1568]);
    for (const tone of played) expect(tone.peak).toBeGreaterThanOrEqual(0.8);
    expect(ORDER_SOUND.peak).toBeLessThanOrEqual(1);
  });

  it('is short (under a second): one ring per ticket, never a drone', () => {
    const end = Math.max(...ORDER_SOUND.tones.map((tone) => tone.offset + tone.duration));
    expect(end).toBeLessThanOrEqual(1);
  });
});
