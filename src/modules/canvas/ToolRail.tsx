import { IconButton } from '../../shared/ui/IconButton';
import { TOOLS } from './tools';
import type { ToolKind } from './types';

interface Props {
  tool: ToolKind;
  onPick: (t: ToolKind) => void;
}

/** Vertical tool palette — a floating pill on the page canvas beside the
 *  stage card. Every control is an IconButton with a title, so the Tooltip
 *  explains each glyph and the active tool reads via aria-pressed (accent
 *  chip). Scrolls (bar hidden) if the popup is ever too short for all tools. */
export const ToolRail = ({ tool, onPick }: Props) => (
  <div
    role="toolbar"
    aria-label="Canvas tools"
    aria-orientation="vertical"
    className="no-scrollbar flex max-h-full shrink-0 flex-col items-center gap-1 self-start overflow-y-auto rounded-full p-1 [background:var(--bg-pane)] @max-2xl:max-w-full @max-2xl:flex-row @max-2xl:overflow-x-auto @max-2xl:overflow-y-hidden @max-2xl:[&>*]:shrink-0"
  >
    {TOOLS.map((t) => (
      <IconButton
        key={t.kind}
        title={`${t.title} (${t.hotkey.toUpperCase()})`}
        active={t.kind === tool}
        onClick={() => onPick(t.kind)}
        tooltipSide="right"
      >
        {t.icon}
      </IconButton>
    ))}
  </div>
);
