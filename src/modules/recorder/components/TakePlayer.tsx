import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../shared/ui/Button';
import { Card } from '../../../shared/ui/Card';
import { CenterSpinner } from '../../../shared/ui/CenterSpinner';
import { Cheatsheet, type ShortcutGroup } from '../../../shared/ui/Cheatsheet';
import { ConfirmDialog } from '../../../shared/ui/ConfirmDialog';
import { IconButton } from '../../../shared/ui/IconButton';
import { Input } from '../../../shared/ui/Input';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { useFocusTrap } from '../../../shared/ui/useFocusTrap';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CropIcon,
  FlipHorizontalIcon,
  FolderIcon,
  FullscreenIcon,
  MicIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RepeatIcon,
  SpeakerIcon,
  SpeakerMutedIcon,
  StarIcon,
} from '../../../shared/ui/icons';
import { formatDuration } from '../../../shared/format/duration';
import { revealFile } from '../../../shared/util/revealFile';
import {
  recorderAutosync,
  recorderCrop,
  recorderExportMix,
  recorderSetAvOffset,
  recorderStreamUrlAt,
  recorderTrackUpdate,
  recorderTrim,
  type BackingPatch,
} from '../api';
import {
  AV_OFFSET_LIMIT_MS,
  FRAME_SEC,
  PLAYER_MIRROR_KEY,
  SHOW_REFERENCE_KEY,
} from '../recorder.constants';
import type { BackingTrack, CropRect, Recording } from '../recorder.constants';
import {
  clampCropCenter,
  containedRect,
  cropFrameSize,
  formatPreciseTime,
  rememberCameraAvOffset,
} from '../recorder.utils';
import { formatOffsetBadge } from '../tracks.utils';
import { useAvPreview } from '../hooks/useAvPreview';
import { useBackingWaves, useTakeTracks } from '../hooks/useTakeTracks';
import { useBackingPlayback } from '../hooks/useBackingPlayback';
import { TakeTracks } from './TakeTracks';
import { CropFrame } from './CropFrame';

type Speed = '0.5' | '0.75' | '1';

type CropAspect = '9:16' | '1:1' | '4:5' | '16:9';

const CROP_ASPECTS: Record<CropAspect, number> = {
  '9:16': 9 / 16,
  '1:1': 1,
  '4:5': 4 / 5,
  '16:9': 16 / 9,
};

const CROP_OPTIONS = [
  { value: '9:16', label: '9:16', title: 'Vertical — Shorts, Reels, TikTok' },
  { value: '1:1', label: '1:1', title: 'Square' },
  { value: '4:5', label: '4:5', title: 'Portrait feed post' },
  { value: '16:9', label: '16:9', title: 'Widescreen' },
] as const;

const CROP_ZOOM_MAX = 3;

const SPEED_OPTIONS = [
  { value: '0.5', label: '0.5×', title: 'Half speed (pitch kept)' },
  { value: '0.75', label: '0.75×', title: 'Three-quarter speed (pitch kept)' },
  { value: '1', label: '1×', title: 'Normal speed' },
] as const;

/** Regions this close to the take's edges count as "the whole take". */
const EDGE_EPS_SEC = 0.01;
const MIN_REGION_SEC = 0.1;

type Region = { start: number; end: number };

/** How long an auto-sync hint stays in the tracks toolbar (ms). */
const HINT_MS = 6000;
/** Auto-sync glide of the audio lane into place (ms). */
const AUTO_GLIDE_MS = 320;

const PLAYER_SHORTCUTS: ShortcutGroup[] = [
  {
    title: 'Playback',
    items: [
      { keys: ['Space'], label: 'Play / pause' },
      { keys: [',', '.'], label: 'Previous / next frame' },
      { keys: ['I', 'O'], label: 'Set loop / trim in / out at the playhead' },
      { keys: ['L'], label: 'Loop' },
      { keys: ['M'], label: 'Mute' },
      { keys: ['F'], label: 'Fullscreen' },
      { keys: ['C'], label: 'Crop frame' },
      { keys: ['↑', '↓'], label: 'Previous / next video take' },
    ],
  },
  {
    title: 'A/V sync',
    items: [
      { keys: ['←', '→'], label: 'Audio one frame earlier / later' },
      { keys: ['⇧←', '⇧→'], label: 'Audio 10 ms earlier / later' },
      { keys: ['A'], label: 'Auto-sync to the camera mic' },
      { keys: ['↵'], label: 'Apply the pending offset' },
      { keys: ['Esc'], label: 'Cancel the pending offset (then close)' },
      { keys: ['Drag'], label: 'Audio lane: shift — snaps to frames' },
      { keys: ['⌥ Drag'], label: 'Audio lane: shift in 1 ms steps' },
      { keys: ['Wheel', 'Pinch'], label: 'Zoom the tracks · sideways scroll pans' },
    ],
  },
  {
    title: 'Backing',
    items: [
      { keys: ['Drag'], label: 'Backing lane: move it — snaps to frames' },
      { keys: ['⌥ Drag'], label: 'Backing lane: move it in 1 ms steps' },
    ],
  },
  { title: 'Help', items: [{ keys: ['?'], label: 'This cheatsheet' }] },
];

const readShowReference = (): boolean => {
  try {
    return localStorage.getItem(SHOW_REFERENCE_KEY) === '1';
  } catch {
    return false;
  }
};

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

/** Enter on these keeps its native meaning (activate / submit) instead of Apply. */
const isInteractive = (el: Element | null): boolean =>
  el instanceof HTMLElement &&
  el.closest('button, a, input, select, textarea, [role="button"], [role="slider"], [role="tab"]') !== null;
type Resume = { t: number; play: boolean };

type Props = {
  rec: Recording;
  /** Bumped by the parent whenever the file was rewritten in place. */
  revision: number;
  onClose: () => void;
  /** Neighbouring video takes; undefined at the ends of the list. */
  onPrev?: () => void;
  onNext?: () => void;
  onToggleFavorite: () => void;
  onRename: (name: string) => void;
  /** The file was rewritten (trim / A/V sync) — replace the take, bump revision. */
  onEdited: (updated: Recording) => void;
  /** A new take was derived from this one (cropped export) — add it to the list. */
  onCreated: (created: Recording) => void;
  /** Switch the player to another take. */
  onOpenTake: (id: string) => void;
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const clampOffset = (ms: number) =>
  clamp(Math.round(ms), -AV_OFFSET_LIMIT_MS, AV_OFFSET_LIMIT_MS);

const formatWhen = (epochMs: number): string =>
  new Date(epochMs).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const readMirror = (): boolean => {
  try {
    return localStorage.getItem(PLAYER_MIRROR_KEY) === '1';
  } catch {
    return false;
  }
};

/** Text-entry targets own every key; range inputs and our handle sliders own
 *  their navigation keys. */
const isTextField = (el: Element | null): boolean => {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  return !['range', 'checkbox', 'radio', 'button'].includes(type);
};
const ownsNavKeys = (el: Element | null): boolean =>
  el instanceof HTMLElement &&
  ((el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'range') ||
    el.closest('[data-own-arrows]') !== null ||
    el.getAttribute('role') === 'slider');
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

type FullscreenEl = HTMLElement & { webkitRequestFullscreen?: () => void };
type FullscreenDoc = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

/** Full-popup player for camera takes: frame-accurate transport, loop/trim
 *  region, slowed practice playback and the A/V sync calibrator. Audio takes
 *  with a reference mic open here too, to compare first clicks lane by lane
 *  (no picture: crop, mirror, fullscreen and the A/V controls are hidden). */
export const TakePlayer = ({
  rec,
  revision,
  onClose,
  onPrev,
  onNext,
  onToggleFavorite,
  onRename,
  onEdited,
  onCreated,
  onOpenTake,
}: Props) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const renameRef = useRef<HTMLInputElement | null>(null);
  useFocusTrap(panelRef, true, { initialFocus: stageRef });

  const [url, setUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState<Speed>('1');
  const [mirror, setMirror] = useState(readMirror);
  const [region, setRegion] = useState<Region | null>(null);
  const [loop, setLoop] = useState(false);
  const [pending, setPending] = useState(rec.av_offset_ms);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [trimAsk, setTrimAsk] = useState(false);
  const [trimBusy, setTrimBusy] = useState(false);
  const [trimError, setTrimError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(rec.name);
  const [cropOn, setCropOn] = useState(false);
  const [cropAspect, setCropAspect] = useState<CropAspect>('9:16');
  const [cropZoom, setCropZoom] = useState(1);
  /** Frame centre in SOURCE (unmirrored) coordinates, 0..1. */
  const [cropCenter, setCropCenter] = useState({ x: 0.5, y: 0.5 });
  const [cropBusy, setCropBusy] = useState(false);
  const [cropError, setCropError] = useState<string | null>(null);
  const [cropDone, setCropDone] = useState<Recording | null>(null);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [showReference, setShowReference] = useState(readShowReference);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [lanes, setLanes] = useState<BackingTrack[]>(rec.tracks ?? []);
  const [mixBusy, setMixBusy] = useState(false);
  const [mixError, setMixError] = useState<string | null>(null);
  const [mixDone, setMixDone] = useState<Recording | null>(null);
  // The parent's copy is the truth (refreshed on `recorder:tracks` and after
  // every edit) — follow it.
  useEffect(() => {
    setLanes(rec.tracks ?? []);
  }, [rec.tracks]);

  // A different take was opened (prev / next): reset per-take state.
  const [shownId, setShownId] = useState(rec.id);
  if (shownId !== rec.id) {
    setShownId(rec.id);
    setRegion(null);
    setPending(rec.av_offset_ms);
    setSyncError(null);
    setHint(null);
    setTrimError(null);
    setRenaming(false);
    setCurrent(0);
    setMediaDuration(null);
    setCropCenter({ x: 0.5, y: 0.5 });
    setCropError(null);
    setCropDone(null);
    setVideoDims(null);
    setMixError(null);
    setMixDone(null);
  }

  const duration =
    mediaDuration !== null && Number.isFinite(mediaDuration) && mediaDuration > 0
      ? mediaDuration
      : rec.duration_ms / 1000;
  const applied = rec.av_offset_ms;
  const rate = Number(speed);

  // Where to land once the (re)loaded media is ready — start of a newly
  // opened take, or the old position after an in-place edit.
  const resumeRef = useRef<Resume | null>({ t: 0, play: true });
  const recIdRef = useRef(rec.id);
  useEffect(() => {
    if (recIdRef.current !== rec.id) resumeRef.current = { t: 0, play: true };
    recIdRef.current = rec.id;
  }, [rec.id]);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    recorderStreamUrlAt(rec.file_path, revision)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch((e) => {
        if (alive) setLoadError(String(e));
      });
    return () => {
      alive = false;
    };
  }, [rec.file_path, revision]);

  useAvPreview({ videoRef, src: url, deltaMs: pending - applied, volume, muted });

  const hasReference = rec.has_reference === true;
  const isVideo = rec.has_video;
  const tracks = useTakeTracks({
    id: rec.id,
    revision,
    durationMs: rec.duration_ms,
    hasVideo: rec.has_video,
    // An audio take is opened here for its reference — always shown.
    withReference: hasReference && (showReference || !isVideo),
    ready: url !== null,
  });
  const laneWaves = useBackingWaves(lanes, url !== null);
  useBackingPlayback({ videoRef, tracks: lanes, ready: url !== null, volume, muted });

  /** Gain / mute / offset of a backing lane: instant locally, persisted in
   *  the background; a failure falls back to the parent's copy. */
  const updateLane = useCallback(
    (id: string, patch: BackingPatch) => {
      setLanes((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
      recorderTrackUpdate(id, patch).catch(() => setLanes(rec.tracks ?? []));
    },
    [rec.tracks],
  );

  const exportMix = async () => {
    const id = rec.id;
    setMixBusy(true);
    setMixError(null);
    setMixDone(null);
    try {
      const created = await recorderExportMix(id);
      onCreated(created);
      if (recIdRef.current === id) setMixDone(created);
    } catch (e) {
      if (recIdRef.current === id) setMixError(String(e));
    } finally {
      setMixBusy(false);
    }
  };
  const audibleLanes = lanes.some((t) => !t.muted && t.gain > 0);

  /** One frame of THIS take (its own rate once the filmstrip reports it). */
  const frameSec = tracks.filmstrip?.fps ? 1 / tracks.filmstrip.fps : FRAME_SEC;
  const frameMs = frameSec * 1000;

  // ---- transport ----

  const regionRef = useRef(region);
  const loopRef = useRef(loop);
  regionRef.current = region;
  loopRef.current = loop;

  const seek = useCallback(
    (t: number) => {
      const v = videoRef.current;
      const next = clamp(t, 0, duration);
      if (v) v.currentTime = next;
      setCurrent(next);
    },
    [duration],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      const r = regionRef.current;
      if (loopRef.current && r && (v.currentTime >= r.end || v.currentTime < r.start)) {
        v.currentTime = r.start;
      }
      void v.play().catch(() => {});
    } else v.pause();
  }, []);

  const stepFrame = useCallback(
    (dir: 1 | -1) => {
      const v = videoRef.current;
      if (!v) return;
      v.pause();
      seek(v.currentTime + dir * frameSec);
    },
    [seek, frameSec],
  );

  const skip = useCallback(
    (sec: number) => {
      const v = videoRef.current;
      if (v) seek(v.currentTime + sec);
    },
    [seek],
  );

  // Smooth playhead + region looping while playing.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      if (v) {
        const r = regionRef.current;
        if (loopRef.current && r && v.currentTime >= r.end) v.currentTime = r.start;
        setCurrent(v.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // With no region, "loop" means the whole take — native looping is gapless.
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.loop = loop && region === null;
  }, [loop, region]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.preservesPitch = true;
    v.defaultPlaybackRate = rate;
    v.playbackRate = rate;
  }, [rate]);

  const readVideoDims = () => {
    const v = videoRef.current;
    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      setVideoDims((d) =>
        d && d.w === v.videoWidth && d.h === v.videoHeight ? d : { w: v.videoWidth, h: v.videoHeight },
      );
    }
  };

  const onLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    readVideoDims();
    setMediaDuration(v.duration);
    v.preservesPitch = true;
    v.defaultPlaybackRate = rate;
    v.playbackRate = rate;
    const resume = resumeRef.current;
    resumeRef.current = null;
    if (!resume) return;
    if (resume.t > 0) v.currentTime = resume.t;
    setCurrent(resume.t);
    if (resume.play) void v.play().catch(() => {});
  };

  const onEnded = () => {
    const v = videoRef.current;
    const r = regionRef.current;
    if (v && loopRef.current && r) {
      v.currentTime = r.start;
      void v.play().catch(() => {});
    }
  };

  // ---- loop / trim region ----

  const setIn = useCallback(() => {
    const t = videoRef.current?.currentTime ?? current;
    setRegion((r) => {
      const end = r && t < r.end - MIN_REGION_SEC ? r.end : duration;
      return end - t >= MIN_REGION_SEC ? { start: t, end } : r;
    });
  }, [current, duration]);

  const setOut = useCallback(() => {
    const t = videoRef.current?.currentTime ?? current;
    setRegion((r) => {
      const start = r && t > r.start + MIN_REGION_SEC ? r.start : 0;
      return t - start >= MIN_REGION_SEC ? { start, end: t } : r;
    });
  }, [current, duration]);

  const canTrim =
    region !== null &&
    (region.start > EDGE_EPS_SEC || region.end < duration - EDGE_EPS_SEC) &&
    !trimBusy &&
    !syncBusy;

  const doTrim = async () => {
    setTrimAsk(false);
    const r = region;
    if (!r) return;
    const v = videoRef.current;
    const t = v?.currentTime ?? 0;
    const wasPlaying = v ? !v.paused : false;
    v?.pause();
    const id = rec.id;
    setTrimBusy(true);
    setTrimError(null);
    try {
      const updated = await recorderTrim(id, Math.round(r.start * 1000), Math.round(r.end * 1000));
      if (recIdRef.current === id) {
        resumeRef.current = { t: clamp(t - r.start, 0, r.end - r.start), play: wasPlaying };
        setRegion(null);
      }
      onEdited(updated);
    } catch (e) {
      if (recIdRef.current === id) setTrimError(String(e));
    } finally {
      setTrimBusy(false);
    }
  };

  // ---- A/V sync ----

  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const glideRef = useRef<number | null>(null);
  const stopGlide = () => {
    if (glideRef.current !== null) cancelAnimationFrame(glideRef.current);
    glideRef.current = null;
  };
  useEffect(() => stopGlide, []);

  /** Any user change of the pending offset (drag, keys, typed value). */
  const changePending = useCallback((ms: number) => {
    stopGlide();
    setPending(clampOffset(ms));
    setSyncError(null);
  }, []);

  const nudge = useCallback(
    (ms: number) => changePending(pendingRef.current + ms),
    [changePending],
  );

  /** Ease the audio lane into `target` — instant with reduced motion. */
  const glideTo = useCallback((target: number) => {
    stopGlide();
    const from = pendingRef.current;
    if (from === target || prefersReducedMotion()) {
      setPending(target);
      return;
    }
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / AUTO_GLIDE_MS);
      const eased = 1 - (1 - k) ** 3;
      setPending(Math.round(from + (target - from) * eased));
      glideRef.current = k < 1 ? requestAnimationFrame(step) : null;
    };
    glideRef.current = requestAnimationFrame(step);
  }, []);

  const cancelPending = useCallback(() => changePending(applied), [changePending, applied]);

  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(() => setHint(null), HINT_MS);
    return () => window.clearTimeout(t);
  }, [hint]);

  const autoSync = async () => {
    if (!isVideo || !hasReference || autoBusy || syncBusy || trimBusy) return;
    const id = rec.id;
    setAutoBusy(true);
    setHint(null);
    try {
      const found = await recorderAutosync(id);
      if (recIdRef.current !== id) return;
      if (!found.confident) {
        setHint('Couldn’t find a sync point — clap once at the start of the take');
      } else if (found.offset_ms === pendingRef.current) {
        setHint('Already in sync');
      } else {
        setSyncError(null);
        glideTo(found.offset_ms);
        setHint(`Found ${formatOffsetBadge(found.offset_ms)} — Apply to keep it`);
      }
    } catch (e) {
      if (recIdRef.current === id) setHint(`Auto-sync failed: ${String(e)}`);
    } finally {
      setAutoBusy(false);
    }
  };

  const toggleReference = useCallback(() => {
    setShowReference((on) => {
      try {
        localStorage.setItem(SHOW_REFERENCE_KEY, on ? '0' : '1');
      } catch {
        // best-effort preference
      }
      return !on;
    });
  }, []);

  const applySync = async () => {
    if (pending === applied || syncBusy) return;
    stopGlide();
    const v = videoRef.current;
    const id = rec.id;
    const target = pending;
    setSyncBusy(true);
    setSyncError(null);
    try {
      const updated = await recorderSetAvOffset(id, target);
      // Future takes from this camera come out pre-corrected.
      rememberCameraAvOffset(updated.camera ?? rec.camera, updated.av_offset_ms);
      if (recIdRef.current === id) {
        resumeRef.current = { t: v?.currentTime ?? 0, play: v ? !v.paused : false };
        setPending(updated.av_offset_ms);
      }
      onEdited(updated);
    } catch (e) {
      if (recIdRef.current === id) setSyncError(String(e));
    } finally {
      setSyncBusy(false);
    }
  };

  // ---- crop ----

  // The stage's size drives where the picture sits (object-contain), so the
  // frame can hug the real image. Observed only while cropping.
  useEffect(() => {
    const el = stageRef.current;
    if (!cropOn || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setStageSize((s) => (s && s.w === width && s.h === height ? s : { w: width, h: height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [cropOn]);

  const cropSize = useMemo(
    () =>
      videoDims
        ? cropFrameSize(videoDims.w / videoDims.h, CROP_ASPECTS[cropAspect], cropZoom)
        : null,
    [videoDims, cropAspect, cropZoom],
  );

  /** The frame in SOURCE (unmirrored) normalized coordinates — what the
   *  backend crops. */
  const cropRect: CropRect | null = useMemo(() => {
    if (!cropSize) return null;
    const { w, h } = cropSize;
    return {
      x: clampCropCenter(cropCenter.x, w) - w / 2,
      y: clampCropCenter(cropCenter.y, h) - h / 2,
      w,
      h,
    };
  }, [cropSize, cropCenter]);

  /** Same frame as seen on screen (flipped when the preview is mirrored). */
  const cropDisplayRect: CropRect | null = cropRect
    ? { ...cropRect, x: mirror ? 1 - cropRect.x - cropRect.w : cropRect.x }
    : null;

  const moveCropTo = useCallback(
    (x: number, y: number) => {
      if (!cropSize) return;
      const { w, h } = cropSize;
      const sx = mirror ? 1 - x - w : x;
      setCropCenter({ x: clampCropCenter(sx + w / 2, w), y: clampCropCenter(y + h / 2, h) });
    },
    [cropSize, mirror],
  );

  const resetCrop = () => {
    setCropZoom(1);
    setCropCenter({ x: 0.5, y: 0.5 });
  };

  const cropRegion =
    region && (region.start > EDGE_EPS_SEC || region.end < duration - EDGE_EPS_SEC)
      ? region
      : null;

  const exportCrop = async () => {
    if (!cropRect) return;
    const id = rec.id;
    const round = (n: number) => Math.round(n * 10_000) / 10_000;
    setCropBusy(true);
    setCropError(null);
    setCropDone(null);
    try {
      const created = await recorderCrop({
        id,
        rect: {
          x: round(cropRect.x),
          y: round(cropRect.y),
          w: round(cropRect.w),
          h: round(cropRect.h),
        },
        ...(cropRegion
          ? {
              startMs: Math.round(cropRegion.start * 1000),
              endMs: Math.round(cropRegion.end * 1000),
            }
          : {}),
      });
      onCreated(created);
      if (recIdRef.current === id) setCropDone(created);
    } catch (e) {
      if (recIdRef.current === id) setCropError(String(e));
    } finally {
      setCropBusy(false);
    }
  };

  const toggleCrop = useCallback(() => setCropOn((on) => !on), []);

  // ---- view ----

  const toggleMirror = useCallback(() => {
    setMirror((m) => {
      try {
        localStorage.setItem(PLAYER_MIRROR_KEY, m ? '0' : '1');
      } catch {
        // best-effort preference
      }
      return !m;
    });
  }, []);

  const toggleFullscreen = useCallback(() => {
    const doc = document as FullscreenDoc;
    if (doc.fullscreenElement ?? doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) void doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
      return;
    }
    const el = stageRef.current as FullscreenEl | null;
    if (!el) return;
    if (el.requestFullscreen) void el.requestFullscreen().catch(() => {});
    else el.webkitRequestFullscreen?.();
  }, []);

  const startRename = () => {
    setDraft(rec.name);
    setRenaming(true);
  };
  useEffect(() => {
    if (renaming) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renaming]);
  const commitRename = () => {
    const next = draft.trim();
    if (next && next !== rec.name) onRename(next);
    setRenaming(false);
  };

  // ---- keyboard ----

  const keysRef = useRef<(e: KeyboardEvent) => boolean>(() => false);
  useLayoutEffect(() => {
    keysRef.current = (e: KeyboardEvent): boolean => {
      const k = e.key;
      switch (k) {
        case 'Escape': {
          // In fullscreen, Esc leaves fullscreen first (the browser does it).
          const doc = document as FullscreenDoc;
          if (doc.fullscreenElement ?? doc.webkitFullscreenElement) return true;
          // Layered dismiss: a pending offset, then the crop frame, then the player.
          if (pending !== applied) cancelPending();
          else if (cropOn) setCropOn(false);
          else onClose();
          return true;
        }
        case 'Enter':
          if (pending !== applied) void applySync();
          return true;
        case '?':
          setSheetOpen(true);
          return true;
        case ' ':
          if (!e.repeat) togglePlay();
          return true;
        case 'ArrowLeft':
        case 'ArrowRight':
          if (isVideo && !syncBusy) nudge((e.shiftKey ? 10 : frameMs) * (k === 'ArrowLeft' ? -1 : 1));
          return true;
        case ',':
        case '<':
          stepFrame(-1);
          return true;
        case '.':
        case '>':
          stepFrame(1);
          return true;
        case 'ArrowUp':
        case 'PageUp':
          onPrev?.();
          return true;
        case 'ArrowDown':
        case 'PageDown':
          onNext?.();
          return true;
      }
      switch (k.toLowerCase()) {
        case 'i':
          setIn();
          return true;
        case 'o':
          setOut();
          return true;
        case 'l':
          setLoop((l) => !l);
          return true;
        case 'm':
          setMuted((m) => !m);
          return true;
        case 'f':
          if (isVideo) toggleFullscreen();
          return true;
        case 'c':
          if (isVideo) toggleCrop();
          return true;
        case 'a':
          void autoSync();
          return true;
      }
      return false;
    };
  });

  // Window capture listener: runs before PopupShell / Studio tool / Drums handlers
  // and shields them while the player is open (a modal surface). Suspended
  // while the trim confirmation owns the keyboard; the cheatsheet gets only
  // Esc / ? (to close it) and Tab (its focus trap).
  const trimAskRef = useRef(trimAsk);
  trimAskRef.current = trimAsk;
  const sheetOpenRef = useRef(sheetOpen);
  sheetOpenRef.current = sheetOpen;
  useEffect(() => {
    const shield = (e: KeyboardEvent) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (trimAskRef.current) return;
      if (sheetOpenRef.current) {
        if (e.key === 'Escape' || e.key === '?') {
          e.preventDefault();
          setSheetOpen(false);
        }
        if (e.key !== 'Tab') shield(e);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = document.activeElement;
      if (isTextField(target)) return;
      if (NAV_KEYS.has(e.key) && ownsNavKeys(target)) return;
      if (e.key === 'Tab' || (e.key === 'Enter' && isInteractive(target))) return;
      if (keysRef.current(e)) {
        e.preventDefault();
        shield(e);
        return;
      }
      // Unhandled keys must not leak to the views underneath (pedal toggles,
      // tap tempo, drum transport…).
      if (e.key.length === 1 || NAV_KEYS.has(e.key)) shield(e);
    };
    // A focused button would otherwise activate on Space's keyup.
    const onKeyUp = (e: KeyboardEvent) => {
      if (trimAskRef.current || sheetOpenRef.current) return;
      if (e.key !== ' ' || isTextField(document.activeElement)) return;
      e.preventDefault();
      shield(e);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, []);

  const camera = rec.camera ?? null;
  const meta = [
    formatWhen(rec.created_at),
    camera,
    formatDuration(rec.duration_ms, { unit: 'ms', includeHours: 'never' }),
  ]
    .filter(Boolean)
    .join(' · ');

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${isVideo ? 'Video' : 'Audio'} take: ${rec.name}`}
      className="take-player stash-fade-in fixed inset-0 z-[60] flex flex-col gap-(--sp-gap) p-(--sp-canvas) max-md:overflow-y-auto"
    >
      {/* Header — floating row on the canvas: take name + meta, round actions. */}
      <div className="flex h-10 shrink-0 items-center gap-2 px-1">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <Input
              ref={renameRef}
              size="sm"
              value={draft}
              aria-label="Take name"
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenaming(false);
                }
              }}
            />
          ) : (
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-title font-medium t-primary">{rec.name}</span>
              <span className="truncate text-meta t-tertiary">{meta}</span>
            </div>
          )}
        </div>
        <IconButton size="lg" onClick={() => onPrev?.()} disabled={!onPrev} title="Previous take (↑)">
          <ArrowUpIcon size={14} />
        </IconButton>
        <IconButton size="lg" onClick={() => onNext?.()} disabled={!onNext} title="Next take (↓)">
          <ArrowDownIcon size={14} />
        </IconButton>
        <IconButton
          size="lg"
          onClick={onToggleFavorite}
          active={rec.favorite}
          title={rec.favorite ? 'Unfavorite' : 'Favorite'}
        >
          <StarIcon size={14} filled={rec.favorite} />
        </IconButton>
        <IconButton size="lg" onClick={startRename} title="Rename">
          <PencilIcon size={13} />
        </IconButton>
        <IconButton size="lg" onClick={() => void revealFile(rec.file_path)} title="Reveal in Finder">
          <FolderIcon size={14} />
        </IconButton>
        <IconButton size="lg" onClick={onClose} title="Close (Esc)" tooltipSide="left">
          <CloseIcon size={14} />
        </IconButton>
      </div>

      {/* Stage + side panel. Phone (fixed overlay → viewport variants): the
          stage becomes a 16:9 block, the tools stack under it and the whole
          overlay scrolls. */}
      <div className="flex min-h-0 flex-1 gap-(--sp-gap) max-md:flex-none max-md:flex-col">
        <div
          ref={stageRef}
          tabIndex={-1}
          className="take-stage relative min-w-0 flex-1 overflow-hidden rounded-(--r-card) outline-none max-md:aspect-video max-md:flex-none"
        >
          {loadError ? (
            <div className="flex h-full items-center justify-center px-6 text-center text-meta text-[color:var(--color-danger-fg)]">
              Can&rsquo;t play this take: {loadError}
            </div>
          ) : !url ? (
            <CenterSpinner />
          ) : (
            <video
              ref={videoRef}
              src={url}
              playsInline
              preload="auto"
              className={`block h-full w-full object-contain ${mirror ? '-scale-x-100' : ''}`}
              onClick={togglePlay}
              onLoadedMetadata={onLoadedMetadata}
              onLoadedData={readVideoDims}
              onDurationChange={(e) => setMediaDuration(e.currentTarget.duration)}
              onPlay={() => setPlaying(true)}
              onPause={() => {
                setPlaying(false);
                setCurrent(videoRef.current?.currentTime ?? 0);
              }}
              onSeeked={() => setCurrent(videoRef.current?.currentTime ?? 0)}
              onEmptied={() => setPlaying(false)}
              onEnded={onEnded}
            />
          )}
          {!isVideo && url && !loadError && (
            // An audio file plays through the same element; nothing to see.
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 t-tertiary">
              <MicIcon size={28} />
              <span className="text-meta">Audio take{hasReference ? ' · reference mic below' : ''}</span>
            </div>
          )}
          {cropOn && url && !loadError && cropDisplayRect && videoDims && stageSize && (
            <CropFrame
              box={containedRect(stageSize.w, stageSize.h, videoDims.w, videoDims.h)}
              rect={cropDisplayRect}
              onMoveTo={moveCropTo}
            />
          )}
          {url && !playing && !loadError && !cropOn && (
            <div
              className="take-stage-glyph pointer-events-none absolute inset-0 flex items-center justify-center"
              aria-hidden
            >
              <span className="recorder-scrim flex h-12 w-12 items-center justify-center rounded-full">
                <PlayIcon size={20} />
              </span>
            </div>
          )}
          {(trimBusy || syncBusy) && (
            <div className="recorder-scrim absolute inset-0 flex items-center justify-center">
              <CenterSpinner />
            </div>
          )}
        </div>

        <aside className="flex w-[280px] shrink-0 flex-col gap-(--sp-gap) overflow-y-auto max-md:w-full max-md:overflow-visible" aria-label="Take tools">
          <Card rounded="card" padding="lg" heading="Loop & trim" className="shrink-0">
            <div className="flex flex-col gap-3">
            <div className="flex items-center gap-1">
              <Button size="sm" variant="soft" onClick={setIn} title="Set in at playhead (I)">
                Set in
              </Button>
              <Button size="sm" variant="soft" onClick={setOut} title="Set out at playhead (O)">
                Set out
              </Button>
              <Button
                size="sm"
                onClick={() => setRegion(null)}
                disabled={region === null}
                title="Clear in / out"
              >
                Clear
              </Button>
            </div>
            <div className="text-meta tabular-nums t-secondary">
              {region
                ? `${formatPreciseTime(region.start)} → ${formatPreciseTime(region.end)} · ${(
                    region.end - region.start
                  ).toFixed(2)} s`
                : 'No selection — whole take'}
            </div>
            <Button
              size="sm"
              variant="soft"
              tone="danger"
              fullWidth
              disabled={!canTrim}
              loading={trimBusy}
              onClick={() => setTrimAsk(true)}
              title="Cut the file down to the in / out selection"
            >
              Trim to selection
            </Button>
            {trimError && (
              <p className="text-meta text-[color:var(--color-danger-fg)]" role="alert">
                Couldn&rsquo;t trim: {trimError}
              </p>
            )}
            </div>
          </Card>

          {isVideo && (
          <Card
            rounded="card"
            padding="lg"
            className="shrink-0"
            ariaLabel="Crop"
            heading="Crop"
            headerAction={
              <IconButton
                size="lg"
                onClick={toggleCrop}
                active={cropOn}
                title={cropOn ? 'Hide crop frame (C)' : 'Show crop frame (C)'}
                tooltipSide="left"
              >
                <CropIcon size={16} />
              </IconButton>
            }
          >
            <div className="flex flex-col gap-3">
            {cropOn ? (
              <>
                <SegmentedControl
                  size="sm"
                  ariaLabel="Crop aspect ratio"
                  className="[&>*]:flex-1 [&_button]:w-full [&_button]:justify-center"
                  options={CROP_OPTIONS}
                  value={cropAspect}
                  onChange={setCropAspect}
                />
                <div className="flex items-center gap-2">
                  <span className="t-tertiary text-meta shrink-0">Zoom</span>
                  <RangeSlider
                    label="Crop zoom"
                    min={1}
                    max={CROP_ZOOM_MAX}
                    step={0.05}
                    value={cropZoom}
                    onChange={setCropZoom}
                    className="flex-1"
                  />
                  <span className="t-secondary text-meta tabular-nums shrink-0 w-9 text-right">
                    {cropZoom.toFixed(1)}×
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    onClick={resetCrop}
                    disabled={cropZoom === 1 && cropCenter.x === 0.5 && cropCenter.y === 0.5}
                    title="Centre the frame at 1×"
                  >
                    Reset
                  </Button>
                  <Button
                    size="sm"
                    variant="solid"
                    tone="accent"
                    className="ml-auto"
                    disabled={!cropRect || trimBusy || syncBusy}
                    loading={cropBusy}
                    onClick={() => void exportCrop()}
                    title={
                      cropRegion
                        ? `Save the framed in → out selection as a new ${cropAspect} take`
                        : `Save the framed take as a new ${cropAspect} take — the original stays`
                    }
                  >
                    {cropRegion ? 'Export cropped selection' : 'Export cropped'}
                  </Button>
                </div>
                {cropError && (
                  <p className="text-meta text-[color:var(--color-danger-fg)]" role="alert">
                    Couldn&rsquo;t export: {cropError}
                  </p>
                )}
                {cropDone && (
                  <div className="flex items-center gap-1" role="status">
                    <span className="min-w-0 flex-1 truncate text-meta t-secondary">
                      Saved &ldquo;{cropDone.name}&rdquo;
                    </span>
                    <Button size="xs" variant="soft" onClick={() => onOpenTake(cropDone.id)}>
                      Open
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <p className="text-meta leading-relaxed t-tertiary">
                Reframe for Shorts, Reels or a square post. Saves a new take — the original stays.
              </p>
            )}
            </div>
          </Card>
          )}

          {lanes.length > 0 && (
            <Card
              rounded="card"
              padding="lg"
              className="shrink-0"
              ariaLabel="Backing tracks"
              heading="Backing"
            >
              <div className="flex flex-col gap-3">
              {lanes.map((t) => (
                <div key={t.id} className="flex items-center gap-2">
                  <span
                    className={`min-w-0 flex-1 truncate text-meta ${t.muted ? 't-tertiary' : 't-secondary'}`}
                    title={t.name}
                  >
                    {t.name}
                  </span>
                  <RangeSlider
                    className="w-20 shrink-0"
                    label={`${t.name} volume`}
                    min={0}
                    max={1}
                    step={0.05}
                    value={t.gain}
                    onChange={(gain) => updateLane(t.id, { gain })}
                  />
                  <IconButton
                    onClick={() => updateLane(t.id, { muted: !t.muted })}
                    active={t.muted}
                    title={t.muted ? `Unmute ${t.name}` : `Mute ${t.name}`}
                    tooltipSide="left"
                  >
                    {t.muted ? <SpeakerMutedIcon size={14} /> : <SpeakerIcon size={14} />}
                  </IconButton>
                </div>
              ))}
              <Button
                size="sm"
                variant="soft"
                tone="accent"
                fullWidth
                disabled={!audibleLanes || trimBusy || syncBusy}
                loading={mixBusy}
                onClick={() => void exportMix()}
                title={
                  audibleLanes
                    ? 'Save a new take with the unmuted backing mixed in — the original stays'
                    : 'Unmute a backing lane to mix it in'
                }
              >
                Export mix
              </Button>
              {mixError && (
                <p className="text-meta text-[color:var(--color-danger-fg)]" role="alert">
                  Couldn&rsquo;t export: {mixError}
                </p>
              )}
              {mixDone && (
                <div className="flex items-center gap-1" role="status">
                  <span className="min-w-0 flex-1 truncate text-meta t-secondary" title={mixDone.name}>
                    Saved &ldquo;{mixDone.name}&rdquo;
                  </span>
                  {mixDone.has_video && (
                    <Button size="xs" variant="soft" onClick={() => onOpenTake(mixDone.id)}>
                      Open
                    </Button>
                  )}
                </div>
              )}
              </div>
            </Card>
          )}
        </aside>
      </div>

      {/* Tracks (ruler + loop / trim region, filmstrip, audio, reference,
          backing) + transport share one card under the stage. */}
      <div className="take-deck shrink-0 flex flex-col gap-2 rounded-(--r-card) px-(--sp-card) py-3">
      <TakeTracks
        duration={duration}
        current={current}
        region={region}
        loop={loop}
        onSeek={seek}
        onRegionChange={(start, end) => setRegion({ start, end })}
        hasVideo={rec.has_video}
        videoAspect={videoDims ? videoDims.w / videoDims.h : null}
        frameSec={frameSec}
        applied={applied}
        pending={pending}
        onPendingChange={changePending}
        audio={tracks.audio}
        filmstrip={tracks.filmstrip}
        reference={tracks.reference}
        hasReference={hasReference}
        showReference={showReference}
        onToggleReference={toggleReference}
        onAutoSync={() => void autoSync()}
        autoBusy={autoBusy}
        hint={syncError ? `Couldn’t apply: ${syncError}` : hint}
        onApply={() => void applySync()}
        onCancel={cancelPending}
        applyBusy={syncBusy}
        locked={syncBusy || trimBusy}
        backing={lanes.map((track) => ({ track, wave: laneWaves[track.id] }))}
        onBackingOffset={(id, offsetMs) => updateLane(id, { offset_ms: offsetMs })}
      />

      {/* Transport */}
      <div className="take-transport flex h-10 shrink-0 items-center gap-1.5 max-md:h-auto max-md:flex-wrap max-md:gap-y-2">
        <IconButton
          size="lg"
          onClick={togglePlay}
          title={playing ? 'Pause (Space)' : 'Play (Space)'}
          tooltipSide="top"
        >
          {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </IconButton>
        <IconButton onClick={() => stepFrame(-1)} title="Previous frame (,)" tooltipSide="top">
          <ChevronLeftIcon size={14} />
        </IconButton>
        <IconButton onClick={() => stepFrame(1)} title="Next frame (.)" tooltipSide="top">
          <ChevronRightIcon size={14} />
        </IconButton>
        <Button size="sm" onClick={() => skip(-5)} aria-label="Back 5 seconds" title="Back 5 s">
          −5s
        </Button>
        <Button size="sm" onClick={() => skip(5)} aria-label="Forward 5 seconds" title="Forward 5 s">
          +5s
        </Button>
        <span className="ml-1 text-meta tabular-nums t-secondary">
          <span className="t-primary">{formatPreciseTime(current)}</span> /{' '}
          {formatPreciseTime(duration)}
        </span>

        <div className="ml-auto flex items-center gap-1 max-md:flex-wrap max-md:justify-end max-md:gap-y-2">
          <IconButton
            onClick={() => setLoop((l) => !l)}
            active={loop}
            title={region ? 'Loop in → out (L)' : 'Loop whole take (L)'}
            tooltipSide="top"
          >
            <RepeatIcon size={14} />
          </IconButton>
          <SegmentedControl
            size="sm"
            ariaLabel="Playback speed"
            options={SPEED_OPTIONS}
            value={speed}
            onChange={setSpeed}
          />
          <IconButton
            onClick={() => setMuted((m) => !m)}
            active={muted}
            title={muted ? 'Unmute (M)' : 'Mute (M)'}
            tooltipSide="top"
          >
            {muted ? <SpeakerMutedIcon size={14} /> : <SpeakerIcon size={14} />}
          </IconButton>
          <RangeSlider
            className="w-20 shrink-0"
            label="Volume"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={setVolume}
          />
          {isVideo && (
            <>
              <IconButton
                onClick={toggleMirror}
                active={mirror}
                title={mirror ? 'Show as recorded' : 'Mirror (selfie view)'}
                tooltipSide="top"
              >
                <FlipHorizontalIcon size={14} />
              </IconButton>
              <IconButton onClick={toggleFullscreen} title="Fullscreen (F)" tooltipSide="top">
                <FullscreenIcon size={14} />
              </IconButton>
            </>
          )}
          <IconButton onClick={() => setSheetOpen(true)} title="Keyboard shortcuts (?)" tooltipSide="top">
            <span className="text-body font-medium leading-none" aria-hidden>
              ?
            </span>
          </IconButton>
        </div>
      </div>
      </div>

      <ConfirmDialog
        open={trimAsk}
        title="Trim this take?"
        description={
          region
            ? `Keeps ${formatPreciseTime(region.start)} → ${formatPreciseTime(
                region.end,
              )} and discards the rest. The file is rewritten — this can't be undone.`
            : undefined
        }
        confirmLabel="Trim"
        tone="danger"
        onConfirm={() => void doTrim()}
        onCancel={() => setTrimAsk(false)}
      />
      <Cheatsheet open={sheetOpen} onClose={() => setSheetOpen(false)} groups={PLAYER_SHORTCUTS} />
    </div>,
    document.body,
  );
};
