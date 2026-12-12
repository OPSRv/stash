import type { Playhead } from './playhead';

/** What the leading media element says about the timeline clock. */
export type LeadReading =
  /** Playing inside a clip: the timeline position it shows (s). */
  | { kind: 'clock'; t: number }
  /** Inside a clip but not playing yet (seeking / buffering): hold the clock. */
  | { kind: 'stall' }
  /** In a gap (or no element): the clock runs on its own. */
  | null;

/** `running` — the clock advances; `stalled` — playing, but the clock holds
 *  until the picture plays; `reverse` — the reverse shuttle: the clock runs
 *  backwards, sound is silent, pictures follow by throttled seeks; `paused`. */
export type TransportMode = 'running' | 'stalled' | 'reverse' | 'paused';

/** Reverse shuttle speeds (J, J again …). */
export const REVERSE_STEPS = [1, 2, 4];

/** Something that follows the clock (the preview engine). */
export type TransportClient = {
  /** Called every animation frame while playing and once after every seek /
   *  play / pause. `jump` = a seek, not continuous motion. */
  update: (t: number, mode: TransportMode, rate: number, jump: boolean) => void;
  /** The leading element's reading (the <video>); see [`LeadReading`]. */
  lead: () => LeadReading;
};

/** A stalled leader is given up after this long (s): the clock runs on. */
const STALL_GIVE_UP_SEC = 1.5;
/** A leader reading this far from the free-running clock is a jump (s). */
const LEAD_JUMP_SEC = 0.25;

/**
 * The take editor's transport: the timeline clock (seconds on the edit, not
 * on any one file). While the picture plays inside a clip the clock IS the
 * <video> (its frames and the take's audio stay locked, as in Phase 1); in a
 * gap it free-runs on `performance.now()`; when the picture enters a clip
 * that needs a seek, the clock holds until the element plays again, so the
 * picture never lags the sound. Followers (`TransportClient`) map the clock
 * onto their clips every frame. Updates the shared `Playhead` without React.
 */
export class Transport {
  readonly playhead: Playhead;
  private playing = false;
  private rate = 1;
  /** Reverse shuttle speed (0 = playing forward). */
  private reverse = 0;
  private anchorT = 0;
  private anchorPerf = 0;
  private stallSince: number | null = null;
  private raf = 0;
  private client: TransportClient | null = null;
  private endSec = 0;
  private loop = false;
  private region: { start: number; end: number } | null = null;
  private readonly listeners = new Set<(playing: boolean) => void>();

  constructor(playhead: Playhead) {
    this.playhead = playhead;
    this.anchorT = playhead.get();
  }

  // ---- configuration ----

  attach(client: TransportClient | null) {
    this.client = client;
    this.push(true);
  }

  /** Programme length (s). */
  setEnd(sec: number) {
    this.endSec = Math.max(0, sec);
    if (!this.playing && this.anchorT > this.endSec) this.seek(this.endSec);
  }

  setLoop(loop: boolean, region: { start: number; end: number } | null) {
    this.loop = loop;
    this.region = region;
  }

  setRate(rate: number) {
    if (rate === this.rate || !(rate > 0)) return;
    this.reanchor();
    this.rate = rate;
    this.push(false);
  }

  getRate() {
    return this.rate;
  }

  // ---- control ----

  isPlaying() {
    return this.playing;
  }

  subscribe(fn: (playing: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  now(): number {
    const speed = this.reverse ? -this.reverse : this.rate;
    return this.playing ? Math.max(0, this.anchorT + ((performance.now() - this.anchorPerf) / 1000) * speed) : this.anchorT;
  }

  /** The reverse shuttle's speed (0 = not reversing). */
  reverseSpeed() {
    return this.playing ? this.reverse : 0;
  }

  mode(): TransportMode {
    if (!this.playing) return 'paused';
    return this.reverse ? 'reverse' : 'running';
  }

  /** J: run the clock backwards at 1×, again → 2× → 4×. Sound stays silent;
   *  pictures follow by throttled seeks. Stops at 0 (or wraps a loop
   *  region). Returns the new speed (0 = already at the start). */
  shuttleBack(): number {
    const idx = REVERSE_STEPS.indexOf(this.reverseSpeed());
    const next = REVERSE_STEPS[Math.min(REVERSE_STEPS.length - 1, idx + 1)];
    if (this.playing) {
      this.reanchor();
      this.reverse = next;
      this.push(true);
      return next;
    }
    if (this.anchorT <= 1e-3) return 0;
    this.reverse = next;
    this.playing = true;
    this.anchorPerf = performance.now();
    this.stallSince = null;
    this.listeners.forEach((fn) => fn(true));
    this.push(true);
    this.loopFrame();
    return next;
  }

  play() {
    if (this.playing && this.reverse) {
      // L / Space while reversing: forward from here.
      this.reanchor();
      this.reverse = 0;
      this.push(true);
      return;
    }
    if (this.playing) return;
    if (this.endSec > 0 && this.anchorT >= this.endSec - 1e-3) this.anchorT = 0;
    const r = this.region;
    if (this.loop && r && (this.anchorT >= r.end || this.anchorT < r.start)) this.anchorT = r.start;
    this.playing = true;
    this.anchorPerf = performance.now();
    this.stallSince = null;
    this.listeners.forEach((fn) => fn(true));
    this.push(true);
    this.loopFrame();
  }

  pause() {
    if (!this.playing) return;
    this.anchorT = this.now();
    this.playing = false;
    this.reverse = 0;
    cancelAnimationFrame(this.raf);
    this.listeners.forEach((fn) => fn(false));
    this.playhead.set(this.anchorT);
    this.push(true);
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(t: number) {
    const max = this.endSec > 0 ? this.endSec : Infinity;
    this.anchorT = Math.min(max, Math.max(0, t));
    this.anchorPerf = performance.now();
    this.stallSince = null;
    this.playhead.set(this.anchorT);
    this.push(true);
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.playing = false;
    this.reverse = 0;
    this.client = null;
    this.listeners.clear();
  }

  // ---- internals ----

  private reanchor() {
    this.anchorT = this.now();
    this.anchorPerf = performance.now();
  }

  /** Tell the follower where we are (a seek / play / pause). */
  private push(jump: boolean) {
    this.client?.update(this.anchorT, this.mode(), this.reverse || this.rate, jump);
  }

  private loopFrame = () => {
    cancelAnimationFrame(this.raf);
    const step = () => {
      if (!this.playing) return;
      this.tick();
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  };

  /** One reverse-shuttle frame: no leader (media can't play backwards). */
  private tickReverse() {
    const prev = this.playhead.get();
    const t = this.now();
    const r = this.region;
    if (this.loop && r && prev >= r.start && t <= r.start) {
      this.seek(r.end);
      return;
    }
    if (t <= 0) {
      this.anchorT = 0;
      this.playhead.set(0);
      this.pause();
      return;
    }
    this.playhead.set(t);
    this.client?.update(t, 'reverse', this.reverse, false);
  }

  private tick() {
    if (this.reverse) {
      this.tickReverse();
      return;
    }
    const nowPerf = performance.now();
    let t = this.now();
    let mode: TransportMode = 'running';
    const lead = this.client?.lead() ?? null;
    if (lead?.kind === 'clock' && Math.abs(lead.t - t) < LEAD_JUMP_SEC) {
      // The picture is the clock while it plays.
      t = lead.t;
      this.anchorT = t;
      this.anchorPerf = nowPerf;
      this.stallSince = null;
    } else if (lead?.kind === 'stall') {
      this.stallSince ??= nowPerf;
      if ((nowPerf - this.stallSince) / 1000 < STALL_GIVE_UP_SEC) {
        // Hold the clock until the picture plays.
        this.anchorPerf = nowPerf;
        t = this.anchorT;
        mode = 'stalled';
      }
    } else {
      this.stallSince = null;
    }
    // Region loop / programme end.
    const r = this.region;
    if (this.loop && r && t >= r.end) {
      this.seek(r.start);
      return;
    }
    if (this.endSec > 0 && t >= this.endSec) {
      if (this.loop && !r) {
        this.seek(0);
        return;
      }
      this.anchorT = this.endSec;
      this.playhead.set(this.endSec);
      this.pause();
      return;
    }
    this.playhead.set(t);
    this.client?.update(t, mode, this.rate, false);
  }
}
