import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PracticePanel } from './PracticePanel';
import { DEFAULT_STATE } from '../metronome.constants';

const withRamp = (p: Partial<typeof DEFAULT_STATE.practice.ramp>) => ({
  ...DEFAULT_STATE,
  practice: { ...DEFAULT_STATE.practice, ramp: { ...DEFAULT_STATE.practice.ramp, ...p } },
});

describe('PracticePanel — speed trainer', () => {
  it('toggles the ramp on', () => {
    const onPatch = vi.fn();
    render(<PracticePanel state={DEFAULT_STATE} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Speed trainer' }));
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true }).practice });
  });

  it('bumps the step via its stepper', () => {
    const state = withRamp({ enabled: true });
    const onPatch = vi.fn();
    render(<PracticePanel state={state} onPatch={onPatch} />);
    fireEvent.click(within(screen.getByTestId('trainer-step')).getByLabelText('Increase Step'));
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true, step_bpm: 5 }).practice });
  });

  it('decrements bars and clamps at the minimum', () => {
    render(<PracticePanel state={withRamp({ enabled: true, every_bars: 1 })} onPatch={vi.fn()} />);
    expect(within(screen.getByTestId('trainer-bars')).getByLabelText('Decrease Every')).toBeDisabled();
  });

  it('adjusts the target with the wheel', () => {
    const onPatch = vi.fn();
    render(<PracticePanel state={withRamp({ enabled: true })} onPatch={onPatch} />);
    fireEvent.wheel(screen.getByTestId('trainer-target'), { deltaY: -10 });
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true, target_bpm: 161 }).practice });
  });

  it('switches the ramp to slow down', () => {
    const onPatch = vi.fn();
    render(<PracticePanel state={withRamp({ enabled: true })} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Slow down' }));
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true, direction: 'down' }).practice });
  });

  it('switches the interval to time and steps it on the seconds grid', () => {
    const onPatch = vi.fn();
    const { rerender } = render(<PracticePanel state={withRamp({ enabled: true })} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('radio', { name: /every few seconds/i }));
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true, every_unit: 'seconds' }).practice });
    rerender(<PracticePanel state={withRamp({ enabled: true, every_unit: 'seconds' })} onPatch={onPatch} />);
    expect(screen.getByTestId('trainer-seconds')).toHaveTextContent('1:00');
    fireEvent.click(within(screen.getByTestId('trainer-seconds')).getByLabelText('Longer interval'));
    expect(onPatch).toHaveBeenLastCalledWith({
      practice: withRamp({ enabled: true, every_unit: 'seconds', every_seconds: 90 }).practice,
    });
    fireEvent.click(screen.getByRole('button', { name: '2 min' }));
    expect(onPatch).toHaveBeenLastCalledWith({
      practice: withRamp({ enabled: true, every_unit: 'seconds', every_seconds: 120 }).practice,
    });
  });

  it('sets a fixed start tempo from the current one', () => {
    const onPatch = vi.fn();
    render(<PracticePanel state={{ ...withRamp({ enabled: true }), bpm: 96 }} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('radio', { name: /fixed tempo/i }));
    expect(onPatch).toHaveBeenCalledWith({ practice: withRamp({ enabled: true, start_bpm: 96 }).practice });
  });
});
