import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '../../../shared/ui/Button';
import { Drawer } from '../../../shared/ui/Drawer';
import { IconButton } from '../../../shared/ui/IconButton';
import { Spinner } from '../../../shared/ui/Spinner';
import { Toggle } from '../../../shared/ui/Toggle';
import { CloseIcon, PauseIcon, PlayIcon, PlusIcon, RefreshIcon, SlidersIcon } from '../../../shared/ui/icons';
import { formatDuration } from '../../../shared/format/duration';
import { fxInstall } from '../api';
import { FxInstallCta } from '../fx/FxInstallCta';
import { FxSlotRow } from '../fx/FxSlotRow';
import { PluginBrowser } from '../fx/PluginBrowser';
import { MAX_FX_SLOTS, newFxKey } from './fxOps';
import type { TimelineOp, Track, TrackFxStatus } from './timeline.types';
import { useAudition, useAuditionOk, useFxHost, useFxWindowOpen, useTrackFxStatus, type TrackFxApi } from './useTrackFx';

const activeCount = (t: Track) => (t.fx_bypass ? 0 : (t.fx ?? []).filter((s) => !s.bypass).length);

const statusLine = (st: TrackFxStatus | undefined, t: Track): string => {
  if (activeCount(t) === 0) return (t.fx ?? []).length > 0 ? 'Bypassed — the track plays dry.' : 'No plugins on this track.';
  switch (st?.state) {
    case 'rendering':
      return `Rendering… ${Math.round((st.progress ?? 0) * 100)}%`;
    case 'ready':
      return 'Up to date — you hear the plugins.';
    case 'error':
      return st.error ?? 'Rendering failed.';
    case 'stale':
      return st.file_path ? 'Changed — playing the previous render until the new one is ready.' : 'Not rendered yet — playing dry.';
    default:
      return 'Checking…';
  }
};

type ButtonProps = { track: Track; fx: TrackFxApi; onOpen: () => void };

/** Track-header chip: active plugin count, freeze state colour, the error in
 *  the tooltip. Subscribes to its own track's status only. */
export const TrackFxButton = ({ track, fx, onOpen }: ButtonProps) => {
  const st = useTrackFxStatus(fx.store, track.id);
  const n = activeCount(track);
  const state = n === 0 ? 'none' : (st?.state ?? 'stale');
  const title =
    n === 0
      ? 'Track effects'
      : state === 'error'
        ? `Track effects — ${st?.error ?? 'rendering failed'}`
        : state === 'rendering'
          ? 'Track effects — rendering…'
          : state === 'stale'
            ? 'Track effects — re-render pending'
            : `Track effects — ${n} active`;
  return (
    <span className="track-fx-btn relative shrink-0" data-state={state}>
      <IconButton size="sm" title={title} active={n > 0} onClick={onOpen}>
        <SlidersIcon size={12} />
      </IconButton>
      {n > 0 && (
        <span className="track-fx-badge tabular-nums" aria-hidden>
          {n}
        </span>
      )}
    </span>
  );
};

type DrawerProps = {
  track: Track | null;
  fx: TrackFxApi;
  /** Commit chain ops (one undo step). */
  onEdit: (ops: TimelineOp[]) => void;
  /** Edits are frozen (a file rewrite is running). */
  locked: boolean;
  /** Start a live audition of `track` (from the playhead, looping `loop`). */
  onAudition: (track: string) => void;
  /** The marked in / out range (s) an audition loops; null = the whole track. */
  loop: { start: number; end: number } | null;
  onClose: () => void;
};

/** The plugin host download (shared with the recorder's FX rack). */
const useHostInstall = (onDone: () => void) => {
  const [progress, setProgress] = useState<{ received: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void listen<{ received: number; total: number; done?: boolean }>('recorder:fx:install', (e) =>
      setProgress(e.payload.done ? null : e.payload),
    ).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  const install = () => {
    setErr(null);
    setProgress({ received: 0, total: 0 });
    fxInstall()
      .then(onDone)
      .catch((e) => setErr(String(e)))
      .finally(() => setProgress(null));
  };
  return { progress, install, err };
};

const SlotRow = ({ track, index, fx, onEdit, locked }: { track: Track; index: number; fx: TrackFxApi; onEdit: DrawerProps['onEdit']; locked: boolean }) => {
  const s = (track.fx ?? [])[index];
  const st = useTrackFxStatus(fx.store, track.id);
  const open = useFxWindowOpen(fx.store, track.id, s.key);
  const host = useFxHost(fx.store);
  const slot = (op: Record<string, unknown>) => onEdit([{ ...op, track: track.id, slot: s.key } as TimelineOp]);
  return (
    <FxSlotRow
      index={index}
      count={(track.fx ?? []).length}
      name={s.name}
      vendor={s.vendor}
      format={s.format}
      bypass={s.bypass}
      error={st?.state === 'error' && st.error_slot === s.key ? st.error : undefined}
      openTitle={open ? 'Plugin window is open' : 'Open plugin window'}
      canOpen={host !== 'missing' && host !== null}
      windowOpen={open}
      onMove={(to) => !locked && slot({ op: 'move_track_fx', to_index: to })}
      onRemove={() => !locked && slot({ op: 'remove_track_fx' })}
      onOpen={() => fx.openEditor(track.id, s.key)}
      onBypass={(bypass) => !locked && slot({ op: 'set_track_fx', bypass })}
    />
  );
};

const clock = (ms: number) => formatDuration(ms, { unit: 'ms' });

/** Live audition: the track's sound through its plugins, looping — what a
 *  tweak in an open plugin window does is heard at once. Re-renders with
 *  the position (~10 / s) on its own. */
const AuditionBar = ({ track, fx, onAudition, loop, install }: {
  track: Track;
  fx: TrackFxApi;
  onAudition: (track: string) => void;
  loop: DrawerProps['loop'];
  install: ReturnType<typeof useHostInstall>;
}) => {
  const a = useAudition(fx.store);
  const ok = useAuditionOk(fx.store);
  const mine = a?.track === track.id;
  const range = loop ? `${clock(loop.start * 1000)}–${clock(loop.end * 1000)}` : null;
  if (!ok) {
    return (
      <FxInstallCta
        outdated
        progress={install.progress}
        onInstall={install.install}
        message="The installed plugin host is too old for live audition. Update it to hear plugin changes as you make them."
      />
    );
  }
  const status = !mine
    ? range
      ? `Plays from the playhead, looping ${range}.`
      : 'Plays from the playhead, looping the whole track.'
    : a.starting
      ? 'Starting…'
      : `${clock(a.posMs)} · looping ${range ?? 'the whole track'}`;
  return (
    <div className="flex items-center gap-2">
      <Button
        size="sm"
        variant={mine ? 'solid' : 'soft'}
        tone="accent"
        title="Play this track through its plugins live"
        aria-pressed={mine}
        leadingIcon={mine ? <PauseIcon size={11} /> : <PlayIcon size={11} />}
        disabled={(track.fx ?? []).length === 0}
        onClick={() => (mine ? fx.stopAudition() : onAudition(track.id))}
      >
        {mine ? 'Stop' : 'Audition'}
      </Button>
      <span className="t-tertiary text-meta tabular-nums min-w-0 truncate" role="status">
        {status}
      </span>
    </div>
  );
};

/**
 * A sound track's insert chain: ordered plugins (bypass, window, reorder,
 * remove), add from the installed effects, bypass the whole chain and
 * re-render. Every change is a timeline op (undoable); the backend renders
 * the track a moment later and the preview swaps the result in.
 */
export const TrackFxDrawer = ({ track, fx, onEdit, locked, onAudition, loop, onClose }: DrawerProps) => {
  const [browsing, setBrowsing] = useState(false);
  const host = useFxHost(fx.store);
  const st = useTrackFxStatus(fx.store, track?.id ?? '');
  const inst = useHostInstall(() => fx.freeze(undefined, false));
  useEffect(() => setBrowsing(false), [track?.id]);

  const slots = track?.fx ?? [];
  const full = slots.length >= MAX_FX_SLOTS;
  const busy = st?.state === 'rendering';

  return (
    <Drawer open={track !== null} onClose={onClose} ariaLabel="Track effects" width={380}>
      {track && (
        <div className="flex flex-col gap-(--sp-gap) p-(--sp-card)">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="t-primary text-heading font-semibold truncate">Effects · {track.name}</h2>
              <p className="t-tertiary text-meta">VST3 and Audio Unit inserts, before the track's fader and pan.</p>
            </div>
            {slots.length > 0 && (
              <Toggle
                checked={!track.fx_bypass}
                disabled={locked}
                onChange={(on) => onEdit([{ op: 'bypass_track_fx', track: track.id, on: !on }])}
                label={track.fx_bypass ? 'Enable the chain' : 'Bypass the chain'}
              />
            )}
            <IconButton size="lg" title="Close" onClick={onClose}>
              <CloseIcon size={14} />
            </IconButton>
          </div>

          {fx.error && (
            <div className="fx-error flex items-start gap-2 px-3 py-2.5">
              <p className="text-meta flex-1">{fx.error}</p>
              <IconButton title="Dismiss" onClick={fx.clearError}>
                <CloseIcon size={12} />
              </IconButton>
            </div>
          )}

          {host === null ? (
            <div className="flex justify-center py-6">
              <Spinner />
            </div>
          ) : host !== 'ready' ? (
            <>
              <FxInstallCta progress={inst.progress} onInstall={inst.install} outdated={host === 'outdated'} />
              {inst.err && <p className="text-meta text-[color:var(--color-danger-fg)]">{inst.err}</p>}
            </>
          ) : null}

          {host !== null && (
            <section className="fx-section flex flex-col gap-2" aria-label="Plugin chain">
              <div className="flex items-center gap-2">
                <h3 className="t-primary text-title font-medium flex-1">Chain</h3>
                <IconButton
                  title="Re-render this track now"
                  disabled={host !== 'ready' || busy || activeCount(track) === 0}
                  onClick={() => fx.freeze(track.id, true)}
                >
                  <RefreshIcon size={13} />
                </IconButton>
                {!browsing && (
                  <Button
                    size="sm"
                    variant="soft"
                    tone="accent"
                    leadingIcon={<PlusIcon size={12} />}
                    disabled={full || locked}
                    onClick={() => setBrowsing(true)}
                  >
                    Add plugin
                  </Button>
                )}
              </div>
              <p className="track-fx-status text-meta" data-state={st?.state ?? 'none'} role="status">
                {statusLine(st, track)}
              </p>
              {full && <p className="t-tertiary text-meta">A track holds at most {MAX_FX_SLOTS} plugins.</p>}
              {slots.length > 0 && (
                <div className="flex flex-col">
                  {slots.map((s, i) => (
                    <SlotRow key={s.key} track={track} index={i} fx={fx} onEdit={onEdit} locked={locked} />
                  ))}
                </div>
              )}
              {browsing && (
                <PluginBrowser
                  onPick={(p) => {
                    if (locked || (track.fx ?? []).length >= MAX_FX_SLOTS) return false;
                    const plugin = { format: p.format, path: p.path, uid: p.uid, name: p.name, vendor: p.vendor };
                    onEdit([{ op: 'add_track_fx', track: track.id, plugin, key: newFxKey() }]);
                    return true;
                  }}
                  onDone={() => setBrowsing(false)}
                />
              )}
              {host === 'ready' && slots.length > 0 && (
                <AuditionBar track={track} fx={fx} onAudition={onAudition} loop={loop} install={inst} />
              )}
              <p className="t-tertiary text-meta">
                Audition plays this track through its plugins live, so changes in a plugin window are heard as you
                make them. The editor's own playback uses the rendered track, which updates a second or two after a
                change settles.
              </p>
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
};
