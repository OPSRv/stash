import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Controls, SubdivisionPicker } from './Controls';
import { DEFAULT_STATE } from '../metronome.constants';

describe('Controls', () => {
  it('increments the numerator via the stepper', () => {
    const onPatch = vi.fn();
    render(<Controls state={DEFAULT_STATE} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('button', { name: 'Increase numerator' }));
    expect(onPatch).toHaveBeenCalledWith({ numerator: 5 });
  });

  it('decrements the numerator but clamps at the minimum', () => {
    const onPatch = vi.fn();
    render(
      <Controls
        state={{ ...DEFAULT_STATE, numerator: 1, grouping: [1], beats: [{ level: 'accent', figure: 'quarter' }] }}
        onPatch={onPatch}
      />,
    );
    expect(screen.getByRole('button', { name: 'Decrease numerator' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Increase numerator' }));
    expect(onPatch).toHaveBeenCalledWith({ numerator: 2 });
  });

  it('emits a denominator patch when a denominator is chosen', () => {
    const onPatch = vi.fn();
    render(<Controls state={DEFAULT_STATE} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('radio', { name: '8' }));
    expect(onPatch).toHaveBeenCalledWith({ denominator: 8 });
  });

  it('applies a subdivision figure to all beats', () => {
    const onApply = vi.fn();
    render(<SubdivisionPicker beats={DEFAULT_STATE.beats} onApplyFigure={onApply} />);
    expect(screen.getByRole('radio', { name: 'Quarter' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: 'Triplets' }));
    expect(onApply).toHaveBeenCalledWith('triplet');
  });

  it('shows no subdivision for a mixed bar', () => {
    const beats = [
      { level: 'accent' as const, figure: 'quarter' },
      { level: 'normal' as const, figure: 'eighths' },
    ];
    render(<SubdivisionPicker beats={beats} onApplyFigure={vi.fn()} />);
    expect(screen.queryAllByRole('radio', { checked: true })).toHaveLength(0);
  });

  // The Click / Accent level knobs moved into the metronome's slide-over setup
  // bay (see MetronomeShell), so they are no longer part of <Controls>.
});
