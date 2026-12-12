import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { emit } from '@tauri-apps/api/event';
import { cameraFloatClose, cameraFloatOpen } from '../api';
import { FLOAT_PREVIEW_PREF_KEY } from '../recorder.constants';
import { RECORDER_STATE_EVENT, STATE_BROADCAST_MS, type RecorderLiveState } from './floatProtocol';

const readPref = (): boolean => {
  try {
    return localStorage.getItem(FLOAT_PREVIEW_PREF_KEY) === '1';
  } catch {
    return false;
  }
};

const writePref = (on: boolean): void => {
  try {
    localStorage.setItem(FLOAT_PREVIEW_PREF_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable — the toggle just won't persist */
  }
};

/** Placeholder ids (`__videoinput_0`) aren't real devices until permission. */
const realId = (id: string | null): string | null => (id && !id.startsWith('__') ? id : null);

type Options = {
  /** Recorder is in video mode. */
  video: boolean;
  /** The popup's own camera stream — its first appearance "turns the camera
   *  on" and brings the floating window up. */
  preview: MediaStream | null;
  cameraId: string | null;
  /** Human name of that camera, when known. */
  cameraLabel: string | null;
  openPreview: () => Promise<void>;
  /** Live take state mirrored into the floating window. */
  live: RecorderLiveState;
};

/** "Float preview": the camera shows in the `camera-float` window instead of
 *  inside the popup.
 *
 *  The window follows the *camera being on* (video mode + the user opened
 *  it), not the popup's own stream: that stream is released whenever the
 *  popup hides (visibility / IntersectionObserver auto-close), and the
 *  floating window must survive exactly that. It closes when the recorder
 *  switches to audio-only or the toggle goes off. */
export const useFloatPreview = ({ video, preview, cameraId, cameraLabel, openPreview, live }: Options) => {
  const [enabled, setEnabledState] = useState(readPref);
  const [shown, setShown] = useState(false);
  const want = enabled && video;
  // Adjust-during-render (no effect round-trip): sticky until `want` drops.
  if (!want && shown) setShown(false);
  if (want && preview && !shown) setShown(true);

  const setEnabled = useCallback(
    (on: boolean) => {
      setEnabledState(on);
      writePref(on);
      // Camera on in video mode but its popup stream was released (popup
      // hidden while floating): reopen it so the preview shows up wherever
      // it now lives — the floating window or back inside the popup.
      if (video && !preview) void openPreview();
    },
    [video, preview, openPreview],
  );

  const camera = realId(cameraId);
  // The label comes from the popup's live stream, which is released while
  // the popup is hidden — remember the last one known for this camera.
  const labelRef = useRef<{ id: string | null; label: string | null }>({ id: null, label: null });
  if (labelRef.current.id !== camera) labelRef.current = { id: camera, label: null };
  if (cameraLabel) labelRef.current.label = cameraLabel;
  const label = labelRef.current.label;
  useEffect(() => {
    if (!shown) return;
    void cameraFloatOpen(camera, label).catch(() => {});
  }, [shown, camera, label]);
  useEffect(() => {
    if (!shown) return;
    return () => void cameraFloatClose().catch(() => {});
  }, [shown]);

  // Broadcast the take state at ≤10 Hz, only when it changed. The engine
  // re-renders every frame while recording; reading through a ref keeps the
  // emit cadence independent of that.
  const liveRef = useRef(live);
  useLayoutEffect(() => {
    liveRef.current = live;
  });
  useEffect(() => {
    if (!shown) return;
    let last = '';
    const tick = () => {
      const s = liveRef.current;
      // Level quantised to 2 % steps so a steady signal doesn't re-send.
      const snapshot: RecorderLiveState = {
        ...s,
        startedAt: s.startedAt === null ? null : Math.round(s.startedAt),
        elapsedMs: Math.floor(s.elapsedMs / 100) * 100,
        level: Math.round(s.level * 50) / 50,
      };
      const key = JSON.stringify(snapshot);
      if (key === last) return;
      last = key;
      try {
        void emit(RECORDER_STATE_EVENT, snapshot).catch(() => {});
      } catch {
        /* event bridge unavailable (tests / plain Vite) */
      }
    };
    tick();
    const id = window.setInterval(tick, STATE_BROADCAST_MS);
    return () => window.clearInterval(id);
  }, [shown]);

  return { enabled, setEnabled, shown };
};
