/** Keep a hidden media element playing in step with a <video>: held at
 *  `video.currentTime − delay`, following play / pause / seek / rate, with
 *  drift beyond 40 ms corrected every 250 ms. Shared by the A/V-offset
 *  preview and the backing lanes of the take player. */

const DRIFT_SEC = 0.04;
const RESYNC_MS = 250;

export type VideoFollower = {
  /** Re-align right now (the delay changed). */
  resync: () => void;
  dispose: () => void;
};

/** `delaySec()` is read on every sync: > 0 = the element's t = 0 sits that
 *  far into the video. Before it the element is parked at 0 and started on
 *  time by a timer; past its end it simply stays paused. */
export const followVideo = (
  v: HTMLVideoElement,
  a: HTMLMediaElement,
  delaySec: () => number,
): VideoFollower => {
  let startTimer: number | null = null;
  const clearStart = () => {
    if (startTimer !== null) window.clearTimeout(startTimer);
    startTimer = null;
  };
  const sync = (force: boolean) => {
    const target = v.currentTime - delaySec();
    if (v.paused || v.ended) {
      clearStart();
      if (!a.paused) a.pause();
      if (force) a.currentTime = Math.max(0, target);
      return;
    }
    if (target < 0) {
      // Starts later than the picture: hold at 0 and start it the moment the
      // video reaches the delay (the interval is too coarse).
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
    if (Number.isFinite(a.duration) && target >= a.duration) {
      if (!a.paused) a.pause();
      return;
    }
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
  a.playbackRate = v.playbackRate;
  v.addEventListener('play', forceSync);
  v.addEventListener('playing', forceSync);
  v.addEventListener('seeked', forceSync);
  v.addEventListener('pause', onPause);
  v.addEventListener('ended', onPause);
  v.addEventListener('waiting', onPause);
  v.addEventListener('ratechange', onRate);
  sync(true);
  const iv = window.setInterval(() => sync(false), RESYNC_MS);
  return {
    resync: forceSync,
    dispose: () => {
      window.clearInterval(iv);
      clearStart();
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
    },
  };
};
