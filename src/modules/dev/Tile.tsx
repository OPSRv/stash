import type { PointerEvent, ReactNode } from 'react';
import { DragDots } from '../../shared/ui/DragDots';
import { accent } from '../../shared/theme/accent';

type TileProps = {
  id: string;
  title: string;
  description: string;
  icon: ReactNode;
  onOpen: () => void;
  onDragStart: (e: PointerEvent<HTMLElement>) => void;
  /// `true` while this tile is the source of the active drag — fades
  /// it so the ghost stands out and the user sees the "lifted" state.
  dragging?: boolean;
  /// `null` when no drop is being targeted at this tile, otherwise
  /// the side the indicator bar should render on. Drives a 2px accent
  /// rule along the matching edge.
  dropIndicator?: 'before' | 'after' | null;
};

const ArrowGlyph = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

/// Dev-tab launcher tile — a bento card. The tool glyph sits in a
/// 56 px accent-soft circle in the top-left, the title + caption are
/// anchored to the bottom, and an arrow chip in the bottom-right
/// fills with accent on hover so the whole card reads as one target.
/// The DragDots handle only appears on hover / focus-within so resting
/// tiles stay calm.
export const Tile = ({
  id,
  title,
  description,
  icon,
  onOpen,
  onDragStart,
  dragging = false,
  dropIndicator = null,
}: TileProps) => {
  return (
    <div
      data-tile-id={id}
      className="group relative h-full"
      style={{ opacity: dragging ? 0.4 : 1 }}
    >
      {dropIndicator && (
        <span
          aria-hidden
          className="absolute top-3 bottom-3 w-[3px] rounded-full"
          style={{
            background: accent(0.9),
            left: dropIndicator === 'before' ? -10 : undefined,
            right: dropIndicator === 'after' ? -10 : undefined,
          }}
        />
      )}
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ${title}`}
        className="w-full h-full text-left rounded-[var(--r-card)] [background:var(--bg-pane)] hover:[background:var(--bg-elev)] p-(--sp-card) ring-focus transition-[background-color,transform] active:translate-y-[0.5px] flex flex-col gap-6"
        style={{ minHeight: 264 }}
      >
        <span
          aria-hidden
          className="w-16 h-16 rounded-full inline-flex items-center justify-center accent-fg [background:var(--accent-soft)] [&_svg]:w-7 [&_svg]:h-7"
        >
          {icon}
        </span>
        <span className="mt-auto flex items-end gap-4 min-w-0">
          <span className="min-w-0 flex-1">
            <span className="block t-primary text-heading font-semibold truncate">
              {title}
            </span>
            <span className="block mt-1 t-tertiary text-body line-clamp-2">
              {description}
            </span>
          </span>
          <span
            aria-hidden
            className="shrink-0 w-11 h-11 rounded-full inline-flex items-center justify-center t-secondary [background:var(--bg-elev)] group-hover:bg-[rgb(var(--stash-accent-rgb))] group-hover:text-[color:var(--accent-fg)] transition-colors"
          >
            <ArrowGlyph />
          </span>
        </span>
      </button>
      {/* Drag handle — hidden until hover/focus to keep tiles quiet at
          rest. `touch-none` so the gesture isn't fought by the OS scroll
          handler on trackpads. */}
      <span
        onPointerDown={onDragStart}
        aria-label={`Reorder ${title}`}
        role="button"
        tabIndex={-1}
        className="absolute top-4 right-4 w-8 h-8 rounded-full inline-flex items-center justify-center cursor-grab active:cursor-grabbing opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity touch-none t-tertiary [background:var(--bg-window)]"
      >
        <DragDots />
      </span>
    </div>
  );
};
