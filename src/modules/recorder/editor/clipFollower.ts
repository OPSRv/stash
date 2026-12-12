import type { LeadReading, TransportMode } from './transport';
import type { Clip } from './timeline.types';

/** Drift beyond this re-seeks a following element while it plays (s). */
const DRIFT_SEC = 0.04;
/** Look this far ahead for a discontinuous boundary to dip at (ms). */
const LOOKAHEAD_MS = 80;
/** Click-free gain ramp at cuts / gaps (s). */
const RAMP_SEC = 0.005;
/** Reverse shuttle: a picture is re-seeked at most this often (ms)… */
const SCRUB_MS = 80;
/** …and only once its previous seek showed a frame (or after this, ms). */
const SCRUB_GIVE_UP_MS = 300;

type FrameCallbackVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

const len = (c: Clip) => Math.max(0, c.src_out_ms - c.src_in_ms);
const end = (c: Clip) => c.at_ms + len(c);
const sameSource = (a: Clip, b: Clip) => a.source.kind === b.source.kind && a.source.id === b.source.id;

/** `b` continues `a` without a jump in the source (two halves of a plain split). */
export const continues = (a: Clip, b: Clip): boolean =>
  sameSource(a, b) && end(a) === b.at_ms && a.src_out_ms === b.src_in_ms;

/** A clip's sound level: its linear gain and the clip whose fades shape it
 *  (the clip itself, or the A1 clip the picture's sound stands in for). */
export type ClipLevel = { gain: number; fades: Clip };

/** Linear envelope of `l` at timeline ms `u`: gain × fade-in ramp × fade-out
 *  ramp (the render's `afade` default curve, `tri`, is linear too). */
export const envelopeAt = (l: ClipLevel, u: number): number => {
  const f = l.fades;
  const e = end(f);
  const fin = f.fade_in_ms > 0 ? Math.min(1, Math.max(0, (u - f.at_ms) / f.fade_in_ms)) : 1;
  const fout = f.fade_out_ms > 0 ? Math.min(1, Math.max(0, (e - u) / f.fade_out_ms)) : 1;
  return l.gain * fin * fout;
};

export type FollowerOpts = {
  el: HTMLMediaElement;
  /** Graph mode: the context and the gain node this element's sound runs
   *  through (its clip level and fades; 0 in gaps, dipped at cuts). */
  ctx: AudioContext | null;
  out: GainNode | null;
  /** Clip level + fades (gain 0 = this element's sound isn't used). */
  levelOf: (c: Clip) => ClipLevel;
  /** A picture: how bright the current clip's frame is (its own linear
   *  fades from / to black; 1 = untouched). */
  onVisual?: (brightness: number) => void;
  /** Direct mode only: track × master × monitor multiplier. */
  base: () => number;
  /** The picture's gap state changed (black frame). */
  onGap?: (gap: boolean) => void;
  /** The transport right now — where a fresh / re-pointed element starts. */
  clock: () => { t: number; mode: TransportMode; rate: number };
};

/**
 * Plays one media element along a list of clips of ONE source on the
 * timeline: the clip under the clock sets the element's position
 * (`src_in + (t − at)`), a gap pauses it (silent / black), a discontinuous
 * boundary is dipped with a 5 ms ramp exactly on the cut (scheduled ahead on
 * the audio clock) and re-seeked, while two halves of a plain split play
 * straight through without a seek. Also reads the leading element's position
 * back as the timeline clock (`reading`).
 */
export class ClipFollower {
  private readonly o: FollowerOpts;
  private clips: Clip[] = [];
  private shiftSec = 0;
  private cur: Clip | null = null;
  private gap: boolean | null = null;
  private dipped = false;
  private dipTimer: number | null = null;
  private playPending = false;
  /** What the gain node's automation was last scheduled for (graph mode). */
  private scheduled: string | null = null;
  private visual = 1;
  /** Reverse shuttle: when the last scrub seek went out, and whether it is
   *  still on its way to the screen. */
  private scrubAt = 0;
  private scrubBusy = false;
  private readonly onMeta = () => {
    this.cur = null;
    const k = this.o.clock();
    this.update(k.t, k.mode, k.rate, true);
  };

  constructor(o: FollowerOpts) {
    this.o = o;
    o.el.preservesPitch = true;
    o.el.addEventListener('loadedmetadata', this.onMeta);
  }

  get element() {
    return this.o.el;
  }

  /** The clips this element plays (time-sorted, one source) and a shift
   *  (> 0 = the sound lands that much later — the A/V-offset preview). */
  setClips(clips: Clip[], shiftSec = 0) {
    const shiftChanged = shiftSec !== this.shiftSec;
    this.clips = clips;
    this.shiftSec = shiftSec;
    // Keep playing through an edit elsewhere: the same mapping needs no seek.
    const c = this.cur;
    this.cur = c && !shiftChanged ? (clips.find((x) => x.at_ms === c.at_ms && x.src_in_ms === c.src_in_ms && sameSource(x, c)) ?? null) : null;
    const k = this.o.clock();
    this.update(k.t, k.mode, k.rate, this.cur === null);
  }

  /** Re-apply the current level (mixer / clip level change). */
  refreshLevel() {
    this.scheduled = null;
    if (!this.cur || this.dipped) return;
    const k = this.o.clock();
    this.level(this.cur, k.t, k.rate, k.mode === 'running', true);
  }

  private clipAt(ms: number): Clip | null {
    for (const c of this.clips) {
      if (ms < c.at_ms) return null;
      if (ms < end(c)) return c;
    }
    return null;
  }

  private target(c: Clip, t: number): number {
    return (c.src_in_ms + (t * 1000 - c.at_ms)) / 1000 - this.shiftSec;
  }

  /** Silence (gaps, the dip at a cut). */
  private silence(ramp: boolean) {
    this.scheduled = null;
    const { ctx, out, el } = this.o;
    if (ctx && out) {
      const now = ctx.currentTime;
      out.gain.cancelScheduledValues(now);
      if (ramp) out.gain.setTargetAtTime(0, now, RAMP_SEC / 3);
      else out.gain.setValueAtTime(0, now);
      return;
    }
    el.volume = 0;
    el.muted = true;
  }

  /** Clip `c`'s level at clock `t` — with its fades: in graph mode the
   *  envelope is scheduled on the audio clock once (linear ramps between its
   *  breakpoints) and only rescheduled when the clip, its level / fades, the
   *  rate or the run state change; in direct mode the element volume is set
   *  every frame. */
  private level(c: Clip, t: number, rate: number, running: boolean, ramp: boolean) {
    const l = this.o.levelOf(c);
    const u = t * 1000;
    this.setVisual(c, u);
    const { ctx, out, el } = this.o;
    if (!(ctx && out)) {
      const v = Math.min(1, Math.max(0, envelopeAt(l, u) * this.o.base()));
      el.volume = v;
      el.muted = v <= 0;
      return;
    }
    const f = l.fades;
    const key = `${f.id}|${f.at_ms}|${len(f)}|${l.gain}|${f.fade_in_ms}|${f.fade_out_ms}|${rate}|${running}`;
    if (this.scheduled === key) return;
    this.scheduled = key;
    const g = out.gain;
    const now = ctx.currentTime;
    g.cancelScheduledValues(now);
    const lead = ramp ? RAMP_SEC : 0;
    const at = (ms: number) => now + Math.max(0, ms - u) / 1000 / Math.max(rate, 1e-3);
    if (ramp) {
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(envelopeAt(l, u + lead * 1000 * rate), now + lead);
    } else g.setValueAtTime(envelopeAt(l, u), now);
    if (!running) return;
    // Breakpoints of the piecewise-linear envelope still ahead.
    const e = end(f);
    const points: number[] = [];
    if (f.fade_in_ms > 0) points.push(f.at_ms + f.fade_in_ms);
    if (f.fade_out_ms > 0) points.push(e - f.fade_out_ms, e);
    for (const p of points) if (p > u + lead * 1000 * rate) g.linearRampToValueAtTime(envelopeAt(l, p), at(p));
  }

  /** A picture's brightness from its own fades (only reported on change). */
  private setVisual(c: Clip, u: number) {
    if (!this.o.onVisual) return;
    const b = c.fade_in_ms > 0 || c.fade_out_ms > 0 ? envelopeAt({ gain: 1, fades: c }, u) : 1;
    if (Math.abs(b - this.visual) < 0.004) return;
    this.visual = b;
    this.o.onVisual(b);
  }
  private setGap(gap: boolean) {
    if (this.gap === gap) return;
    this.gap = gap;
    this.o.onGap?.(gap);
  }

  private clearDipTimer() {
    if (this.dipTimer !== null) window.clearTimeout(this.dipTimer);
    this.dipTimer = null;
  }

  private seekTo(target: number) {
    const el = this.o.el;
    if (Number.isFinite(target) && Math.abs(el.currentTime - target) > 1e-4) el.currentTime = target;
  }

  /** Follow the clock. */
  update(t: number, mode: TransportMode, rate: number, jump: boolean) {
    const { el } = this.o;
    if (jump) {
      this.clearDipTimer();
      this.dipped = false;
      this.scheduled = null;
    }
    const c = this.clipAt(t * 1000);
    const target = c ? this.target(c, t) : -1;
    const past = c !== null && Number.isFinite(el.duration) && target >= el.duration;
    if (!c || target < 0 || past) {
      // A gap: silent and still (black for the picture).
      this.setGap(true);
      this.clearDipTimer();
      this.dipped = false;
      if (!el.paused) el.pause();
      this.silence(true);
      this.cur = null;
      return;
    }
    this.setGap(false);
    if (mode === 'reverse') {
      this.reverse(c, t, target, jump);
      return;
    }
    if (el.playbackRate !== rate) el.playbackRate = rate;
    const entering = this.cur !== c;
    const smooth = !jump && entering && this.cur !== null && continues(this.cur, c);
    if (mode === 'paused') {
      if (!el.paused) el.pause();
      this.seekTo(target);
      this.cur = c;
      this.dipped = false;
      this.level(c, t, rate, false, false);
      return;
    }
    if (entering && !smooth) {
      // A cut: dip (already scheduled on the cut when it was seen coming),
      // re-seek, ramp back up once the element plays.
      if (!this.dipped) this.silence(true);
      this.dipped = true;
      this.seekTo(target);
    } else if (jump || (mode === 'running' && Math.abs(el.currentTime - target) > DRIFT_SEC && !this.isLeaderLike())) {
      this.seekTo(target);
    }
    this.cur = c;
    if (mode === 'stalled' && !this.isLeaderLike()) {
      // Wait for the picture.
      if (!el.paused) el.pause();
      return;
    }
    if (el.paused && !this.playPending) {
      this.playPending = true;
      void el
        .play()
        .catch(() => {})
        .finally(() => {
          this.playPending = false;
        });
    }
    if (this.dipped && !el.seeking && !el.paused) {
      this.dipped = false;
      this.scheduled = null;
      this.level(c, t, rate, mode === 'running', true);
    } else if (!this.dipped) {
      this.level(c, t, rate, mode === 'running', true);
    } else this.setVisual(c, t * 1000);
    if (mode === 'running') this.lookAhead(t, rate, c);
  }

  /** Reverse shuttle: media can't play backwards here (WKWebView has no
   *  negative `playbackRate`), so the element stays paused and silent and a
   *  PICTURE is seeked along the clock — throttled to one seek per
   *  [`SCRUB_MS`], each only after the previous one reached the screen. */
  private reverse(c: Clip, t: number, target: number, jump: boolean) {
    const { el } = this.o;
    if (!el.paused) el.pause();
    if (this.scheduled !== '#reverse') {
      this.clearDipTimer();
      this.silence(true);
      this.scheduled = '#reverse';
    }
    this.cur = c;
    this.dipped = false;
    this.setVisual(c, t * 1000);
    if (!(el instanceof HTMLVideoElement)) return;
    const now = performance.now();
    if (!jump && (now - this.scrubAt < SCRUB_MS || (this.scrubBusy && now - this.scrubAt < SCRUB_GIVE_UP_MS))) return;
    if (Math.abs(el.currentTime - target) < 1e-3) return;
    this.scrubAt = now;
    this.scrubBusy = true;
    const done = () => {
      this.scrubBusy = false;
    };
    const v = el as FrameCallbackVideo;
    if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(done);
    else el.addEventListener('seeked', done, { once: true });
    this.seekTo(target);
  }

  /** Followers that lead the clock never drift-correct themselves. */
  private leaderLike = false;
  markLeader(on: boolean) {
    this.leaderLike = on;
  }
  private isLeaderLike() {
    return this.leaderLike;
  }

  /** A discontinuous boundary within the lookahead: dip exactly on it. */
  private lookAhead(t: number, rate: number, c: Clip) {
    if (this.dipTimer !== null || this.dipped) return;
    const edge = end(c);
    const dtMs = (edge - t * 1000) / Math.max(rate, 1e-3);
    if (dtMs > LOOKAHEAD_MS || dtMs < 0) return;
    const next = this.clipAt(edge);
    if (next && continues(c, next)) return;
    const { ctx, out, el } = this.o;
    const l = this.o.levelOf(c);
    // A fade-out already lands on silence at the cut.
    if (ctx && out && l.fades.fade_out_ms <= 0) {
      const when = ctx.currentTime + dtMs / 1000;
      const from = Math.max(ctx.currentTime, when - RAMP_SEC);
      // Keep the envelope scheduled before the dip.
      out.gain.cancelScheduledValues(from);
      out.gain.setValueAtTime(envelopeAt(l, edge - RAMP_SEC * 1000 * rate), from);
      out.gain.linearRampToValueAtTime(0, when);
    }
    this.dipTimer = window.setTimeout(() => {
      this.dipTimer = null;
      if (!ctx) el.muted = true;
      this.dipped = true;
    }, dtMs);
  }

  /** The leading element's view of the clock. */
  reading(): LeadReading {
    const c = this.cur;
    const { el } = this.o;
    if (!c || this.gap) return null;
    if (el.seeking || el.paused || el.readyState < 3) return { kind: 'stall' };
    return { kind: 'clock', t: (c.at_ms + (el.currentTime + this.shiftSec) * 1000 - c.src_in_ms) / 1000 };
  }

  dispose() {
    this.clearDipTimer();
    this.o.el.removeEventListener('loadedmetadata', this.onMeta);
  }
}
