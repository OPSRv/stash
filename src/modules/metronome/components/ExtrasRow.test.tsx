import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ExtrasRow } from './ExtrasRow';
import { DEFAULT_STATE, type Preset } from '../metronome.constants';

const withPresets = (presets: Preset[]) => ({ ...DEFAULT_STATE, presets });

describe('ExtrasRow — presets', () => {
  it('saves the current settings as a new preset', () => {
    const onPatch = vi.fn();
    render(<ExtrasRow state={DEFAULT_STATE} onPatch={onPatch} />);
    fireEvent.click(screen.getByTestId('preset-save'));
    expect(onPatch).toHaveBeenCalledTimes(1);
    const arg = onPatch.mock.calls[0][0];
    expect(arg.presets).toHaveLength(1);
    expect(arg.presets[0]).toMatchObject({
      bpm: DEFAULT_STATE.bpm,
      numerator: DEFAULT_STATE.numerator,
      denominator: DEFAULT_STATE.denominator,
      grouping: DEFAULT_STATE.grouping,
      beats: DEFAULT_STATE.beats,
      sound: DEFAULT_STATE.sound,
    });
    expect(arg.presets[0].id).toMatch(/^p_/);
    expect(arg.presets[0].name).toContain('4/4');
  });

  it('applies a preset when its chip is clicked', () => {
    const preset: Preset = {
      id: 'x1',
      name: '180 · 5/4',
      bpm: 180,
      bpm_unit: 'group',
      numerator: 5,
      denominator: 4,
      grouping: [1, 1, 1, 1, 1],
      beats: [
        { level: 'accent', figure: 'eighths' },
        { level: 'normal', figure: 'eighths' },
        { level: 'normal', figure: 'eighths' },
        { level: 'normal', figure: 'eighths' },
        { level: 'mute', figure: 'eighths' },
      ],
      sound: 'wood',
    };
    const onPatch = vi.fn();
    render(<ExtrasRow state={withPresets([preset])} onPatch={onPatch} />);
    fireEvent.click(screen.getByTestId('preset-chip-x1'));
    expect(onPatch).toHaveBeenCalledWith({
      bpm: 180,
      bpm_unit: 'group',
      numerator: 5,
      denominator: 4,
      grouping: [1, 1, 1, 1, 1],
      beats: preset.beats,
      sound: 'wood',
    });
  });

  it('deletes a preset from its own chip', () => {
    const a: Preset = {
      id: 'a',
      name: 'A',
      bpm: 100,
      bpm_unit: 'group',
      numerator: 4,
      denominator: 4,
      grouping: DEFAULT_STATE.grouping,
      beats: DEFAULT_STATE.beats,
      sound: 'click',
    };
    const b: Preset = { ...a, id: 'b', name: 'B' };
    const onPatch = vi.fn();
    render(<ExtrasRow state={withPresets([a, b])} onPatch={onPatch} />);
    fireEvent.click(screen.getByTestId('preset-delete-a'));
    expect(onPatch).toHaveBeenCalledWith({ presets: [b] });
  });

  it('shows an empty-state hint when no presets are saved', () => {
    render(<ExtrasRow state={DEFAULT_STATE} onPatch={vi.fn()} />);
    expect(screen.getByText('No presets yet')).toBeInTheDocument();
  });
});
