import { anySoloOf, effectiveGain } from '../../../shared/audio/mixPolicy';
import { ClipFollower, type ClipLevel } from './clipFollower';
import type { LeadReading, Transport, TransportMode } from './transport';
import {
  AUDIO_TRACK,
  dbToLinear,
  sourceKey,
  VIDEO_TRACK,
  type Clip,
  type Timeline,
  type Track,
} from './timeline.types';

/** `graph` — every source runs through Web Audio (fader, pan, mute / solo,
 *  meters), exactly the render's graph. `direct` — fallback when the stream
 *  can't be routed into Web Audio (CORS refused by the web view): element
 *  volumes only, no pan, no meters. */
export type EngineMode = 'graph' | 'direct';

/** Meter keys besides track ids. */
export const MASTER_L = 'master:l';
export const MASTER_R = 'master:r';

/** Time constant of gain changes (s) — no zipper noise on fader drags. */
const RAMP = 0.012;
const METER_FFT = 1024;

type Strip = {
  /** Stereo up-mix point: mono sources reach the panner on both sides at
   *  unity (what the render's `pan=stereo|FL=FL+FC|…` does), so a centred
   *  StereoPanner passes them untouched. */
  input: GainNode;
  /** The track's DRY sound (its clips) into `input` — ramped out when its
   *  frozen insert-chain render takes over. */
  dry: GainNode;
  fader: GainNode;
  panner: StereoPannerNode;
  analyser: AnalyserNode;
};

/** A hidden element playing one source's clips on one audio track. */
type Voice = {
  trackId: string;
  url: string;
  el: HTMLAudioElement;
  follower: ClipFollower;
  /** Graph mode only. */
  source: MediaElementAudioSourceNode | null;
  level: GainNode | null;
  /** A frozen insert-chain render (else the track's dry clips): reaches the
   *  strip through `blend`, faded in once it can play. */
  wet: boolean;
  blend: GainNode | null;
  clips: Clip[];
};

/** A track's insert chain bounced to a file (`track_fx.rs`): plays from
 *  t = 0 instead of the track's clips. */
export type FrozenTrack = { url: string; lenMs: number };

/** The frozen file as one clip from t = 0 (its tail may outrun the take). */
const frozenClip = (trackId: string, lenMs: number): Clip => ({
  id: `${trackId}:fx`,
  source: { kind: 'media', id: `fx:${trackId}` },
  stream: 'audio',
  src_in_ms: 0,
  src_out_ms: lenMs > 0 ? lenMs : 86_400_000,
  at_ms: 0,
  gain_db: 0,
  fade_in_ms: 0,
  fade_out_ms: 0,
});

/** Swap a wet render in this long after it can play (s) — the dry voices
 *  ramp out meanwhile, then they are dropped. */
const SWAP_SEC = 0.06;

/** A muted element showing one source's picture clips on one video track
 *  (every picture the take's own <video> doesn't play). */
type Layer = { url: string; el: HTMLVideoElement; follower: ClipFollower };

/** Picture callbacks of the editor's stage. */
export type PictureHooks = {
  /** The take's picture entered / left a gap (hide it — black or the
   *  tracks below show through). */
  onGap: (gap: boolean) => void;
  /** The take's picture brightness (its clip's fades from / to black). */
  onFade: (brightness: number) => void;
};

/** `createMediaElementSource` works once per element — a remounted engine on
 *  the same <video> must reuse the node. */
const elementSources = new WeakMap<HTMLMediaElement, { ctx: AudioContext; node: MediaElementAudioSourceNode }>();

const sourceOf = (ctx: AudioContext, el: HTMLMediaElement): MediaElementAudioSourceNode => {
  const hit = elementSources.get(el);
  if (hit && hit.ctx === ctx) return hit.node;
  const node = ctx.createMediaElementSource(el);
  elementSources.set(el, { ctx, node });
  return node;
};

const setGain = (ctx: AudioContext, g: AudioParam, v: number) => {
  const now = ctx.currentTime;
  g.cancelScheduledValues(now);
  g.setTargetAtTime(v, now, RAMP);
};

const peakOf = (a: AnalyserNode, buf: Float32Array<ArrayBuffer>): number => {
  a.getFloatTimeDomainData(buf);
  let m = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = Math.abs(buf[i]);
    if (v > m) m = v;
  }
  return m;
};

const sameSpans = (a: Clip[], b: Clip[]) =>
  a.length === b.length &&
  a.every((c, i) => c.at_ms === b[i].at_ms && c.src_in_ms === b[i].src_in_ms && c.src_out_ms === b[i].src_out_ms);

const clipLevel = (c: Clip): ClipLevel => ({ gain: dbToLinear(c.gain_db), fades: c });
const silent = (c: Clip): ClipLevel => ({ gain: 0, fades: c });
/** CSS filter dimming a picture to `b` (1 = none). */
export const pictureFilter = (b: number) => (b >= 0.999 ? '' : `brightness(${b.toFixed(3)})`);

/** Stream URLs by source key (`take`, `reference`, `backing:<id>`). */
export type SourceUrls = Record<string, string | null>;

/**
 * The take editor's live mix, following the edit. The take's own <video>
 * (it plays audio-only takes too) is the PICTURE: it plays V1's clips (A1's
 * on an audio take) and leads the transport clock while inside one. Every
 * other (track, source) pair with clips gets a hidden media element playing
 * its clips (`ClipFollower`) — media elements rather than decoded buffers so
 * 0.5× / 0.75× keep their pitch and nothing decodes a whole take.
 *
 * A1 rides the <video>'s own sound (perfect lip-sync, one decode) while its
 * clips line up with V1's exactly and no A/V offset is being previewed;
 * otherwise (A1 unlinked and moved, a pending offset) the <video> is gated
 * silent and A1 plays from its own element.
 *
 * Pictures stack like the render composites them: the first video track is
 * on top and wins where it has a clip; each other (video track, source)
 * pair gets a muted <video> layer in the stage's picture host, ordered by
 * track, letterboxed on black; fades dim a picture to black.
 *
 * ```text
 * source ─ clip level × fades ─ input (stereo up-mix) ─ fader (gain × mute/solo) ─ pan ─┬─ master ─ monitor ─ out
 *                                                                               └─ meter
 * ```
 *
 * A track whose insert chain is frozen (`setFrozen`) plays its render from
 * t = 0 instead of its clips, into the same strip (the mixer stays post-FX);
 * a new render is crossfaded in once it can play, the previous sound
 * keeps going until then.
 *
 * Mute / solo follow `shared/audio/mixPolicy` (solo overrides mute), the
 * same rule the render applies — what you hear is what renders. Preview-only:
 * the monitor level / mute of the transport (never rendered), no limiter.
 */
export class PreviewEngine {
  readonly mode: EngineMode;
  private readonly ctx: AudioContext | null;
  private readonly transport: Transport;
  private master: GainNode | null = null;
  private monitor: GainNode | null = null;
  private masterMeters: [AnalyserNode, AnalyserNode] | null = null;
  private splitter: ChannelSplitterNode | null = null;
  private videoSource: MediaElementAudioSourceNode | null = null;
  /** The <video>'s sound into A1's strip: its clip level while A1 rides it,
   *  0 otherwise. */
  private videoGate: GainNode | null = null;
  private readonly picture: ClipFollower;
  /** A1 plays from the <video> itself. */
  private riding = true;
  private pictureTrack: Track | null = null;
  private readonly strips = new Map<string, Strip>();
  /** Keyed `<track id>|<source key>`. */
  private readonly voices = new Map<string, Voice>();
  private readonly buf = new Float32Array(METER_FFT);
  private doc: Timeline | null = null;
  private urls: SourceUrls = {};
  private deltaSec = 0;
  private monitorLevel = 1;
  private monitorMuted = false;
  private disposed = false;
  private readonly hooks: PictureHooks;
  private readonly video: HTMLMediaElement;
  private host: HTMLElement | null = null;
  /** Keyed `<track id>|<source key>`. */
  private readonly layers = new Map<string, Layer>();
  /** Frozen insert-chain renders by track id. */
  private frozen: Record<string, FrozenTrack> = {};
  /** Track id → the wet voice that is audible (a new render plays only once
   *  it can — the previous sound keeps going until then). */
  private readonly liveWet = new Map<string, string>();

  constructor(video: HTMLMediaElement, ctx: AudioContext | null, transport: Transport, hooks: PictureHooks) {
    this.ctx = ctx;
    this.transport = transport;
    this.hooks = hooks;
    this.video = video;
    this.mode = ctx ? 'graph' : 'direct';
    if (ctx) {
      this.master = ctx.createGain();
      this.monitor = ctx.createGain();
      this.splitter = ctx.createChannelSplitter(2);
      const l = ctx.createAnalyser();
      const r = ctx.createAnalyser();
      l.fftSize = METER_FFT;
      r.fftSize = METER_FFT;
      this.masterMeters = [l, r];
      this.master.connect(this.monitor);
      this.monitor.connect(ctx.destination);
      this.master.connect(this.splitter);
      this.splitter.connect(l, 0);
      this.splitter.connect(r, 1);
      this.videoSource = sourceOf(ctx, video);
      this.videoGate = ctx.createGain();
      this.videoGate.gain.value = 0;
      this.videoSource.connect(this.videoGate);
      // The element's own volume stays at unity — levels live in the graph.
      video.volume = 1;
      video.muted = false;
    }
    this.picture = new ClipFollower({
      el: video,
      ctx,
      out: this.videoGate,
      levelOf: (c) => (this.riding ? this.a1LevelAt(c) : silent(c)),
      base: () => this.directLevel(this.a1Track()),
      onGap: (gap) => this.hooks.onGap(gap),
      onVisual: (b) => {
        if (this.pictureTrack?.kind === 'video') this.hooks.onFade(b);
      },
      clock: this.clock,
    });
    this.picture.markLeader(true);
    transport.attach({
      update: (t, mode, rate, jump) => this.update(t, mode, rate, jump),
      lead: () => this.lead(),
    });
  }

  /** Mixer + edit state and where each source streams from (`null` = not
   *  resolved yet). Cheap: only touches what changed. */
  setDoc(doc: Timeline, urls: SourceUrls) {
    if (this.disposed) return;
    this.doc = doc;
    this.urls = urls;
    this.sync();
  }

  /** Tracks whose insert chain is frozen: they play that file (from t = 0)
   *  instead of their clips, through the same fader / pan / meter. A new
   *  file is swapped in with a short crossfade once it can play. */
  setFrozen(frozen: Record<string, FrozenTrack>) {
    if (this.disposed) return;
    this.frozen = frozen;
    this.sync();
  }

  /** Where the extra picture layers live (an element over the take's
   *  <video>, same stacking context). */
  setPictureHost(host: HTMLElement | null) {
    if (this.disposed || host === this.host) return;
    for (const key of [...this.layers.keys()]) this.dropLayer(key);
    this.host = host;
    this.sync();
  }

  /** A/V-offset preview: > 0 = the take's audio lands that much later. */
  setDelta(deltaSec: number) {
    if (this.disposed) return;
    this.deltaSec = deltaSec;
    this.sync();
  }

  /** Transport monitor level / mute — preview only, never rendered. */
  setMonitor(level: number, muted: boolean) {
    if (this.disposed) return;
    this.monitorLevel = level;
    this.monitorMuted = muted;
    if (this.ctx && this.monitor) setGain(this.ctx, this.monitor.gain, muted ? 0 : level);
    else this.refreshDirect();
  }

  /** Peak (linear, 0..) per track id + `MASTER_L` / `MASTER_R`, since the
   *  last call. Empty in direct mode. */
  readMeters(out: Map<string, number>) {
    out.clear();
    if (this.disposed || !this.masterMeters) return;
    for (const [id, s] of this.strips) out.set(id, peakOf(s.analyser, this.buf));
    out.set(MASTER_L, peakOf(this.masterMeters[0], this.buf));
    out.set(MASTER_R, peakOf(this.masterMeters[1], this.buf));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.transport.attach(null);
    this.picture.dispose();
    for (const key of [...this.voices.keys()]) this.dropVoice(key, false);
    for (const key of [...this.layers.keys()]) this.dropLayer(key);
    for (const s of this.strips.values()) this.dropStrip(s);
    this.strips.clear();
    for (const n of [this.videoGate, this.master, this.monitor, this.splitter, ...(this.masterMeters ?? [])]) {
      n?.disconnect();
    }
    // The element's source node outlives us (see `sourceOf`); unhook it so
    // the next engine starts clean.
    this.videoSource?.disconnect();
  }

  // ---- clock ----

  private readonly clock = () => ({
    t: this.transport.now(),
    mode: this.transport.mode(),
    rate: this.transport.reverseSpeed() || this.transport.getRate(),
  });

  private update(t: number, mode: TransportMode, rate: number, jump: boolean) {
    if (this.disposed) return;
    this.picture.update(t, mode, rate, jump);
    for (const v of this.voices.values()) v.follower.update(t, mode, rate, jump);
    for (const l of this.layers.values()) l.follower.update(t, mode, rate, jump);
  }

  private lead(): LeadReading {
    return this.pictureTrack ? this.picture.reading() : null;
  }

  // ---- levels ----

  private a1Track(): Track | null {
    return this.doc?.tracks.find((t) => t.id === AUDIO_TRACK) ?? null;
  }

  /** Level + fades of the A1 clip matching picture clip `c` (they line up
   *  while riding). */
  private a1LevelAt(c: Clip): ClipLevel {
    const a1 = this.a1Track();
    const hit = a1?.clips.find((x) => x.at_ms === c.at_ms && x.source.kind === 'take');
    return hit ? clipLevel(hit) : silent(c);
  }

  /** Direct mode: what a track's element volume is scaled by (fader ×
   *  mute/solo × master × monitor). */
  private directLevel(t: Track | null): number {
    const doc = this.doc;
    if (!doc || !t || this.ctx) return 1;
    const audio = doc.tracks.filter((x) => x.kind === 'audio');
    const master = doc.master.muted ? 0 : dbToLinear(doc.master.gain_db);
    const monitor = this.monitorMuted ? 0 : this.monitorLevel;
    return effectiveGain(t, anySoloOf(audio), dbToLinear(t.gain_db)) * master * monitor;
  }

  private refreshDirect() {
    this.picture.refreshLevel();
    for (const v of this.voices.values()) v.follower.refreshLevel();
  }

  // ---- structure ----

  private sync() {
    const doc = this.doc;
    if (!doc) return;
    const audio = doc.tracks.filter((t) => t.kind === 'audio');
    const solo = anySoloOf(audio);
    const ids = new Set(audio.map((t) => t.id));
    // A track that went stale (or lost its chain) plays dry again at once.
    for (const id of [...this.liveWet.keys()]) if (!this.frozen[id] || !ids.has(id)) this.liveWet.delete(id);

    // Strips (graph mode).
    if (this.ctx) {
      for (const [id, s] of this.strips) {
        if (!ids.has(id)) {
          this.dropStrip(s);
          this.strips.delete(id);
        }
      }
      for (const t of audio) {
        const s = this.strips.get(t.id) ?? this.addStrip(t.id);
        setGain(this.ctx, s.dry.gain, this.wetLive(t.id) ? 0 : 1);
        setGain(this.ctx, s.fader.gain, effectiveGain(t, solo, dbToLinear(t.gain_db)));
        s.panner.pan.setTargetAtTime(t.pan, this.ctx.currentTime, RAMP);
      }
      if (this.master) setGain(this.ctx, this.master.gain, doc.master.muted ? 0 : dbToLinear(doc.master.gain_db));
    }

    // The picture: V1 (video takes), A1 (audio takes).
    const v1 = doc.tracks.find((t) => t.id === VIDEO_TRACK && t.kind === 'video') ?? null;
    const a1 = this.a1Track();
    this.pictureTrack = v1 ?? a1;
    const takeClips = (t: Track | null) => (t ? t.clips.filter((c) => c.source.kind === 'take') : []);
    const pictureClips = takeClips(this.pictureTrack);
    const a1Take = takeClips(a1);
    // A frozen A1 plays its render: the picture's own sound is gated off.
    this.riding =
      a1 !== null && !this.wetLive(AUDIO_TRACK) && (v1 === null || (this.deltaSec === 0 && sameSpans(pictureClips, a1Take)));
    this.picture.setClips(pictureClips);

    // Hidden voices: every (audio track, source) with clips that can be
    // heard — A1's take clips only when they don't ride the <video>.
    const wanted = new Map<string, { t: Track; key: string; clips: Clip[]; shift: number; url?: string; wet?: boolean }>();
    for (const t of audio) {
      const audible = effectiveGain(t, solo, dbToLinear(t.gain_db)) > 0;
      if (!audible) continue;
      // Frozen: the render (+ the previous sound until it can play).
      const fz = this.frozen[t.id];
      if (fz) {
        const key = `${t.id}|#fx|${fz.url}`;
        wanted.set(key, { t, key, clips: [frozenClip(t.id, fz.lenMs)], shift: 0, url: fz.url, wet: true });
        const live = this.liveWet.get(t.id);
        const old = live && live !== key ? this.voices.get(live) : undefined;
        if (live === key) continue;
        if (old) {
          wanted.set(live as string, { t, key: live as string, clips: old.clips, shift: 0, url: old.url, wet: true });
          continue;
        }
      }
      const bySource = new Map<string, Clip[]>();
      for (const c of t.clips) {
        if (t.id === AUDIO_TRACK && this.riding && c.source.kind === 'take') continue;
        const k = sourceKey(c.source);
        bySource.set(k, [...(bySource.get(k) ?? []), c]);
      }
      for (const [k, clips] of bySource) {
        const shift = t.id === AUDIO_TRACK && k === 'take' ? this.deltaSec : 0;
        wanted.set(`${t.id}|${k}`, { t, key: k, clips, shift });
      }
    }
    for (const key of [...this.voices.keys()]) if (!wanted.has(key)) this.dropVoice(key, true);
    for (const [key, w] of wanted) {
      const url = w.url ?? this.urls[w.key] ?? null;
      if (!url) {
        this.dropVoice(key, true);
        continue;
      }
      const v = this.ensureVoice(key, w.t.id, url, w.wet === true);
      v.clips = w.clips;
      v.follower.setClips(w.clips, w.shift);
      if (v.wet && v.blend && this.ctx) setGain(this.ctx, v.blend.gain, this.liveWet.get(w.t.id) === key ? 1 : 0);
    }
    this.syncPictures(doc);
    this.refreshDirect();
  }

  /** Stack order + picture layers: the take's <video> sits at V1's place in
   *  the stack, every other (video track, source) pair gets a layer. */
  private syncPictures(doc: Timeline) {
    const video = doc.tracks.filter((t) => t.kind === 'video');
    const z = (t: Track) => String(video.length - video.indexOf(t));
    if (this.pictureTrack?.kind === 'video') this.video.style.zIndex = z(this.pictureTrack);
    const wanted = new Map<string, { t: Track; key: string; clips: Clip[] }>();
    if (this.host) {
      for (const t of video) {
        const bySource = new Map<string, Clip[]>();
        for (const c of t.clips) {
          if (t === this.pictureTrack && c.source.kind === 'take') continue;
          const k = sourceKey(c.source);
          bySource.set(k, [...(bySource.get(k) ?? []), c]);
        }
        for (const [k, clips] of bySource) wanted.set(`${t.id}|${k}`, { t, key: k, clips });
      }
    }
    for (const key of [...this.layers.keys()]) if (!wanted.has(key)) this.dropLayer(key);
    for (const [key, w] of wanted) {
      const url = this.urls[w.key] ?? null;
      if (!url) {
        this.dropLayer(key);
        continue;
      }
      const l = this.ensureLayer(key, url);
      l.el.style.zIndex = z(w.t);
      l.follower.setClips(w.clips);
    }
  }

  private ensureLayer(key: string, url: string): Layer {
    const hit = this.layers.get(key);
    if (hit && hit.url === url) return hit;
    if (hit) this.dropLayer(key);
    const el = document.createElement('video');
    el.className = 'take-picture-layer';
    el.muted = true;
    el.playsInline = true;
    el.preload = 'auto';
    el.style.visibility = 'hidden';
    el.src = url;
    this.host?.appendChild(el);
    const follower = new ClipFollower({
      el,
      ctx: null,
      out: null,
      levelOf: silent,
      base: () => 0,
      clock: this.clock,
      onGap: (gap) => {
        el.style.visibility = gap ? 'hidden' : '';
      },
      onVisual: (b) => {
        el.style.filter = pictureFilter(b);
      },
    });
    const l: Layer = { url, el, follower };
    this.layers.set(key, l);
    return l;
  }

  private dropLayer(key: string) {
    const l = this.layers.get(key);
    if (!l) return;
    this.layers.delete(key);
    l.follower.dispose();
    l.el.pause();
    l.el.removeAttribute('src');
    l.el.load();
    l.el.remove();
  }

  private addStrip(id: string): Strip {
    const ctx = this.ctx as AudioContext;
    const input = ctx.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers';
    const dry = ctx.createGain();
    dry.gain.value = this.wetLive(id) ? 0 : 1;
    dry.connect(input);
    const fader = ctx.createGain();
    const panner = ctx.createStereoPanner();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = METER_FFT;
    input.connect(fader);
    fader.connect(panner);
    panner.connect(analyser);
    if (this.master) panner.connect(this.master);
    if (id === AUDIO_TRACK && this.videoGate) this.videoGate.connect(dry);
    const s = { input, dry, fader, panner, analyser };
    this.strips.set(id, s);
    // Voices created before the strip existed.
    for (const v of this.voices.values()) if (v.trackId === id) this.plug(v, s);
    return s;
  }

  private dropStrip(s: Strip) {
    s.input.disconnect();
    s.dry.disconnect();
    s.fader.disconnect();
    s.panner.disconnect();
    s.analyser.disconnect();
  }

  /** A voice into its strip: dry clips through `dry`, a wet render through
   *  its own `blend`. */
  private plug(v: Voice, s: Strip) {
    if (v.wet) v.blend?.connect(s.input);
    else v.level?.connect(s.dry);
  }

  /** Whether `trackId` plays its frozen render right now. */
  private wetLive(trackId: string): boolean {
    return this.liveWet.has(trackId);
  }

  /** A wet voice can play: make it the track's sound (crossfade). */
  private onWetReady(key: string) {
    const v = this.voices.get(key);
    if (this.disposed || !v || !v.wet || this.liveWet.get(v.trackId) === key) return;
    if (!key.endsWith(`|${this.frozen[v.trackId]?.url}`)) return;
    this.liveWet.set(v.trackId, key);
    this.sync();
  }

  private ensureVoice(key: string, trackId: string, url: string, wet = false): Voice {
    const hit = this.voices.get(key);
    if (hit && hit.url === url) return hit;
    if (hit) this.dropVoice(key, false);
    const el = new Audio();
    el.preload = 'auto';
    if (this.ctx) el.crossOrigin = 'anonymous';
    el.src = url;
    let source: MediaElementAudioSourceNode | null = null;
    let level: GainNode | null = null;
    let blend: GainNode | null = null;
    if (this.ctx) {
      source = this.ctx.createMediaElementSource(el);
      level = this.ctx.createGain();
      level.gain.value = 0;
      source.connect(level);
      if (wet) {
        blend = this.ctx.createGain();
        blend.gain.value = 0;
        level.connect(blend);
      }
    }
    if (wet) el.addEventListener('canplay', () => this.onWetReady(key), { once: true });
    const follower = new ClipFollower({
      el,
      ctx: this.ctx,
      out: level,
      levelOf: clipLevel,
      clock: this.clock,
      // Direct mode: a render waiting to swap in stays silent.
      base: () =>
        wet && this.liveWet.get(trackId) !== key ? 0 : this.directLevel(this.doc?.tracks.find((t) => t.id === trackId) ?? null),
    });
    const v: Voice = { trackId, url, el, follower, source, level, wet, blend, clips: [] };
    this.voices.set(key, v);
    const strip = this.strips.get(trackId);
    if (strip) this.plug(v, strip);
    return v;
  }

  /** `fade`: ramp it out first (graph mode) — a swap or an edit, not a
   *  teardown. */
  private dropVoice(key: string, fade: boolean) {
    const v = this.voices.get(key);
    if (!v) return;
    this.voices.delete(key);
    if (this.liveWet.get(v.trackId) === key) this.liveWet.delete(v.trackId);
    v.follower.dispose();
    const out = v.blend ?? v.level;
    const release = () => {
      v.el.pause();
      v.el.removeAttribute('src');
      v.el.load();
      v.source?.disconnect();
      v.level?.disconnect();
      v.blend?.disconnect();
    };
    if (fade && this.ctx && out) {
      setGain(this.ctx, out.gain, 0);
      window.setTimeout(release, SWAP_SEC * 1000);
    } else release();
  }
}
