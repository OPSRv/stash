import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../shared/ui/Button';
import { SegmentedControl, type SegmentOption } from '../../../shared/ui/SegmentedControl';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { useFocusTrap } from '../../../shared/ui/useFocusTrap';
import {
  type Beat,
  type BeatLevel,
  CUSTOM_STEPS,
  FIGURES,
  figureFromHits,
  figureHits,
} from '../rhythm';
import { NoteGlyph } from './NoteGlyph';

type Props = {
  /** Element the popover hangs from (the card's figure button). */
  anchor: HTMLElement;
  index: number;
  beat: Beat;
  groupSize: number;
  denominator: number;
  onClose: () => void;
  onSetLevel: (level: BeatLevel) => void;
  onSetFigure: (figure: string) => void;
  onApplyAll: () => void;
};

const MARGIN = 8;
const GAP = 6;
const PANEL_W = 300;

const levelOptions: SegmentOption<BeatLevel>[] = [
  { value: 'accent', label: 'Accent', title: 'Accent' },
  { value: 'normal', label: 'Normal', title: 'Normal' },
  { value: 'mute', label: 'Mute', title: 'Mute' },
];

const stepOptions: SegmentOption[] = CUSTOM_STEPS.map((n) => ({
  value: String(n),
  label: String(n),
  title: `${n} steps`,
}));

/** Re-grid a hit mask onto `steps` cells, keeping hits that land on a shared
 *  time point; never returns an all-silent grid (the downbeat survives). */
const resample = (hits: boolean[], steps: number): boolean[] => {
  const out = Array.from({ length: steps }, (_, k) => {
    const at = (k * hits.length) / steps;
    return Number.isInteger(at) && hits[at] === true;
  });
  if (!out.some(Boolean)) out[0] = true;
  return out;
};

/** Figure palette for one beat card: level, the 16 library figures as glyph
 *  tiles, a custom step editor and "apply to all". A body-level portal with
 *  `position: fixed`, clamped inside the viewport (never widens the Studio
 *  page), flipping above the card when there's no room below. */
export const FigurePicker = ({
  anchor,
  index,
  beat,
  groupSize,
  denominator,
  onClose,
  onSetLevel,
  onSetFigure,
  onApplyAll,
}: Props) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', left: -9999, top: -9999 });
  // Start on the card's current figure (custom figures → the first tile).
  useFocusTrap(panelRef, true, { initialFocus: selectedRef });

  const place = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const r = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(PANEL_W, vw - 2 * MARGIN);
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - width / 2, vw - width - MARGIN));
    const h = panel.scrollHeight;
    const below = vh - r.bottom - GAP - MARGIN;
    const above = r.top - GAP - MARGIN;
    const goBelow = below >= h || below >= above;
    const room = Math.max(120, goBelow ? below : above);
    const height = Math.min(h, room);
    const top = goBelow ? r.bottom + GAP : r.top - GAP - height;
    setStyle({
      position: 'fixed',
      left,
      top: Math.max(MARGIN, top),
      width,
      maxHeight: room,
    });
  }, [anchor]);

  useLayoutEffect(() => {
    place();
  }, [place, beat.figure]);

  useEffect(() => {
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [place]);

  // Esc closes the picker only — capture phase + stopImmediatePropagation so
  // PopupShell's window-level Esc doesn't hide the whole popup (see Modal).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.stopImmediatePropagation();
      e.preventDefault();
      onClose();
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || anchor.contains(t)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [anchor, onClose]);

  const hits = figureHits(beat.figure);
  const steps = hits.length;
  const toggleCell = (k: number) => onSetFigure(figureFromHits(hits.map((h, i) => (i === k ? !h : h))));

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={`Beat ${index + 1} rhythm`}
      className="floating-panel metro-picker stash-pop-in scroll-area"
      style={style}
      data-testid="figure-picker"
    >
      <div className="metro-picker-head">
        <span className="text-meta t-secondary">Beat {index + 1}</span>
        <SegmentedControl ariaLabel="Beat level" size="sm" value={beat.level} onChange={onSetLevel} options={levelOptions} />
      </div>

      <div className="metro-picker-grid" role="group" aria-label="Rhythm figures">
        {FIGURES.map((f, i) => {
          const on = beat.figure === f.id;
          const focusTarget = on || (i === 0 && !FIGURES.some((x) => x.id === beat.figure));
          return (
            <Tooltip key={f.id} label={f.label}>
              <button
                type="button"
                ref={focusTarget ? selectedRef : undefined}
                className="metro-figure-tile ring-focus"
                aria-label={f.label}
                aria-pressed={on}
                data-on={on || undefined}
                onClick={() => onSetFigure(f.id)}
                data-testid={`figure-${f.id}`}
              >
                <NoteGlyph figure={f.id} groupSize={groupSize} denominator={denominator} size={22} />
              </button>
            </Tooltip>
          );
        })}
      </div>

      <div className="metro-picker-custom">
        <div className="metro-picker-custom-head">
          <span className="text-meta t-secondary">Custom</span>
          <SegmentedControl
            ariaLabel="Steps per beat"
            size="sm"
            value={(CUSTOM_STEPS as readonly number[]).includes(steps) ? String(steps) : ''}
            onChange={(v) => onSetFigure(figureFromHits(resample(hits, Number(v))))}
            options={stepOptions}
          />
        </div>
        <div className="metro-picker-cells" role="group" aria-label="Steps">
          {hits.map((hit, k) => (
            <button
              key={k}
              type="button"
              role="switch"
              aria-checked={hit}
              aria-label={`Step ${k + 1}`}
              className="metro-cell ring-focus"
              onClick={() => toggleCell(k)}
            />
          ))}
        </div>
      </div>

      <Button variant="soft" tone="accent" size="sm" fullWidth onClick={onApplyAll} data-testid="figure-apply-all">
        Apply to all beats
      </Button>
    </div>,
    document.body,
  );
};
