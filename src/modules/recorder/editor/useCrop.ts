import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { recorderCrop } from '../api';
import type { CropRect, Recording } from '../recorder.constants';
import { clampCropCenter, cropFrameSize } from '../recorder.utils';

export type CropAspect = '9:16' | '1:1' | '4:5' | '16:9';

export const CROP_ASPECTS: Record<CropAspect, number> = {
  '9:16': 9 / 16,
  '1:1': 1,
  '4:5': 4 / 5,
  '16:9': 16 / 9,
};

type Args = {
  rec: Recording;
  stageRef: RefObject<HTMLDivElement | null>;
  videoDims: { w: number; h: number } | null;
  mirror: boolean;
  /** In → out window to export, when narrower than the take (s). */
  window: { start: number; end: number } | null;
  /** Still the take this export started on. */
  isCurrent: (id: string) => boolean;
  onCreated: (created: Recording) => void;
  /** Undo hook: called before every change of the frame. */
  record: (coalesce?: string) => void;
};

/** What undo restores of the crop frame. */
export type CropSnapshot = { aspect: CropAspect; zoom: number; center: { x: number; y: number } };

/** Crop frame state + "Export cropped" (a NEW take; the original stays). */
export const useCrop = ({ rec, stageRef, videoDims, mirror, window: cropWindow, isCurrent, onCreated, record }: Args) => {
  const [on, setOn] = useState(false);
  const [aspect, setAspect] = useState<CropAspect>('9:16');
  const [zoom, setZoom] = useState(1);
  /** Frame centre in SOURCE (unmirrored) coordinates, 0..1. */
  const [center, setCenter] = useState({ x: 0.5, y: 0.5 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Recording | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null);

  // A different take: the frame starts centred again.
  const [shownId, setShownId] = useState(rec.id);
  if (shownId !== rec.id) {
    setShownId(rec.id);
    setCenter({ x: 0.5, y: 0.5 });
    setError(null);
    setDone(null);
  }

  // The stage's size drives where the picture sits (object-contain), so the
  // frame can hug the real image. Observed only while cropping.
  useEffect(() => {
    const el = stageRef.current;
    if (!on || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setStageSize((s) => (s && s.w === width && s.h === height ? s : { w: width, h: height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [on, stageRef]);

  const size = useMemo(
    () => (videoDims ? cropFrameSize(videoDims.w / videoDims.h, CROP_ASPECTS[aspect], zoom) : null),
    [videoDims, aspect, zoom],
  );

  /** The frame in SOURCE (unmirrored) normalized coordinates — what the
   *  backend crops. */
  const rect: CropRect | null = useMemo(() => {
    if (!size) return null;
    const { w, h } = size;
    return { x: clampCropCenter(center.x, w) - w / 2, y: clampCropCenter(center.y, h) - h / 2, w, h };
  }, [size, center]);

  /** Same frame as seen on screen (flipped when the preview is mirrored). */
  const displayRect: CropRect | null = rect ? { ...rect, x: mirror ? 1 - rect.x - rect.w : rect.x } : null;

  const moveTo = useCallback(
    (x: number, y: number) => {
      if (!size) return;
      const { w, h } = size;
      const sx = mirror ? 1 - x - w : x;
      record('crop:move');
      setCenter({ x: clampCropCenter(sx + w / 2, w), y: clampCropCenter(y + h / 2, h) });
    },
    [size, mirror, record],
  );

  const reset = () => {
    record();
    setZoom(1);
    setCenter({ x: 0.5, y: 0.5 });
  };

  const exportCrop = async () => {
    if (!rect) return;
    const id = rec.id;
    const round = (n: number) => Math.round(n * 10_000) / 10_000;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const created = await recorderCrop({
        id,
        rect: { x: round(rect.x), y: round(rect.y), w: round(rect.w), h: round(rect.h) },
        ...(cropWindow
          ? { startMs: Math.round(cropWindow.start * 1000), endMs: Math.round(cropWindow.end * 1000) }
          : {}),
      });
      onCreated(created);
      if (isCurrent(id)) setDone(created);
    } catch (e) {
      if (isCurrent(id)) setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = useCallback(() => setOn((v) => !v), []);

  const snapshot: CropSnapshot = { aspect, zoom, center };
  const restore = useCallback((s: CropSnapshot) => {
    setAspect(s.aspect);
    setZoom(s.zoom);
    setCenter(s.center);
  }, []);

  return {
    on,
    setOn,
    toggle,
    aspect,
    setAspect: (a: CropAspect) => {
      record();
      setAspect(a);
    },
    zoom,
    setZoom: (z: number) => {
      record('crop:zoom');
      setZoom(z);
    },
    center,
    snapshot,
    restore,
    busy,
    error,
    done,
    stageSize,
    rect,
    displayRect,
    moveTo,
    reset,
    exportCrop,
    window: cropWindow,
  };
};

export type CropState = ReturnType<typeof useCrop>;
