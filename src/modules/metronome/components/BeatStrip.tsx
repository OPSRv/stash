import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { type Beat, type BeatLevel, figureHits, figureLabel, isGroupedMeter } from '../rhythm';
import { FigurePicker } from './FigurePicker';
import { NoteGlyph } from './NoteGlyph';

type StepListener = (beat: number, step: number) => void;

/** Per-bar session view (subset of the engine's `BarInfo`). */
export type LiveBar = {
  figures: string[] | null;
  next: string[] | null;
  response: boolean;
  silent: boolean;
  mutedBeats: number[];
};
type BarListener = (bar: LiveBar) => void;

type Props = {
  beats: readonly Beat[];
  grouping: readonly number[];
  denominator: number;
  /** Subscribe to the engine playhead (`engine.onStep`). */
  subscribeStep: (cb: StepListener) => () => void;
  /** Subscribe to bar lines (`engine.onBar`) — flash cards, gap, mute. */
  subscribeBar?: (cb: BarListener) => () => void;
  /** Flash-card trainer on: reserve the "next" preview row. */
  trainerOn?: boolean;
  onCycleLevel: (idx: number) => void;
  onSetLevel: (idx: number, level: BeatLevel) => void;
  onSetFigure: (idx: number, figure: string) => void;
  onApplyFigureAll: (figure: string) => void;
};

const GAP = 6;
/** Narrowest a one-unit card may get (x/4: one card per unit). */
const MIN_CARD = 60;
/** Per denominator note in grouped meters (a 3-group card ≥ 72 px incl. gaps, so
 *  12/8 stays one row on a phone). */
const MIN_GROUP_UNIT = 20;

const LEVEL_WORD: Record<BeatLevel, string> = { accent: 'accent', normal: 'normal', mute: 'muted' };

/** Balanced column count: as few rows as fit, then spread the units evenly
 *  so 16 beats become 2 × 8 rather than 10 + 6. */
export const cardColumns = (grouping: readonly number[], width: number, grouped: boolean): number => {
  const units = grouping.reduce((a, b) => a + b, 0);
  const widest = Math.max(...grouping);
  if (width <= 0) return units;
  const minUnit = grouped ? MIN_GROUP_UNIT : MIN_CARD;
  const fit = Math.max(widest, Math.floor((width + GAP) / (minUnit + GAP)));
  const rows = Math.ceil(units / fit);
  return Math.max(widest, Math.ceil(units / rows));
};

const ChevronGlyph = () => (
  <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
    <path d="M1.5 3l2.5 2.5L6.5 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

type CardProps = {
  index: number;
  beat: Beat;
  size: number;
  denominator: number;
  /** Step now sounding in this card, -1 when the playhead is elsewhere. */
  activeStep: number;
  /** Dealt by the flash-card trainer (not editable while it runs). */
  dealt: boolean;
  /** Flip animation phase — alternates on every new deal. */
  flip?: 'a' | 'b';
  /** Random mute dropped this card for the current bar. */
  dropped: boolean;
  onCycleLevel: (idx: number) => void;
  onOpenPicker: (idx: number, anchor: HTMLElement) => void;
};

/** One rhythm flash-card: level edge on top, the figure glyph (opens the
 *  picker), and a step grid whose cell lights up as the playhead passes. The
 *  face behind the glyph cycles the level on click. */
const BeatCard = memo(
  ({ index, beat, size, denominator, activeStep, dealt, flip, dropped, onCycleLevel, onOpenPicker }: CardProps) => {
  const hits = figureHits(beat.figure);
  const label = figureLabel(beat.figure);
  const glyphRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div
      className="metro-bcard group"
      data-level={beat.level}
      data-active={activeStep >= 0 || undefined}
      data-dropped={dropped || undefined}
      data-flip={flip}
      style={{ gridColumn: `span ${size}` }}
      data-testid={`beat-card-${index}`}
      onContextMenu={(e) => {
        e.preventDefault();
        if (glyphRef.current && !dealt) onOpenPicker(index, glyphRef.current);
      }}
    >
      <button
        type="button"
        className="metro-bcard-face ring-focus"
        aria-label={`Beat ${index + 1}: ${LEVEL_WORD[beat.level]}, ${label}`}
        onClick={() => onCycleLevel(index)}
        data-testid={`beat-level-${index}`}
      />
      <span className="metro-bcard-num text-meta tabular-nums" aria-hidden="true">
        {index + 1}
      </span>
      <Tooltip label={dealt ? `Flash card: ${label}` : `Rhythm: ${label}`}>
        <button
          ref={glyphRef}
          type="button"
          className="metro-bcard-glyph ring-focus"
          aria-label={`Rhythm for beat ${index + 1}: ${label}`}
          aria-haspopup="dialog"
          aria-disabled={dealt || undefined}
          onClick={(e) => !dealt && onOpenPicker(index, e.currentTarget)}
          data-testid={`beat-figure-${index}`}
        >
          <NoteGlyph figure={beat.figure} groupSize={size} denominator={denominator} size={26} />
          {!dealt && (
            <span className="metro-bcard-chev">
              <ChevronGlyph />
            </span>
          )}
        </button>
      </Tooltip>
      <span className="metro-bcard-steps" aria-hidden="true">
        {hits.map((hit, k) => (
          <span key={k} className="metro-step" data-hit={hit || undefined} data-on={k === activeStep || undefined} />
        ))}
      </span>
    </div>
  );
  },
);
BeatCard.displayName = 'BeatCard';

const sameBar = (a: LiveBar | null, b: LiveBar) =>
  !!a &&
  a.response === b.response &&
  a.silent === b.silent &&
  String(a.figures) === String(b.figures) &&
  String(a.next) === String(b.next) &&
  String(a.mutedBeats) === String(b.mutedBeats);

/** The bar as a row of beat cards (one per beat / group). Wraps into
 *  balanced rows; the playhead is subscribed here so only this strip
 *  re-renders per step, not the whole metronome. */
export const BeatStrip = ({
  beats,
  grouping,
  denominator,
  subscribeStep,
  subscribeBar,
  trainerOn = false,
  onCycleLevel,
  onSetLevel,
  onSetFigure,
  onApplyFigureAll,
}: Props) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<{ beat: number; step: number }>({ beat: -1, step: -1 });
  const [picker, setPicker] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  const [live, setLive] = useState<LiveBar | null>(null);
  const liveRef = useRef<LiveBar | null>(null);
  const [deal, setDeal] = useState(0);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(
    () =>
      subscribeStep((beat, step) => {
        setActive((prev) => (prev.beat === beat && prev.step === step ? prev : { beat, step }));
        if (beat < 0) {
          liveRef.current = null; // stopped: your own figures are back
          setLive(null);
        }
      }),
    [subscribeStep],
  );

  // One update per bar line (never per step): only when something changed.
  useEffect(() => {
    if (!subscribeBar) return;
    return subscribeBar((bar) => {
      const prev = liveRef.current;
      if (sameBar(prev, bar)) return;
      if (bar.figures && String(bar.figures) !== String(prev?.figures)) setDeal((d) => d + 1);
      const nextLive: LiveBar = {
        figures: bar.figures,
        next: bar.next,
        response: bar.response,
        silent: bar.silent,
        mutedBeats: bar.mutedBeats,
      };
      liveRef.current = nextLive;
      setLive(nextLive);
    });
  }, [subscribeBar]);

  const figures = live?.figures ?? null;
  const dropped = new Set(live?.mutedBeats ?? []);

  const cols = cardColumns(grouping, width, isGroupedMeter(denominator));
  const openPicker = (index: number, anchor: HTMLElement) => setPicker({ index, anchor });
  const pickerBeat = picker ? beats[picker.index] : undefined;

  const columns = `repeat(${cols}, minmax(0, 1fr))`;
  const next = live?.next ?? null;

  return (
    <div className="metro-beats-wrap" data-silent={live?.silent || undefined} data-response={live?.response || undefined}>
    <div
      ref={rootRef}
      className="metro-beats"
      style={{ gridTemplateColumns: columns, gap: GAP }}
      data-testid="beat-strip"
    >
      {beats.map((beat, i) => {
        const dealt = !!figures && figures[i] !== undefined;
        const shown = dealt ? { ...beat, figure: figures[i] } : beat;
        return (
          <BeatCard
            key={i}
            index={i}
            beat={shown}
            size={grouping[i] ?? 1}
            denominator={denominator}
            activeStep={active.beat === i ? active.step : -1}
            dealt={dealt}
            flip={dealt ? (deal % 2 ? 'a' : 'b') : undefined}
            dropped={dropped.has(i)}
            onCycleLevel={onCycleLevel}
            onOpenPicker={openPicker}
          />
        );
      })}
      {picker && pickerBeat && (
        <FigurePicker
          anchor={picker.anchor}
          index={picker.index}
          beat={pickerBeat}
          groupSize={grouping[picker.index] ?? 1}
          denominator={denominator}
          onClose={() => setPicker(null)}
          onSetLevel={(level) => onSetLevel(picker.index, level)}
          onSetFigure={(figure) => onSetFigure(picker.index, figure)}
          onApplyAll={() => onApplyFigureAll(pickerBeat.figure)}
        />
      )}
    </div>
    {/* Flash cards: the next bar previews here during the last bar before a
        change. The row is reserved while the trainer is on so the card never
        jumps when it appears. */}
    {trainerOn && (
      <div
        className="metro-next"
        style={{ gridTemplateColumns: columns, gap: GAP }}
        data-show={next ? true : undefined}
        aria-live="polite"
        aria-label={next ? `Next bar: ${next.map(figureLabel).join(', ')}` : undefined}
        data-testid="next-preview"
      >
        {beats.map((_, i) => (
          <span key={i} className="metro-next-cell" style={{ gridColumn: `span ${grouping[i] ?? 1}` }}>
            {i === 0 && <span className="metro-next-tag text-meta">Next</span>}
            {next?.[i] && <NoteGlyph figure={next[i]} groupSize={grouping[i] ?? 1} denominator={denominator} size={16} />}
          </span>
        ))}
      </div>
    )}
    </div>
  );
};
