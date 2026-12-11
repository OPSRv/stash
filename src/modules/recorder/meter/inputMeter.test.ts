import { describe, expect, it } from 'vitest';
import {
  METER_FLOOR_DB,
  PEAK_HOLD_MS,
  RELEASE_DB_PER_SEC,
  analyseBlock,
  createMeterState,
  dbToFraction,
  formatDb,
  resetClip,
  silenceMeter,
  stepMeter,
  toDb,
} from './inputMeter';

describe('analyseBlock', () => {
  it('returns peak and RMS with gain applied', () => {
    const b = analyseBlock([0.1, -0.5, 0.25, 0], 2);
    expect(b.peak).toBeCloseTo(1);
    expect(b.rms).toBeCloseTo(Math.sqrt((0.04 + 1 + 0.25) / 4));
    expect(b.clipped).toBe(false); // exactly 1.0 once is not a run
  });

  it('flags a run of near-full-scale samples as clipped', () => {
    expect(analyseBlock([0.2, 0.995, -0.99, 0.999, 0.1]).clipped).toBe(true);
    expect(analyseBlock([0.995, 0.5, 0.995, 0.5, 0.995]).clipped).toBe(false);
  });

  it('flags any over (gain past full scale) as clipped', () => {
    expect(analyseBlock([0.1, 0.6, 0.1], 2).clipped).toBe(true);
  });

  it('handles an empty block', () => {
    expect(analyseBlock([])).toEqual({ peak: 0, rms: 0, clipped: false });
  });
});

describe('dB helpers', () => {
  it('maps linear to dBFS with a floor', () => {
    expect(toDb(1)).toBeCloseTo(0);
    expect(toDb(0.5)).toBeCloseTo(-6.02, 1);
    expect(toDb(0)).toBe(METER_FLOOR_DB);
    expect(toDb(1e-9)).toBe(METER_FLOOR_DB);
  });

  it('maps dBFS onto 0..1', () => {
    expect(dbToFraction(METER_FLOOR_DB)).toBe(0);
    expect(dbToFraction(0)).toBe(1);
    expect(dbToFraction(6)).toBe(1);
    expect(dbToFraction(-12)).toBeCloseTo(0.8);
  });

  it('formats the readout', () => {
    expect(formatDb(-12.4)).toBe('−12 dB');
    expect(formatDb(-0.2)).toBe('0 dB');
    expect(formatDb(METER_FLOOR_DB)).toBe('−∞ dB');
  });
});

describe('stepMeter ballistics', () => {
  it('attacks instantly and releases at the release rate', () => {
    const s = createMeterState();
    stepMeter(s, 1, false, 16);
    expect(s.levelDb).toBeCloseTo(0);
    stepMeter(s, 0, false, 500);
    expect(s.levelDb).toBeCloseTo(-RELEASE_DB_PER_SEC * 0.5);
  });

  it('holds the peak for the hold time, then lets it fall', () => {
    const s = createMeterState();
    stepMeter(s, 0.5, false, 16);
    const peak = s.holdDb;
    stepMeter(s, 0, false, PEAK_HOLD_MS - 1);
    expect(s.holdDb).toBe(peak);
    stepMeter(s, 0, false, 1); // hold time spent
    stepMeter(s, 0, false, 100);
    expect(s.holdDb).toBeLessThan(peak);
    expect(s.holdDb).toBeGreaterThanOrEqual(s.levelDb);
  });

  it('reduced motion: level jumps, hold drops straight to the level', () => {
    const s = createMeterState();
    stepMeter(s, 1, false, 100, { instant: true });
    stepMeter(s, 0.01, false, 100, { instant: true });
    expect(s.levelDb).toBeCloseTo(-40);
    stepMeter(s, 0.01, false, PEAK_HOLD_MS, { instant: true });
    stepMeter(s, 0.01, false, 100, { instant: true });
    expect(s.holdDb).toBeCloseTo(-40);
  });

  it('latches clip until reset; silence keeps the latch', () => {
    const s = createMeterState();
    stepMeter(s, 1, true, 16);
    stepMeter(s, 0, false, 16);
    expect(s.clipped).toBe(true);
    silenceMeter(s);
    expect(s.clipped).toBe(true);
    expect(s.levelDb).toBe(METER_FLOOR_DB);
    resetClip(s);
    expect(s.clipped).toBe(false);
    expect(s.holdDb).toBe(s.levelDb);
  });
});
