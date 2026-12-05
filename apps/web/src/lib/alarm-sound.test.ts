import { describe, expect, it } from 'vitest';
import { ALARM_SOUND, ARRIVAL_SOUND, type AudioOutput, play } from './alarm-sound.ts';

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

describe('the board sounds (A-212)', () => {
  it('play only while the sound is on (the context runs)', () => {
    for (const state of ['suspended', 'closed'] as const) {
      const { fake, played } = output(state);
      play(fake, ARRIVAL_SOUND);
      play(fake, ALARM_SOUND);
      expect(played).toEqual([]);
    }
    play(null, ARRIVAL_SOUND);
  });

  it('a new order and an order waiting too long sound clearly different', () => {
    const arrival = output('running');
    play(arrival.fake, ARRIVAL_SOUND);
    const alarm = output('running');
    play(alarm.fake, ALARM_SOUND);
    expect(arrival.played.map((tone) => tone.wave)).toEqual(['sine', 'sine']);
    expect(alarm.played.map((tone) => tone.wave)).toEqual(['square', 'square', 'square']);
    // Different notes, rhythm and loudness, not only a different waveform.
    const notes = (sound: typeof ALARM_SOUND) => sound.tones.map((tone) => tone.frequency);
    expect(notes(ARRIVAL_SOUND)).not.toEqual(notes(ALARM_SOUND));
    expect(notes(ARRIVAL_SOUND).some((note) => notes(ALARM_SOUND).includes(note))).toBe(false);
    expect(ARRIVAL_SOUND.tones).toHaveLength(2);
    expect(ARRIVAL_SOUND.peak).toBeLessThan(ALARM_SOUND.peak);
  });

  it('the chime is short (under half a second): it never masks the alarm', () => {
    const end = Math.max(...ARRIVAL_SOUND.tones.map((tone) => tone.offset + tone.duration));
    expect(end).toBeLessThanOrEqual(0.5);
  });
});
