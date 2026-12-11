import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BeatStrip, cardColumns } from './BeatStrip';
import type { Beat } from '../rhythm';

const beats: Beat[] = [
  { level: 'accent', figure: 'quarter' },
  { level: 'normal', figure: 'eighths' },
  { level: 'mute', figure: 'triplet' },
];

const renderStrip = (overrides: Partial<Parameters<typeof BeatStrip>[0]> = {}) =>
  render(
    <BeatStrip
      beats={beats}
      grouping={[1, 1, 1]}
      denominator={4}
      subscribeStep={() => () => {}}
      onCycleLevel={() => {}}
      onSetLevel={() => {}}
      onSetFigure={() => {}}
      onApplyFigureAll={() => {}}
      {...overrides}
    />,
  );

describe('BeatStrip', () => {
  it('renders one card per beat with its level in the accessible name', () => {
    renderStrip();
    expect(screen.getByTestId('beat-level-0')).toHaveAccessibleName('Beat 1: accent, Quarter');
    expect(screen.getByTestId('beat-level-1')).toHaveAccessibleName('Beat 2: normal, Eighths');
    expect(screen.getByTestId('beat-level-2')).toHaveAccessibleName('Beat 3: muted, Triplet');
    expect(screen.getByTestId('beat-card-2')).toHaveAttribute('data-level', 'mute');
  });

  it('calls onCycleLevel with the clicked beat index', () => {
    const onCycle = vi.fn();
    renderStrip({ onCycleLevel: onCycle });
    fireEvent.click(screen.getByTestId('beat-level-2'));
    expect(onCycle).toHaveBeenCalledWith(2);
  });

  it('opens the figure picker from the glyph and sets a figure', () => {
    const onSetFigure = vi.fn();
    renderStrip({ onSetFigure });
    fireEvent.click(screen.getByTestId('beat-figure-1'));
    fireEvent.click(screen.getByTestId('figure-sixteenths'));
    expect(onSetFigure).toHaveBeenCalledWith(1, 'sixteenths');
  });
});

describe('cardColumns', () => {
  it('keeps a 4/4 bar on one row and balances 16 beats into equal rows', () => {
    expect(cardColumns([1, 1, 1, 1], 300, false)).toBe(4);
    expect(cardColumns(Array(16).fill(1), 570, false)).toBe(8);
    expect(cardColumns(Array(16).fill(1), 300, false)).toBe(4);
  });

  it('never splits a group narrower than its widest card', () => {
    expect(cardColumns([3, 3, 3, 3], 306, true)).toBe(12);
    expect(cardColumns([3, 3, 3, 3], 250, true)).toBe(6);
    expect(cardColumns([2, 2, 3], 300, true)).toBe(7);
  });
});
