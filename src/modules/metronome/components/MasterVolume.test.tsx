import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MasterVolume } from './MasterVolume';

describe('MasterVolume', () => {
  it('mutes on the speaker and restores the last level', () => {
    const onChange = vi.fn();
    const { rerender } = render(<MasterVolume value={0.6} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /Mute metronome/ }));
    expect(onChange).toHaveBeenLastCalledWith(0);
    rerender(<MasterVolume value={0} onChange={onChange} />);
    expect(screen.getByText('0%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Unmute metronome' }));
    expect(onChange).toHaveBeenLastCalledWith(0.6);
  });
});
