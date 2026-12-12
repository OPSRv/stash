import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '../../../shared/ui/Button';
import { Card } from '../../../shared/ui/Card';
import { IconButton } from '../../../shared/ui/IconButton';
import { ProgressBar } from '../../../shared/ui/ProgressBar';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { CropIcon } from '../../../shared/ui/icons';
import { recorderRender, recorderRenderCancel } from '../api';
import type { Recording } from '../recorder.constants';
import { formatPreciseTime } from '../recorder.utils';
import type { RenderEvent } from './timeline.types';
import type { CropAspect, CropState } from './useCrop';

const CROP_OPTIONS = [
  { value: '9:16', label: '9:16', title: 'Vertical — Shorts, Reels, TikTok' },
  { value: '1:1', label: '1:1', title: 'Square' },
  { value: '4:5', label: '4:5', title: 'Portrait feed post' },
  { value: '16:9', label: '16:9', title: 'Widescreen' },
] as const;

const CROP_ZOOM_MAX = 3;

const ErrorLine = ({ children }: { children: React.ReactNode }) => (
  <p className="text-meta text-[color:var(--color-danger-fg)]" role="alert">
    {children}
  </p>
);

/** "Saved “name”" + Open, after an export / render. */
const SavedLine = ({ rec, onOpen }: { rec: Recording; onOpen: (id: string) => void }) => (
  <div className="flex items-center gap-1" role="status">
    <span className="min-w-0 flex-1 truncate text-meta t-secondary" title={rec.name}>
      Saved &ldquo;{rec.name}&rdquo;
    </span>
    <Button size="xs" variant="soft" onClick={() => onOpen(rec.id)}>
      Open
    </Button>
  </div>
);

type Region = { start: number; end: number };

export const TrimCard = ({
  region,
  onSetIn,
  onSetOut,
  onClear,
  canTrim,
  busy,
  error,
  onTrim,
  blocked,
}: {
  region: Region | null;
  onSetIn: () => void;
  onSetOut: () => void;
  onClear: () => void;
  canTrim: boolean;
  busy: boolean;
  error: string | null;
  onTrim: () => void;
  /** Why the file trim is off (the timeline was edited), or null. */
  blocked: string | null;
}) => (
  <Card rounded="card" padding="lg" heading="Loop & trim" className="shrink-0">
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <Button size="sm" variant="soft" onClick={onSetIn} title="Set in at playhead (I)">
          Set in
        </Button>
        <Button size="sm" variant="soft" onClick={onSetOut} title="Set out at playhead (O)">
          Set out
        </Button>
        <Button size="sm" onClick={onClear} disabled={region === null} title="Clear in / out">
          Clear
        </Button>
      </div>
      <div className="text-meta tabular-nums t-secondary">
        {region
          ? `${formatPreciseTime(region.start)} → ${formatPreciseTime(region.end)} · ${(region.end - region.start).toFixed(2)} s`
          : 'No selection — whole take'}
      </div>
      <Button
        size="sm"
        variant="soft"
        tone="danger"
        fullWidth
        disabled={!canTrim || blocked !== null}
        loading={busy}
        onClick={onTrim}
        title={blocked ?? 'Cut the file down to the in / out selection — rewrites the file, can’t be undone'}
      >
        Trim to selection
      </Button>
      {blocked && <p className="text-meta t-tertiary">{blocked}</p>}
      {error && <ErrorLine>Couldn&rsquo;t trim: {error}</ErrorLine>}
    </div>
  </Card>
);

export const CropCard = ({
  crop,
  disabled,
  onOpenTake,
}: {
  crop: CropState;
  disabled: boolean;
  onOpenTake: (id: string) => void;
}) => (
  <Card
    rounded="card"
    padding="lg"
    className="shrink-0"
    ariaLabel="Crop"
    heading="Crop"
    headerAction={
      <IconButton
        size="lg"
        onClick={crop.toggle}
        active={crop.on}
        title={crop.on ? 'Hide crop frame (⇧C)' : 'Show crop frame (⇧C)'}
        tooltipSide="left"
      >
        <CropIcon size={16} />
      </IconButton>
    }
  >
    <div className="flex flex-col gap-3">
      {crop.on ? (
        <>
          <SegmentedControl
            size="sm"
            ariaLabel="Crop aspect ratio"
            className="[&>*]:flex-1 [&_button]:w-full [&_button]:justify-center"
            options={CROP_OPTIONS}
            value={crop.aspect}
            onChange={(v: CropAspect) => crop.setAspect(v)}
          />
          <div className="flex items-center gap-2">
            <span className="t-tertiary text-meta shrink-0">Zoom</span>
            <RangeSlider
              label="Crop zoom"
              min={1}
              max={CROP_ZOOM_MAX}
              step={0.05}
              value={crop.zoom}
              onChange={crop.setZoom}
              className="flex-1"
            />
            <span className="t-secondary text-meta tabular-nums shrink-0 w-9 text-right">{crop.zoom.toFixed(1)}×</span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              onClick={crop.reset}
              disabled={crop.zoom === 1 && crop.center.x === 0.5 && crop.center.y === 0.5}
              title="Centre the frame at 1×"
            >
              Reset
            </Button>
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              className="ml-auto"
              disabled={!crop.rect || disabled}
              loading={crop.busy}
              onClick={() => void crop.exportCrop()}
              title={
                crop.window
                  ? `Save the framed in → out selection as a new ${crop.aspect} take (not undoable with ⌘Z — delete the new take to drop it)`
                  : `Save the framed take as a new ${crop.aspect} take — the original stays (not undoable with ⌘Z)`
              }
            >
              {crop.window ? 'Export cropped selection' : 'Export cropped'}
            </Button>
          </div>
          {crop.error && <ErrorLine>Couldn&rsquo;t export: {crop.error}</ErrorLine>}
          {crop.done && <SavedLine rec={crop.done} onOpen={onOpenTake} />}
        </>
      ) : (
        <p className="text-meta leading-relaxed t-tertiary">
          Reframe for Shorts, Reels or a square post. Saves a new take — the original stays.
        </p>
      )}
    </div>
  </Card>
);

/** A render error with what to do about it. */
const renderHint = (error: string): string => {
  if (/plugin host isn't installed|too old to render/.test(error)) return `${error} (Studio → FX panel).`;
  if (/plugin ".*" on ".*" could not run/.test(error)) return `${error}. The track's FX button shows which.`;
  if (/ffmpeg/i.test(error) && /not found|install/i.test(error)) return `${error} — install ffmpeg (brew install ffmpeg) and try again.`;
  return error;
};

type RenderState =
  | { phase: 'idle' }
  | { phase: 'running'; progress: number; stage: 'effects' | 'mix' }
  | { phase: 'error'; error: string }
  | { phase: 'done'; created: Recording };

/** Render the mix (every fader, pan, mute / solo and the master) as a NEW
 *  take; progress from `recorder:render`, cancellable. */
export const RenderCard = ({
  rec,
  disabled,
  onCreated,
  onOpenTake,
}: {
  rec: Recording;
  disabled: boolean;
  onCreated: (created: Recording) => void;
  onOpenTake: (id: string) => void;
}) => {
  const [state, setState] = useState<RenderState>({ phase: 'idle' });
  const id = rec.id;

  // Another take: forget the last outcome (a render of the previous one
  // keeps running in the background and still lands in the list).
  const [shownId, setShownId] = useState(id);
  if (shownId !== id) {
    setShownId(id);
    setState({ phase: 'idle' });
  }

  useEffect(() => {
    let alive = true;
    let un: (() => void) | undefined;
    void listen<RenderEvent>('recorder:render', (e) => {
      const p = e.payload;
      if (!alive || p.recording_id !== id) return;
      if (p.phase === 'running') {
        const stage = p.stage === 'effects' ? 'effects' : 'mix';
        setState((s) => (s.phase === 'done' ? s : { phase: 'running', progress: p.progress, stage }));
      } else if (p.phase === 'done' && p.created) {
        // A render the assistant started ends here too.
        const created = p.created;
        setState((s) => (s.phase === 'running' ? { phase: 'done', created } : s));
      } else if (p.phase === 'cancelled') setState((s) => (s.phase === 'running' ? { phase: 'idle' } : s));
      else if (p.phase === 'error') setState((s) => (s.phase === 'running' ? { phase: 'error', error: p.error ?? 'failed' } : s));
    }).then((fn) => {
      if (alive) un = fn;
      else fn();
    });
    return () => {
      alive = false;
      un?.();
    };
  }, [id]);

  const start = async () => {
    setState({ phase: 'running', progress: 0, stage: 'mix' });
    try {
      const created = await recorderRender(id);
      onCreated(created);
      setState({ phase: 'done', created });
    } catch (e) {
      const msg = String(e);
      setState(msg.includes('cancelled') ? { phase: 'idle' } : { phase: 'error', error: msg });
    }
  };

  const running = state.phase === 'running';
  return (
    <Card rounded="card" padding="lg" className="shrink-0" ariaLabel="Render" heading="Render">
      <div className="flex flex-col gap-3">
        <p className="text-meta leading-relaxed t-tertiary">
          Saves a new take with the mix as you hear it — levels, pan, mute / solo and every audible lane. The
          original stays.
        </p>
        {running ? (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ProgressBar value={state.progress} className="min-w-0 flex-1" ariaLabel="Render progress" />
              <span className="shrink-0 text-meta tabular-nums t-secondary">{Math.round(state.progress * 100)}%</span>
              <Button size="sm" onClick={() => void recorderRenderCancel(id)} title="Stop rendering (either stage)">
                Cancel
              </Button>
            </div>
            <span className="text-meta t-tertiary" role="status">
              {state.stage === 'effects' ? 'Rendering effects…' : 'Mixing…'}
            </span>
          </div>
        ) : (
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            fullWidth
            disabled={disabled}
            onClick={() => void start()}
            title={`Render “${rec.name} (edit)” as a new take (not undoable with ⌘Z — delete the new take to drop it)`}
          >
            Render new take
          </Button>
        )}
        {state.phase === 'error' && <ErrorLine>Couldn&rsquo;t render: {renderHint(state.error)}</ErrorLine>}
        {state.phase === 'done' && <SavedLine rec={state.created} onOpen={onOpenTake} />}
      </div>
    </Card>
  );
};
