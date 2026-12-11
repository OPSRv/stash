import { useEffect, useRef, type RefObject } from 'react';
import { followVideo } from '../videoFollower';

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
    a.volume = levelRef.current.volume;
    a.muted = levelRef.current.muted;
    audioRef.current = a;
    const follower = followVideo(v, a, () => deltaRef.current / 1000);
    resyncRef.current = follower.resync;
    return () => {
      resyncRef.current = null;
      follower.dispose();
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
