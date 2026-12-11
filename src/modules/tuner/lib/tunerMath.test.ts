import { describe, expect, it } from 'vitest';
import { tuningById } from '../../../shared/music/tunings';
import {
  centsBetween,
  matchChromatic,
  midiToFreqAt,
  nearestStringIndex,
  normalizeA4,
} from './tunerMath';

describe('tunerMath', () => {
  it('midiToFreqAt follows the A4 reference', () => {
    expect(midiToFreqAt(69, 440)).toBeCloseTo(440, 6);
    expect(midiToFreqAt(69, 432)).toBeCloseTo(432, 6);
    expect(midiToFreqAt(40, 440)).toBeCloseTo(82.407, 2); // E2
  });

  it('matchChromatic names the note and cents at concert pitch', () => {
    const m = matchChromatic(82.41, 440)!;
    expect(m.name).toBe('E2');
    expect(Math.abs(m.cents)).toBeLessThan(1);
    const flatA = matchChromatic(108, 440)!;
    expect(flatA.name).toBe('A2');
    expect(flatA.cents).toBeCloseTo(-31.8, 0);
  });

  it('a 432 Hz reference shifts the reading', () => {
    // 440 Hz is ~+31.8 ¢ sharp of A4 when calibrated to 432.
    const m = matchChromatic(440, 432)!;
    expect(m.name).toBe('A4');
    expect(m.cents).toBeCloseTo(31.77, 1);
    expect(m.freq).toBeCloseTo(432, 6);
  });

  it('rejects silence', () => {
    expect(matchChromatic(-1)).toBeNull();
    expect(matchChromatic(0)).toBeNull();
  });

  it('centsBetween is signed', () => {
    expect(centsBetween(220, 110)).toBeCloseTo(1200, 6);
    expect(centsBetween(110, 220)).toBeCloseTo(-1200, 6);
  });

  it('nearestStringIndex picks the closest open string', () => {
    const std = tuningById('standard-e');
    expect(nearestStringIndex(82.41, std, 440)).toBe(0); // low E
    expect(nearestStringIndex(196.9, std, 440)).toBe(3); // G3
    expect(nearestStringIndex(108, std, 440)).toBe(1); // flat A2
    expect(nearestStringIndex(1000, std, 440)).toBe(-1); // nowhere near
  });

  it('normalizeA4 clamps and rounds', () => {
    expect(normalizeA4(440)).toBe(440);
    expect(normalizeA4(400)).toBe(432);
    expect(normalizeA4(500)).toBe(446);
    expect(normalizeA4(441.6)).toBe(442);
    expect(normalizeA4('nope')).toBe(440);
  });
});
