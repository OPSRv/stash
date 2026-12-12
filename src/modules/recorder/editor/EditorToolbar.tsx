import type { ReactNode } from 'react';
import { Button } from '../../../shared/ui/Button';
import { IconButton } from '../../../shared/ui/IconButton';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { CursorIcon, MagnetIcon, ScissorsIcon, WaveformIcon } from '../../../shared/ui/icons';
import { formatAvOffset, formatClickGap } from '../recorder.utils';
import { formatOffsetBadge } from '../tracks.utils';
import type { EditTool } from './useClipDrag';

type Props = {
  hasVideo: boolean;
  pending: number;
  applied: number;
  /** First-click gap audio ↔ reference (ms), when both show one. */
  gapMs: number | null;
  refName: string;
  /** Both waves loaded but no common first click. */
  noCommonClick: boolean;
  hint: string | null;
  tool: EditTool;
  onTool: (tool: EditTool) => void;
  snap: boolean;
  onSnap: () => void;
  hasReference: boolean;
  showReference: boolean;
  onToggleReference: () => void;
  zoomed: boolean;
  onFit: () => void;
  onAutoSync: () => void;
  autoBusy: boolean;
  locked: boolean;
  onCancel: () => void;
  onApply: () => void;
  applyBusy: boolean;
  /** Undo / redo / reset. */
  extra?: ReactNode;
  /** Tall lanes (bigger waveforms / frames) vs compact. */
  tall: boolean;
  onTall: () => void;
};

/** Lane height toggle glyph: stacked rows. */
const LanesIcon = ({ size = 14, tall }: { size?: number; tall: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} aria-hidden>
    {tall ? (
      <>
        <rect x="3" y="3" width="18" height="8" rx="1.5" />
        <rect x="3" y="13" width="18" height="8" rx="1.5" />
      </>
    ) : (
      <>
        <rect x="3" y="4" width="18" height="4" rx="1" />
        <rect x="3" y="10" width="18" height="4" rx="1" />
        <rect x="3" y="16" width="18" height="4" rx="1" />
      </>
    )}
  </svg>
);

/** The row above the lanes: A/V-sync readout and actions, the edit tools
 *  (Select / Razor / Snap), zoom to fit and the history actions. Phone
 *  (fixed overlay → viewport variants): the actions wrap onto their own line. */
export const EditorToolbar = ({
  hasVideo,
  pending,
  applied,
  gapMs,
  refName,
  noCommonClick,
  hint,
  tool,
  onTool,
  snap,
  onSnap,
  hasReference,
  showReference,
  onToggleReference,
  zoomed,
  onFit,
  onAutoSync,
  autoBusy,
  locked,
  onCancel,
  onApply,
  applyBusy,
  extra,
  tall,
  onTall,
}: Props) => {
  const previewing = pending !== applied;
  return (
    <div className="flex h-7 min-w-0 items-center gap-1 max-md:h-auto max-md:min-h-7 max-md:flex-wrap max-md:gap-y-1">
      <span className="shrink-0 text-body font-medium t-primary">{hasVideo ? 'A/V sync' : 'Reference mic'}</span>
      {hasVideo && (
        <span className="ml-1 shrink-0 text-meta tabular-nums t-primary" aria-live="polite">
          {formatAvOffset(pending)}
          {previewing && <span className="t-tertiary"> · saved {formatOffsetBadge(applied)}</span>}
        </span>
      )}
      {gapMs !== null ? (
        <Tooltip
          label={`First click: the audio hears it ${Math.abs(Math.round(gapMs))} ms ${gapMs >= 0 ? 'after' : 'before'} the ${refName.toLowerCase()}`}
        >
          <span className="ml-1 shrink-0 text-meta tabular-nums t-secondary" aria-live="polite">
            {formatClickGap(gapMs)}
          </span>
        </Tooltip>
      ) : (
        noCommonClick && <span className="ml-1 shrink-0 text-meta t-tertiary">No common first click — clap once at the start</span>
      )}
      {hint && (
        <span className="ml-1 min-w-0 truncate text-meta t-secondary" role="status">
          {hint}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1 max-md:max-w-full max-md:flex-wrap max-md:justify-end">
        <div className="flex items-center gap-0.5" role="group" aria-label="Edit tools">
          <IconButton onClick={() => onTool('select')} active={tool === 'select'} title="Select tool (V)" tooltipSide="top">
            <CursorIcon size={14} />
          </IconButton>
          <IconButton onClick={() => onTool('razor')} active={tool === 'razor'} title="Razor tool — click a clip to split it (C)" tooltipSide="top">
            <ScissorsIcon size={14} />
          </IconButton>
          <IconButton onClick={onSnap} active={snap} title={snap ? 'Snapping on (S)' : 'Snapping off (S)'} tooltipSide="top">
            <MagnetIcon size={14} />
          </IconButton>
        </div>
        {extra}
        <IconButton onClick={onTall} active={tall} title={tall ? 'Compact lanes' : 'Taller lanes'} tooltipSide="top">
          <LanesIcon tall={tall} />
        </IconButton>
        {hasVideo && (
          <IconButton
            onClick={onToggleReference}
            active={showReference}
            disabled={!hasReference}
            title={
              hasReference
                ? showReference
                  ? 'Hide the camera-mic reference lane'
                  : 'Show the camera-mic reference lane'
                : 'No camera-mic reference was recorded with this take'
            }
            tooltipSide="top"
          >
            <WaveformIcon size={14} />
          </IconButton>
        )}
        <Button size="sm" onClick={onFit} disabled={!zoomed} title="Zoom to fit the whole edit (\)">
          Fit
        </Button>
        {hasVideo && (
          <>
            <Button
              size="sm"
              variant="soft"
              onClick={onAutoSync}
              disabled={!hasReference || locked}
              loading={autoBusy}
              title={
                hasReference
                  ? 'Line the audio up with the picture automatically (A)'
                  : 'Auto-sync needs the camera-mic reference — record a new video take'
              }
            >
              Auto
            </Button>
            <Button size="sm" onClick={onCancel} disabled={!previewing || locked} title="Discard the pending offset (Esc)">
              Cancel
            </Button>
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              disabled={!previewing}
              loading={applyBusy}
              onClick={onApply}
              title="Rewrite the take with this offset and remember it for this camera (↵) — rewrites the file, not undoable with ⌘Z"
            >
              Apply
            </Button>
          </>
        )}
      </div>
    </div>
  );
};
