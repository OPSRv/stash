/** Pure helpers behind the take player's track timeline. Times are seconds,
 *  offsets milliseconds. */

/** Visible window of the timeline. */
export type TimelineView = { start: number; span: number };

/** Narrowest window: about `px` per frame at the lane's width. */
export const minSpanFor = (widthPx: number, frameSec: number, px = 24): number =>
  Math.max(frameSec * 4, (Math.max(widthPx, 1) / px) * frameSec);

/** Keep the window inside [0, duration] and no narrower than `minSpan`. */
export const clampView = (view: TimelineView, duration: number, minSpan: number): TimelineView => {
  const total = Math.max(duration, 1e-3);
  const span = Math.min(total, Math.max(Math.min(minSpan, total), view.span));
  const start = Math.min(Math.max(0, view.start), total - span);
  return { start, span };
};

/** Zoom by `factor` (< 1 = in) keeping time `anchor` under the cursor. */
export const zoomView = (
  view: TimelineView,
  factor: number,
  anchor: number,
  duration: number,
  minSpan: number,
): TimelineView => {
  const span = view.span * factor;
  const ratio = view.span > 0 ? (anchor - view.start) / view.span : 0;
  return clampView({ start: anchor - ratio * span, span }, duration, minSpan);
};

/** Offset while dragging / nudging: whole frames away from `origin`, or any
 *  millisecond when `free` (⌥). Always an integer, within ±`limit`. */
export const snapOffset = (
  raw: number,
  origin: number,
  frameMs: number,
  free: boolean,
  limit: number,
): number => {
  const v = free || frameMs <= 0 ? raw : origin + Math.round((raw - origin) / frameMs) * frameMs;
  return Math.min(limit, Math.max(-limit, Math.round(v)));
};

const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

/** Ruler step (s): a frame when zoomed right in, else the first round step
 *  that leaves at least `minPx` between labels. */
export const tickStep = (pxPerSec: number, frameSec: number, minPx = 64): number => {
  if (frameSec * pxPerSec >= minPx) return frameSec;
  return TICK_STEPS.find((s) => s * pxPerSec >= minPx) ?? TICK_STEPS[TICK_STEPS.length - 1];
};

/** Tick times within the window, multiples of `step`. */
export const ticksIn = (view: TimelineView, step: number): number[] => {
  const out: number[] = [];
  const first = Math.ceil(view.start / step - 1e-9);
  for (let i = first; i * step <= view.start + view.span + 1e-9 && out.length < 400; i++) {
    out.push(i * step);
  }
  return out;
};

/** Ruler label: `1:05`, `0:12.5`, or `12f` style sub-second frames. */
export const tickLabel = (t: number, step: number, frameSec: number): string => {
  const whole = Math.floor(t + 1e-6);
  const m = Math.floor(whole / 60);
  const s = (whole % 60).toString().padStart(2, '0');
  if (step >= 1) return `${m}:${s}`;
  if (step <= frameSec + 1e-9) {
    const frame = Math.round((t - whole) / frameSec);
    return frame === 0 ? `${m}:${s}` : `${frame}f`;
  }
  return `${m}:${s}.${Math.round((t - whole) * 10) % 10}`;
};

/** Compact offset badge: `+42 ms`, `−8 ms`, `0 ms`. */
/** Signed offset without its unit: "0", "+12", "−40". */
export const formatOffsetValue = (ms: number): string => (ms === 0 ? '0' : `${ms > 0 ? '+' : '−'}${Math.abs(ms)}`);

export const formatOffsetBadge = (ms: number): string => `${formatOffsetValue(ms)} ms`;
