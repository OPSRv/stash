import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { IconButton } from '../../shared/ui/IconButton';
import { TOOLS } from './tools';
import type { ToolKind } from './types';

interface Props {
  tool: ToolKind;
  onPick: (t: ToolKind) => void;
}

/** Tracks whether the rail is currently laid out as a row. The direction is
 *  set by container-query classes, so read it back from the computed style
 *  whenever the rail's box changes (a tier flip always resizes it). */
const useIsHorizontal = (ref: RefObject<HTMLElement | null>) => {
  const [horizontal, setHorizontal] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setHorizontal(getComputedStyle(el).flexDirection === 'row');
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return horizontal;
};

/** Tool palette — a floating vertical pill beside the stage card; in the
 *  compact tier a horizontal strip above it (`aria-orientation` and tooltip
 *  side follow). Every control is an IconButton with a title, so the
 *  Tooltip explains each glyph and the active tool reads via aria-pressed
 *  (accent chip). Scrolls (bar hidden) if there is not room for all tools. */
export const ToolRail = ({ tool, onPick }: Props) => {
  const ref = useRef<HTMLDivElement>(null);
  const horizontal = useIsHorizontal(ref);
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Canvas tools"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      className="no-scrollbar flex max-h-full shrink-0 flex-col items-center gap-1 self-start overflow-y-auto rounded-full p-1 [background:var(--bg-pane)] @max-2xl:max-w-full @max-2xl:flex-row @max-2xl:overflow-x-auto @max-2xl:overflow-y-hidden @max-2xl:[&>*]:shrink-0"
    >
      {TOOLS.map((t) => (
        <IconButton
          key={t.kind}
          title={`${t.title} (${t.hotkey.toUpperCase()})`}
          active={t.kind === tool}
          onClick={() => onPick(t.kind)}
          tooltipSide={horizontal ? 'bottom' : 'right'}
        >
          {t.icon}
        </IconButton>
      ))}
    </div>
  );
};
