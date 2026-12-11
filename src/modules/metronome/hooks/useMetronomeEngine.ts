import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getSharedAudioContext,
  onSharedAudioContextReplaced,
} from '../../../shared/audio/sharedAudioContext';
import {
  createStallWatchdog,
  createWorkerTicker,
  type WorkerTicker,
} from '../../../shared/audio/audioClock';
import { useSharedAudioHold } from '../../../shared/audio/useSharedAudioHold';
import { getBackingBus } from '../../../shared/audio/backingBus';
import { publishSessionTempo } from '../../../shared/audio/sessionTempo';
import {
  type MetronomeState,
  type SoundPreset,
  SOUND_PRESETS,
} from '../metronome.constants';
import {
  type BarEventKind,
  type BarEvents,
  bpmRange,
  buildBarEvents,
  noteBpm,
  notesPerBeat,
  unitSec,
} from '../rhythm';
import {
  activeDeck,
  applyClickMode,
  applyPractice,
  barRng,
  isResponseBar,
  nextTrainerBar,
  type RampClock,
  rampDone,
  rampFraction,
  rampNextBpm,
  rampStepDue,
  rampTarget,
  timerEndsAt,
  trainerPeriod,
} from '../session';

type EngineConfig = Pick<
  MetronomeState,
  | 'bpm'
  | 'bpm_unit'
  | 'numerator'
  | 'denominator'
  | 'grouping'
  | 'beats'
  | 'sound'
  | 'click_volume'
  | 'accent_volume'
  | 'master_volume'
  | 'timer'
  | 'practice'
  | 'rhythm'
>;

/** What the bar now starting looks like — one dispatch per bar line. */
export type BarInfo = {
  /** Bars since play started (0 = first bar). */
  index: number;
  /** Audio time of the downbeat. */
  time: number;
  /** BPM in effect for this bar (after a ramp step). */
  bpm: number;
  /** Flash-card figures on the cards (null = the user's own). */
  figures: string[] | null;
  /** The next flash-card bar, shown during the last bar before a change. */
  next: string[] | null;
  /** Call & response: the "your turn" bar (pulse only). */
  response: boolean;
  /** Gap click: a silent bar. */
  silent: boolean;
  /** Random mute: beat cards dropped this bar. */
  mutedBeats: number[];
};

export type SessionEndReason = 'timer' | 'ramp';

export type TimerProgress = {
  mode: 'time' | 'bars';
  /** Seconds or bars left (never negative). */
  remaining: number;
  /** 0 → 1 of the session elapsed. */
  fraction: number;
  /** Ended (stop) or chimed and carrying on. */
  done: boolean;
};

export type RampProgress = {
  /** Tempo the run started from (start_bpm or the tempo at play). */
  from: number;
  /** Effective target. */
  to: number;
  /** Tempo in effect now. */
  bpm: number;
  /** 0 → 1 of the way from `from` to `to`. */
  fraction: number;
  unit: 'bars' | 'seconds';
  /** Bars or seconds until the next step (seconds never negative). */
  next: number;
  /** The target has been reached. */
  atTarget: boolean;
};

/** Lookahead scheduler (Chris Wilson). */
const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD_S = 0.1;
/** Fixed master gain into the backing bus — headroom for the short click
 *  envelopes; `master_volume` (0–1) scales it, 1 = the historic level. */
const MASTER_HEADROOM = 5;
/** Time constant of master-volume moves: fast, but never a step (no click). */
const MASTER_SMOOTH_S = 0.015;
/** Later hits inside a card sit under the card's first hit. */
const GHOST_SCALE = 0.55;

type BeatListener = (beat: number, isAccent: boolean) => void;
/** `beat`/`step` of the grid cell now sounding; (-1, -1) when stopped. */
type StepListener = (beat: number, step: number) => void;

type EngineHandle = {
  isPlaying: boolean;
  start: () => void;
  stop: () => void;
  toggle: () => void;
  /** Re-arm the countdown timer from zero (keeps playing). */
  resetTimer: () => void;
  /** Live countdown progress, read on demand (no React state). */
  getTimerProgress: () => TimerProgress | null;
  /** Live speed-trainer progress, read on demand (no React state). */
  getRampProgress: () => RampProgress | null;
  /** Fires at each bar line as it reaches the speaker. */
  onBar: (cb: BarListener) => () => void;
  /** The session ended by itself (timer, ramp at target). */
  onEnd: (cb: EndListener) => () => void;
  /** Index of the beat card that most recently started playing. */
  currentBeatRef: React.RefObject<number>;
  /** "A beat card just started" — fires for muted cards too, so bar
   *  counting (trainer) never skips. `isAccent` = the card's level. */
  onBeat: (cb: BeatListener) => () => void;
  /** Playhead per grid step, batched to one dispatch per animation frame. */
  onStep: (cb: StepListener) => () => void;
};

/** A scheduled grid step waiting to reach the speaker (UI side). The
 *  downbeat of each bar carries the bar's `BarInfo`. */
type UiCue = { time: number; beat: number; step: number; accent: boolean; bar?: BarInfo };

type BarListener = (bar: BarInfo) => void;
type EndListener = (reason: SessionEndReason) => void;

/** Timer progress carried across pause / play (audio-clock seconds). */
type TimerAcc = { sec: number; bars: number; finished: boolean };
/** Flash-card deal for the running trainer. */
type Deal = { bar: number; deal: string[]; next: string[] | null; key: string };

const CHIME_PARTIALS = [
  { hz: 1318.5, gain: 0.55, decay: 1.4 },
  { hz: 1975.5, gain: 0.3, decay: 0.9 },
  { hz: 2637, gain: 0.18, decay: 0.6 },
];
const CHIME_SECOND_AT = 0.16;

const findPreset = (id: string): SoundPreset =>
  SOUND_PRESETS.find((p) => p.id === id) ?? SOUND_PRESETS[0];

export const useMetronomeEngine = (cfg: EngineConfig): EngineHandle => {
  const [isPlaying, setIsPlaying] = useState(false);
  const ctxRef = useRef<AudioContext | null>(null);
  const masterRef = useRef<GainNode | null>(null);
  const nextNoteTimeRef = useRef<number>(0);
  /** Event list of the bar being scheduled — swapped only at the downbeat,
   *  so figure / level / grouping edits never cut a bar short. */
  const barRef = useRef<BarEvents | null>(null);
  const eventIdxRef = useRef<number>(0);
  const tickerRef = useRef<WorkerTicker | null>(null);
  const cfgRef = useRef(cfg);
  const beatListenersRef = useRef<Set<BeatListener>>(new Set());
  const stepListenersRef = useRef<Set<StepListener>>(new Set());
  const currentBeatRef = useRef<number>(0);
  /// Steps scheduled into the audio graph but not yet heard; drained against
  /// `ctx.currentTime` by both the worker tick and a rAF loop, so `stop()`
  /// can drop pending flashes and the UI never wakes once per step.
  const cuesRef = useRef<UiCue[]>([]);
  const rafRef = useRef<number | null>(null);
  /// Recovers a wedged shared context (see `audioClock.ts`).
  const watchdogRef = useRef(createStallWatchdog());
  const barListenersRef = useRef<Set<BarListener>>(new Set());
  const endListenersRef = useRef<Set<EndListener>>(new Set());
  /// Session (per play): bars built so far, rng seed, trainer deal.
  const barIndexRef = useRef(0);
  const seedRef = useRef(1);
  const dealRef = useRef<Deal | null>(null);
  /// Countdown: accumulated progress + where the running segment started.
  const timerAccRef = useRef<TimerAcc>({ sec: 0, bars: 0, finished: false });
  const segStartRef = useRef(0);
  const segBarsRef = useRef(0);
  /// Audio time the transport stops by itself (timer / ramp end), + why.
  const stopAtRef = useRef<{ time: number; reason: SessionEndReason } | null>(null);
  /// A ramp step the engine already plays while React catches up: used
  /// until `cfg.bpm` moves off the value it had when the step was taken.
  const rampRef = useRef<{ bpm: number; from: number } | null>(null);
  /// Speed trainer: where (bar index + audio time) its clock last restarted,
  /// and the tempo this run started from.
  const rampMarkRef = useRef<{ index: number; time: number }>({ index: 0, time: 0 });
  const rampFromRef = useRef<number | null>(null);

  if (rampRef.current && cfg.bpm !== rampRef.current.from) rampRef.current = null;
  cfgRef.current = cfg;
  const liveBpm = () => rampRef.current?.bpm ?? cfgRef.current.bpm;
  useSharedAudioHold('metronome', isPlaying);

  const ensureCtx = (): AudioContext => {
    if (!ctxRef.current) {
      // Shared, app-wide context — see `sharedAudioContext.ts`. Using our own
      // context here is what let the Recorder's mic-open renegotiate the device
      // rate out from under a running metronome ("stutters when recorder starts").
      ctxRef.current = getSharedAudioContext();
      const master = ctxRef.current.createGain();
      master.gain.value = MASTER_HEADROOM * cfgRef.current.master_volume;
      // Via the shared backing bus (→ speakers) so the Recorder can mix the
      // click into a take — see `backingBus.ts`.
      master.connect(getBackingBus(ctxRef.current));
      masterRef.current = master;
    }
    return ctxRef.current;
  };

  const playClick = useCallback((time: number, kind: BarEventKind) => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master || kind === 'rest') return;
    const { sound, click_volume, accent_volume } = cfgRef.current;
    const isAccent = kind === 'accent';
    const preset = findPreset(sound);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = preset.type;
    osc.frequency.value = isAccent ? preset.accentHz : preset.baseHz;
    const peak = isAccent ? accent_volume : click_volume * (kind === 'ghost' ? GHOST_SCALE : 1);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(peak, time + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + preset.decay);
    osc.connect(gain).connect(master);
    osc.start(time);
    osc.stop(time + preset.decay + 0.02);
  }, []);

  /** Session-end bell: two bright inharmonic strikes, unlike any click. */
  const playChime = useCallback((time: number) => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master) return;
    const vol = Math.max(0.15, cfgRef.current.accent_volume) * 0.6;
    for (const at of [0, CHIME_SECOND_AT]) {
      for (const p of CHIME_PARTIALS) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = at ? p.hz * 1.335 : p.hz;
        const t = time + at;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(p.gain * vol, t + 0.004);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + p.decay);
        osc.connect(gain).connect(master);
        osc.start(t);
        osc.stop(t + p.decay + 0.02);
      }
    }
  }, []);

  /** Fire UI callbacks for every cue whose time has come: each card start
   *  reaches `onBeat`, only the latest step reaches `onStep`. */
  const flushCues = useCallback((now: number) => {
    const cues = cuesRef.current;
    let n = 0;
    while (n < cues.length && cues[n].time <= now) n++;
    if (n === 0) return;
    const due = cues.splice(0, n);
    for (const c of due) {
      if (c.bar) {
        const info = c.bar;
        barListenersRef.current.forEach((cb) => cb(info));
      }
      if (c.step !== 0) continue;
      currentBeatRef.current = c.beat;
      beatListenersRef.current.forEach((cb) => cb(c.beat, c.accent));
    }
    const last = due[due.length - 1];
    stepListenersRef.current.forEach((cb) => cb(last.beat, last.step));
  }, []);

  /** Build the bar starting at `time`, applying every session tool at the
   *  bar line: timer end, tempo ramp, flash-card deal, click mode, gap click
   *  and random mute. Null = the session ends here (chime scheduled). */
  const buildBar = (time: number): { bar: BarEvents; info: BarInfo } | null => {
    const cfg = cfgRef.current;
    const index = barIndexRef.current;
    if (index === 0) {
      segStartRef.current = time;
      segBarsRef.current = 0;
    } else {
      segBarsRef.current += 1;
    }

    // Countdown — checked only at bar lines, so it always ends on one.
    const acc = timerAccRef.current;
    if (!acc.finished && index > 0) {
      const elapsed = acc.sec + (time - segStartRef.current);
      const bars = acc.bars + segBarsRef.current;
      if (timerEndsAt(cfg.timer, bars, elapsed)) {
        acc.finished = true;
        playChime(time);
        if (cfg.timer.on_end === 'stop') {
          stopAtRef.current = { time, reason: 'timer' };
          return null;
        }
      }
    }

    // Speed trainer: a step lands exactly on a bar line — every N bars, or
    // the first bar line once N seconds have passed since the last step.
    const ramp = cfg.practice.ramp;
    const max = bpmRange(cfg).max;
    if (index === 0) rampFromRef.current = null;
    if (!ramp.enabled) {
      rampFromRef.current = null;
    } else {
      if (index === 0 && ramp.start_bpm !== null) {
        const start = Math.max(bpmRange(cfg).min, Math.min(max, ramp.start_bpm));
        if (start !== cfg.bpm) rampRef.current = { bpm: start, from: cfg.bpm };
      }
      if (rampFromRef.current === null) {
        // A run starts here (play, or switched on mid-play): its clock too.
        rampFromRef.current = liveBpm();
        rampMarkRef.current = { index, time };
      } else {
        const mark = rampMarkRef.current;
        const since: RampClock = { bars: index - mark.index, sec: time - mark.time };
        if (rampDone(ramp, since, liveBpm(), max)) {
          playChime(time);
          stopAtRef.current = { time, reason: 'ramp' };
          return null;
        }
        if (rampStepDue(ramp, since)) {
          const next = rampNextBpm(ramp, since, liveBpm(), max);
          if (next !== null) rampRef.current = { bpm: next, from: cfg.bpm };
          rampMarkRef.current = { index, time };
        }
      }
    }

    // Flash cards: deal at each period start, preview during its last bar.
    let beats = cfg.beats;
    let response = false;
    let deal: Deal | null = null;
    if (cfg.rhythm.enabled) {
      const deck = activeDeck(cfg.rhythm);
      const key = `${cfg.grouping.join('+')}|${deck.join(',')}`;
      const period = trainerPeriod(cfg.rhythm);
      const rng = barRng(seedRef.current ^ 0x5bd1e995, index);
      deal = dealRef.current;
      if (!deal || deal.key !== key) {
        deal = { bar: 0, deal: nextTrainerBar(deck, null, rng, cfg.grouping), next: null, key };
      } else {
        deal.bar += 1;
        if (deal.bar % period === 0) {
          deal.deal = deal.next ?? nextTrainerBar(deck, deal.deal, rng, cfg.grouping);
          deal.next = null;
        }
      }
      if ((deal.bar + 1) % period === 0 && !deal.next) deal.next = nextTrainerBar(deck, deal.deal, rng, cfg.grouping);
      dealRef.current = deal;
      const figures = deal.deal;
      beats = cfg.beats.map((b, i) => ({ ...b, figure: figures[i] ?? b.figure }));
      response = isResponseBar(cfg.rhythm, deal.bar);
    } else {
      dealRef.current = null;
    }

    let events = buildBarEvents({ grouping: cfg.grouping, beats }).events;
    if (deal) events = applyClickMode(events, cfg.beats, response ? 'beats' : cfg.rhythm.click);
    const practiced = applyPractice(events, cfg.practice, index, barRng(seedRef.current, index));
    const units = cfg.grouping.reduce((a, b) => a + b, 0);
    barIndexRef.current = index + 1;
    const nextUp = deal && (deal.bar + 1) % trainerPeriod(cfg.rhythm) === 0 ? deal.next : null;
    return {
      bar: { events: practiced.events, units },
      info: {
        index,
        time,
        bpm: liveBpm(),
        figures: deal ? [...deal.deal] : null,
        next: nextUp ? [...nextUp] : null,
        response,
        silent: practiced.silent,
        mutedBeats: practiced.mutedBeats,
      },
    };
  };

  const scheduler = useCallback(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    // Self-heal a stalled audio graph — WKWebView suspends/'interrupts' the
    // context (app deactivation, device sleep/wake, headphone swap, another
    // context or the mic renegotiating the output) and can even leave it
    // 'running' with a frozen clock: the strip would pulse while the speaker
    // stays silent. The watchdog resumes, and rebuilds the context when
    // resume() can't revive it (→ onSharedAudioContextReplaced below).
    const verdict = watchdogRef.current.check(ctx);
    if (verdict === 'suspended' || verdict === 'recreated') {
      // While suspended `currentTime` is frozen, so re-pin the next note a
      // hair ahead to avoid a burst of past-due clicks on resume.
      if (verdict === 'suspended') nextNoteTimeRef.current = ctx.currentTime + 0.05;
      return;
    }
    // A session that ended by itself stops once its last bar line is heard.
    const stopAt = stopAtRef.current;
    if (stopAt) {
      flushCues(ctx.currentTime);
      if (ctx.currentTime >= stopAt.time) {
        stopAtRef.current = null;
        endRef.current(stopAt.reason);
      }
      return;
    }
    while (nextNoteTimeRef.current < ctx.currentTime + SCHEDULE_AHEAD_S) {
      let bar = barRef.current;
      let info: BarInfo | undefined;
      if (!bar || eventIdxRef.current >= bar.events.length) {
        const built = buildBar(nextNoteTimeRef.current);
        if (!built) break; // session over at this bar line
        ({ bar, info } = built);
        barRef.current = bar;
        eventIdxRef.current = 0;
      }
      // BPM is re-read every step, so dial drags glide in from the next
      // step without re-pinning the bar (ramp steps land on the bar line).
      const spu = unitSec(liveBpm(), notesPerBeat(cfgRef.current));
      const idx = eventIdxRef.current;
      const ev = bar.events[idx];
      const time = nextNoteTimeRef.current;
      playClick(time, ev.kind);
      cuesRef.current.push({
        time,
        beat: ev.beat,
        step: ev.step,
        accent: cfgRef.current.beats[ev.beat]?.level === 'accent',
        bar: info,
      });
      const nextOffset = idx + 1 < bar.events.length ? bar.events[idx + 1].offset : bar.units;
      nextNoteTimeRef.current = time + (nextOffset - ev.offset) * spu;
      eventIdxRef.current = idx + 1;
    }
    flushCues(ctx.currentTime);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildBar / liveBpm only touch refs
  }, [playClick, flushCues]);

  const ensureTicker = useCallback((): WorkerTicker => {
    if (!tickerRef.current) tickerRef.current = createWorkerTicker(() => scheduler(), LOOKAHEAD_MS);
    return tickerRef.current;
  }, [scheduler]);

  /** Restart from the downbeat of a freshly built bar. */
  const repin = (ctx: AudioContext) => {
    nextNoteTimeRef.current = ctx.currentTime + 0.05;
    barRef.current = null;
    eventIdxRef.current = 0;
    cuesRef.current = [];
  };

  const start = useCallback(() => {
    const ctx = ensureCtx();
    ctx.resume().catch(() => {});
    repin(ctx);
    // A fresh session per play: bar count, rng seed, deal. The countdown
    // carries over a pause and re-arms only after it has finished.
    barIndexRef.current = 0;
    seedRef.current = (Math.random() * 0x7fffffff) | 0;
    dealRef.current = null;
    rampRef.current = null;
    stopAtRef.current = null;
    if (timerAccRef.current.finished) timerAccRef.current = { sec: 0, bars: 0, finished: false };
    watchdogRef.current.reset();
    setIsPlaying(true);
    ensureTicker().start();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ensureCtx / repin only touch refs
  }, [ensureTicker]);

  /** Bank the running segment into the countdown (pause keeps progress). */
  const bankTimer = () => {
    const ctx = ctxRef.current;
    const acc = timerAccRef.current;
    const ran = barIndexRef.current > 0;
    // `barIndexRef > 0` doubles as "a segment is running" — always clear it.
    barIndexRef.current = 0;
    if (!ctx || !ran || acc.finished) return;
    acc.sec += Math.max(0, ctx.currentTime - segStartRef.current);
    acc.bars += segBarsRef.current;
  };

  const stop = useCallback(() => {
    tickerRef.current?.stop();
    bankTimer();
    cuesRef.current = [];
    stopAtRef.current = null;
    setIsPlaying(false);
    stepListenersRef.current.forEach((cb) => cb(-1, -1));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bankTimer only touches refs
  }, []);

  const endRef = useRef<(reason: SessionEndReason) => void>(() => {});
  endRef.current = (reason) => {
    stop();
    endListenersRef.current.forEach((cb) => cb(reason));
  };

  const resetTimer = useCallback(() => {
    const ctx = ctxRef.current;
    const running = ctx && barIndexRef.current > 0;
    timerAccRef.current = running
      ? { sec: -Math.max(0, ctx.currentTime - segStartRef.current), bars: -segBarsRef.current, finished: false }
      : { sec: 0, bars: 0, finished: false };
  }, []);

  const getTimerProgress = useCallback((): TimerProgress | null => {
    const t = cfgRef.current.timer;
    if (!t.enabled) return null;
    const ctx = ctxRef.current;
    const acc = timerAccRef.current;
    const running = ctx && barIndexRef.current > 0;
    if (t.mode === 'bars') {
      // Completed bars (counted when the next bar is built, ≤100 ms early).
      const heard = running ? segBarsRef.current : 0;
      const done = acc.finished ? t.bars : Math.min(t.bars, acc.bars + heard);
      return { mode: 'bars', remaining: t.bars - done, fraction: done / t.bars, done: acc.finished };
    }
    const live = running ? Math.max(0, ctx.currentTime - segStartRef.current) : 0;
    const elapsed = acc.finished ? t.seconds : Math.min(t.seconds, Math.max(0, acc.sec + live));
    return { mode: 'time', remaining: t.seconds - elapsed, fraction: elapsed / t.seconds, done: acc.finished };
  }, []);

  const getRampProgress = useCallback((): RampProgress | null => {
    const c = cfgRef.current;
    const ramp = c.practice.ramp;
    if (!ramp.enabled) return null;
    const max = bpmRange(c).max;
    const ctx = ctxRef.current;
    const running = !!ctx && barIndexRef.current > 0;
    const bpm = liveBpm();
    const from = running ? (rampFromRef.current ?? bpm) : Math.max(bpmRange(c).min, Math.min(max, ramp.start_bpm ?? bpm));
    const to = rampTarget(ramp, max);
    const mark = rampMarkRef.current;
    const next =
      ramp.every_unit === 'seconds'
        ? running && ctx
          ? Math.max(0, Math.min(ramp.every_seconds, ramp.every_seconds - (ctx.currentTime - mark.time)))
          : ramp.every_seconds
        : running
          ? Math.max(1, ramp.every_bars - (barIndexRef.current - 1 - mark.index))
          : ramp.every_bars;
    const atTarget = running ? (ramp.direction === 'up' ? bpm >= to : bpm <= to) : false;
    return {
      from,
      to,
      bpm: running ? bpm : from,
      fraction: running ? rampFraction(ramp, from, bpm, max) : 0,
      unit: ramp.every_unit,
      next,
      atTarget,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- liveBpm only touches refs
  }, []);

  const toggle = useCallback(() => {
    if (isPlaying) stop();
    else start();
  }, [isPlaying, start, stop]);

  // Share the tempo with capture modules (Recorder count-in). Re-published on
  // play so whichever tempo source is actually running wins. `bpm` counts the
  // denominator note, so `beatsPerBar` is the numerator and the grouping
  // marks where the count-in clicks fall.
  const groupingKey = cfg.grouping.join('+');
  useEffect(() => {
    const grouping = groupingKey.split('+').map(Number);
    publishSessionTempo({
      // Count-in clicks the denominator note, so a dotted-group BPM
      // (6/8 at ♩. = 120) is published as its eighth rate (360).
      bpm: noteBpm({ bpm: cfg.bpm, bpm_unit: cfg.bpm_unit, denominator: cfg.denominator, grouping }),
      beatsPerBar: cfg.numerator,
      grouping,
    });
  }, [cfg.bpm, cfg.bpm_unit, cfg.denominator, cfg.numerator, groupingKey, isPlaying]);

  // Master volume: glide the one master GainNode (never rebuild the graph),
  // so moves are click-free and land while playing.
  useEffect(() => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master) return;
    const target = MASTER_HEADROOM * cfg.master_volume;
    master.gain.cancelScheduledValues(ctx.currentTime);
    master.gain.setTargetAtTime(target, ctx.currentTime, MASTER_SMOOTH_S);
  }, [cfg.master_volume]);

  // Only a new meter re-pins to the downbeat mid-play. Figure / level /
  // grouping edits are picked up when the running bar ends (`barRef` is
  // rebuilt at each downbeat), and BPM is read per step.
  useEffect(() => {
    if (!isPlaying) return;
    const ctx = ctxRef.current;
    if (!ctx) return;
    repin(ctx);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- repin only touches refs
  }, [cfg.numerator, cfg.denominator, isPlaying]);

  // Playhead: one rAF loop while playing drains due cues at display rate
  // (the worker tick drains them too, so bar counting survives a hidden page).
  useEffect(() => {
    if (!isPlaying || typeof requestAnimationFrame !== 'function') return;
    const frame = () => {
      const ctx = ctxRef.current;
      if (ctx) flushCues(ctx.currentTime);
      rafRef.current = requestAnimationFrame(frame);
    };
    rafRef.current = requestAnimationFrame(frame);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [isPlaying, flushCues]);

  useEffect(() => {
    return () => {
      tickerRef.current?.dispose();
      tickerRef.current = null;
      cuesRef.current = [];
      // Detach our master from the *shared* context — never close it, other
      // modules (Recorder, Tuner, …) may still be using the same graph.
      masterRef.current?.disconnect();
      masterRef.current = null;
      ctxRef.current = null;
    };
  }, []);

  // Resume the AudioContext when the popup tab becomes visible again.
  // macOS suspends inactive WKWebView audio graphs aggressively — without
  // this hop the metronome would visibly tick (worker keeps firing) but
  // the speaker stays silent until the user toggles play/pause. Read
  // `isPlaying` via a ref so the listener stays bound across renders and
  // doesn't re-register when the user changes BPM mid-play.
  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  // Another module (or our own watchdog) rebuilt the shared context: our
  // master gain belongs to the dead one, so re-attach to the new context and
  // re-pin the schedule if we're mid-play.
  useEffect(
    () =>
      onSharedAudioContextReplaced(() => {
        masterRef.current?.disconnect();
        masterRef.current = null;
        ctxRef.current = null;
        if (!isPlayingRef.current) return;
        const ctx = ensureCtx();
        nextNoteTimeRef.current = ctx.currentTime + 0.05;
        cuesRef.current = [];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ensureCtx only touches refs
    [],
  );

  // A context rebuilt outside a user gesture may be held 'suspended' by the
  // autoplay policy — the next click/key anywhere in the popup unlocks it.
  useEffect(() => {
    const unlock = () => {
      if (!isPlayingRef.current) return;
      const ctx = ctxRef.current;
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
    };
    document.addEventListener('pointerdown', unlock, true);
    document.addEventListener('keydown', unlock, true);
    return () => {
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('keydown', unlock, true);
    };
  }, []);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      if (!isPlayingRef.current) return;
      const ctx = ctxRef.current;
      if (!ctx || ctx.state !== 'suspended') return;
      ctx.resume().catch(() => {});
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const onBeat: EngineHandle['onBeat'] = useCallback((cb) => {
    beatListenersRef.current.add(cb);
    return () => {
      beatListenersRef.current.delete(cb);
    };
  }, []);

  const onStep: EngineHandle['onStep'] = useCallback((cb) => {
    stepListenersRef.current.add(cb);
    return () => {
      stepListenersRef.current.delete(cb);
    };
  }, []);

  const onBar: EngineHandle['onBar'] = useCallback((cb) => {
    barListenersRef.current.add(cb);
    return () => {
      barListenersRef.current.delete(cb);
    };
  }, []);

  const onEnd: EngineHandle['onEnd'] = useCallback((cb) => {
    endListenersRef.current.add(cb);
    return () => {
      endListenersRef.current.delete(cb);
    };
  }, []);

  return {
    isPlaying,
    start,
    stop,
    toggle,
    resetTimer,
    getTimerProgress,
    getRampProgress,
    currentBeatRef,
    onBeat,
    onStep,
    onBar,
    onEnd,
  };
};
