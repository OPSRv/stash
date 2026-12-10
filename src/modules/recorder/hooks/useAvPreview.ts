import { useEffect, useRef, type RefObject } from 'react';

/** Re-align the preview audio when it wanders further than this from target. */
const DRIFT_SEC = 0.04;
const RESYNC_MS = 250;

type Args = {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** Stream URL of the take (same file the <video> plays). */
  src: string | null;
  /** Pending − applied offset (ms). > 0 = audio should land later. */
  deltaMs: number;
  volume: number;
  muted: boolean;
};

/** Live preview of an A/V offset that hasn't been applied to the file yet.
 *
 *  While `deltaMs ≠ 0` the <video> is muted and its audio is played through a
 *  hidden second media element, held at `video.currentTime − delta`. Play /
 *  pause / seek / rate follow the video; drift beyond 40 ms is corrected every
 *  250 ms. When the target lies before 0 the audio is parked at 0 until the
 *  video catches up. With `deltaMs = 0` the second element is dropped and the
 *  video's own soundtrack is used. */
export const useAvPreview = ({ videoRef, src, deltaMs, volume, muted }: Args) => {
  const active = deltaMs !== 0 && src !== null;
  const deltaRef = useRef(deltaMs);
  deltaRef.current = deltaMs;
  const levelRef = useRef({ volume, muted });
  levelRef.current = { volume, muted };
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const resyncRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const v = videoRef.current;
    if (!active || !v || !src) return;
    const a = new Audio();
    a.preload = 'auto';
    a.preservesPitch = true;
    a.src = src;
    a.playbackRate = v.playbackRate;
    a.volume = levelRef.current.volume;
    a.muted = levelRef.current.muted;
    audioRef.current = a;
    let startTimer: number | null = null;
    const clearStart = () => {
      if (startTimer !== null) window.clearTimeout(startTimer);
      startTimer = null;
    };

    const sync = (force: boolean) => {
      const target = v.currentTime - deltaRef.current / 1000;
      if (v.paused || v.ended) {
        clearStart();
        if (!a.paused) a.pause();
        if (force) a.currentTime = Math.max(0, target);
        return;
      }
      if (target < 0) {
        // Audio starts later than the picture: hold it at 0 and start it the
        // moment the video reaches the offset (the interval is too coarse).
        if (!a.paused) a.pause();
        if (a.currentTime !== 0) a.currentTime = 0;
        clearStart();
        const rate = v.playbackRate || 1;
        startTimer = window.setTimeout(() => {
          startTimer = null;
          sync(true);
        }, (-target / rate) * 1000);
        return;
      }
      clearStart();
      if (force || Math.abs(a.currentTime - target) > DRIFT_SEC) a.currentTime = target;
      if (a.paused) void a.play().catch(() => {});
    };
    const forceSync = () => sync(true);
    const onPause = () => {
      clearStart();
      a.pause();
    };
    const onRate = () => {
      a.playbackRate = v.playbackRate;
      sync(true);
    };
    v.addEventListener('play', forceSync);
    v.addEventListener('playing', forceSync);
    v.addEventListener('seeked', forceSync);
    v.addEventListener('pause', onPause);
    v.addEventListener('ended', onPause);
    v.addEventListener('waiting', onPause);
    v.addEventListener('ratechange', onRate);
    resyncRef.current = forceSync;
    sync(true);
    const iv = window.setInterval(() => sync(false), RESYNC_MS);
    return () => {
      window.clearInterval(iv);
      clearStart();
      resyncRef.current = null;
      v.removeEventListener('play', forceSync);
      v.removeEventListener('playing', forceSync);
      v.removeEventListener('seeked', forceSync);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('ended', onPause);
      v.removeEventListener('waiting', onPause);
      v.removeEventListener('ratechange', onRate);
      a.pause();
      a.removeAttribute('src');
      a.load();
      audioRef.current = null;
    };
  }, [active, src, videoRef]);

  // Nudging while previewing re-aligns immediately rather than on the next tick.
  useEffect(() => {
    resyncRef.current?.();
  }, [deltaMs]);

  // Levels: the video carries the sound unless the preview element is live.
  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      v.volume = volume;
      v.muted = muted || active;
    }
    const a = audioRef.current;
    if (a) {
      a.volume = volume;
      a.muted = muted;
    }
  }, [videoRef, src, volume, muted, active]);
};
