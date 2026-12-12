import { formatDuration } from '../../shared/format/duration';
import { AV_OFFSET_BY_CAMERA_KEY } from './recorder.constants';

/** `m:ss.cs` — centisecond precision for the take player's readouts. */
export const formatPreciseTime = (sec: number): string => {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalCs = Math.floor(safe * 100 + 1e-6);
  const cs = (totalCs % 100).toString().padStart(2, '0');
  return `${formatDuration(totalCs * 10, { unit: 'ms', includeHours: 'never' })}.${cs}`;
};

/** "Audio +120 ms" / "Audio −40 ms" / "In sync". */
export const formatAvOffset = (ms: number): string =>
  ms === 0 ? 'In sync' : `Audio ${ms > 0 ? '+' : '\u2212'}${Math.abs(ms)} ms`;

const readOffsetMap = (): Record<string, number> => {
  try {
    const raw = JSON.parse(localStorage.getItem(AV_OFFSET_BY_CAMERA_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? (raw as Record<string, number>) : {};
  } catch {
    return {};
  }
};

export const cameraAvOffset = (camera: string | null | undefined): number => {
  if (!camera) return 0;
  const v = readOffsetMap()[camera];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
};

export const rememberCameraAvOffset = (camera: string | null | undefined, ms: number) => {
  if (!camera) return;
  const map = readOffsetMap();
  if (ms === 0) delete map[camera];
  else map[camera] = ms;
  try {
    localStorage.setItem(AV_OFFSET_BY_CAMERA_KEY, JSON.stringify(map));
  } catch {
    // Quota / private mode — calibration is best-effort.
  }
};

/** Crop-frame size (normalized to the video, 0..1) for a target aspect ratio
 *  (`targetAspect` = width / height in pixels) at `zoom` ≥ 1: the largest
 *  frame of that shape fitting the picture, shrunk by the zoom factor. */
export const cropFrameSize = (
  videoAspect: number,
  targetAspect: number,
  zoom: number,
): { w: number; h: number } => {
  const z = Math.max(1, zoom);
  if (!(videoAspect > 0) || !(targetAspect > 0)) return { w: 1 / z, h: 1 / z };
  return targetAspect < videoAspect
    ? { w: targetAspect / videoAspect / z, h: 1 / z }
    : { w: 1 / z, h: videoAspect / targetAspect / z };
};

/** Clamp a frame centre so a `size` frame stays inside the 0..1 box. */
export const clampCropCenter = (c: number, size: number): number =>
  Math.min(1 - size / 2, Math.max(size / 2, c));

/** The rectangle an `object-contain` video's picture actually occupies inside
 *  its element (letterbox / pillarbox excluded), in element pixels. */
export const containedRect = (
  boxW: number,
  boxH: number,
  videoW: number,
  videoH: number,
): { left: number; top: number; width: number; height: number } => {
  if (!(boxW > 0 && boxH > 0 && videoW > 0 && videoH > 0)) {
    return { left: 0, top: 0, width: boxW, height: boxH };
  }
  const scale = Math.min(boxW / videoW, boxH / videoH);
  const width = videoW * scale;
  const height = videoH * scale;
  return { left: (boxW - width) / 2, top: (boxH - height) / 2, width, height };
};

type DeviceLike = Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label' | 'groupId'>;

/** Labels of the Mac's own microphone across models. */
const BUILT_IN_MIC_RE = /macbook|built-in|imac|mac studio|mac mini/i;

/** "Max’s iPhone Camera" → "max’s iphone" — the part a camera's microphone
 *  shares with it ("Max’s iPhone Microphone"). */
const cameraStem = (label: string): string =>
  label
    .replace(/\(.*?\)/g, '')
    .replace(/\b(camera|webcam|video)\b.*$/i, '')
    .trim()
    .toLowerCase();

/** Software / loopback inputs — they carry no room sound, so they're useless
 *  as a timing reference. */
const VIRTUAL_MIC_RE = /blackhole|loopback|soundflower|aggregate|multi-output|zoomaudio|teams audio|virtual/i;

/** The microphone to record the sync reference from.
 *
 *  - Video take (`camera` given): the camera's own mic (same device group,
 *    else a label that starts like the camera's), else the Mac's built-in mic.
 *  - Audio take (`camera` null): the Mac's built-in mic, else any other real
 *    input — but nothing when the take itself is on the built-in mic (the
 *    interface IS the point of comparison).
 *
 *  Never the take's main input (by id or device group) — a reference that IS
 *  the take's audio carries no timing information. `null` = no reference. */
export const pickReferenceMic = (
  devices: DeviceLike[],
  camera: { groupId?: string | null; label?: string | null } | null,
  main: { deviceId?: string | null; groupId?: string | null; label?: string | null },
): string | null => {
  const mics = devices.filter(
    (d) =>
      d.kind === 'audioinput' &&
      d.deviceId &&
      d.deviceId !== 'default' &&
      !d.deviceId.startsWith('__') &&
      d.deviceId !== main.deviceId &&
      !(main.groupId && d.groupId === main.groupId),
  );
  const builtIn = mics.find((m) => BUILT_IN_MIC_RE.test(m.label))?.deviceId ?? null;
  if (!camera) {
    if (BUILT_IN_MIC_RE.test(main.label ?? '')) return null;
    return builtIn ?? mics.find((m) => !VIRTUAL_MIC_RE.test(m.label))?.deviceId ?? null;
  }
  if (camera.groupId) {
    const sameDevice = mics.find((m) => m.groupId === camera.groupId);
    if (sameDevice) return sameDevice.deviceId;
  }
  const stem = cameraStem(camera.label ?? '');
  if (stem.length >= 3) {
    const named = mics.find((m) => m.label.toLowerCase().startsWith(stem));
    if (named) return named.deviceId;
  }
  return builtIn;
};

/** The remembered camera among `devices`: its id when it is listed, else a
 *  camera with the same label (Continuity cameras can come back under a new
 *  id), else `null` — not connected right now. */
export const resolveCamera = (
  devices: Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label'>[],
  wanted: { id: string | null; label: string | null },
): string | null => {
  const cams = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  if (wanted.id && cams.some((d) => d.deviceId === wanted.id)) return wanted.id;
  if (wanted.label) return cams.find((d) => d.label === wanted.label)?.deviceId ?? null;
  return null;
};

/** "First click · 1.24 s". */
export const formatFirstClick = (sec: number): string => `First click · ${sec.toFixed(2)} s`;

/** "Δ +38 ms" — how much later the main audio hears the click than the
 *  reference mic (negative = earlier). */
export const formatClickGap = (ms: number): string => {
  const r = Math.round(ms);
  return `Δ ${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r)} ms`;
};
