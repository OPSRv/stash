import { useEffect, useRef, type RefObject } from 'react';
import { recorderStreamUrl } from '../api';
import type { BackingTrack } from '../recorder.constants';
import { followVideo, type VideoFollower } from '../videoFollower';

type Args = {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** The take's lanes; muted ones are not played. */
  tracks: BackingTrack[];
  /** Hold until the take itself has a stream URL (player up). */
  ready: boolean;
  /** Player master volume / mute. */
  volume: number;
  muted: boolean;
};

type Voice = { el: HTMLAudioElement; follower: VideoFollower; offsetMs: number };

/** Plays the take's backing lanes under the video: one hidden media element
 *  per audible lane, held at `video.currentTime − offset` with drift
 *  correction (see `followVideo`). Media elements rather than WebAudio so the
 *  0.5× / 0.75× practice speeds keep their pitch, like the take itself.
 *  Gain / mute / offset changes apply in place without reloading. */
export const useBackingPlayback = ({ videoRef, tracks, ready, volume, muted }: Args) => {
  const voices = useRef(new Map<string, Voice>());
  const levelRef = useRef({ volume, muted });
  levelRef.current = { volume, muted };

  // Which lanes have an element: keyed by id + file so a swapped file reloads.
  const audible = tracks.filter((t) => !t.muted && t.gain > 0);
  const key = audible.map((t) => `${t.id}:${t.file_path}`).join('|');

  useEffect(() => {
    const v = videoRef.current;
    if (!ready || !v) return;
    const map = voices.current;
    const wanted = new Map(audible.map((t) => [t.id, t]));
    for (const [id, voice] of map) {
      if (!wanted.has(id)) {
        voice.follower.dispose();
        map.delete(id);
      }
    }
    let alive = true;
    for (const t of audible) {
      if (map.has(t.id)) continue;
      void recorderStreamUrl(t.file_path)
        .then((url) => {
          if (!alive || map.has(t.id) || videoRef.current !== v) return;
          const el = new Audio();
          el.preload = 'auto';
          el.preservesPitch = true;
          el.src = url;
          const voice: Voice = { el, offsetMs: t.offset_ms, follower: null as unknown as VideoFollower };
          el.volume = Math.min(1, t.gain * levelRef.current.volume);
          el.muted = levelRef.current.muted;
          voice.follower = followVideo(v, el, () => voice.offsetMs / 1000);
          map.set(t.id, voice);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
    // `audible` is captured through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, key, videoRef]);

  // Levels + offsets in place.
  useEffect(() => {
    for (const t of tracks) {
      const voice = voices.current.get(t.id);
      if (!voice) continue;
      voice.el.volume = Math.min(1, Math.max(0, t.gain * volume));
      voice.el.muted = muted;
      if (voice.offsetMs !== t.offset_ms) {
        voice.offsetMs = t.offset_ms;
        voice.follower.resync();
      }
    }
  }, [tracks, volume, muted]);

  // Player closed / another take: drop every element.
  useEffect(
    () => () => {
      for (const voice of voices.current.values()) voice.follower.dispose();
      voices.current.clear();
    },
    [],
  );
};
