import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { Button } from '../../shared/ui/Button';
import { Card } from '../../shared/ui/Card';
import { IconButton } from '../../shared/ui/IconButton';
import { NumberInput } from '../../shared/ui/NumberInput';
import { Select } from '../../shared/ui/Select';
import { useAnnounce } from '../../shared/ui/LiveRegion';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  MicIcon,
  SpeakerIcon,
  SpeakerMutedIcon,
  StopCircleIcon,
} from '../../shared/ui/icons';
import { shortDeviceLabel } from '../../shared/util/deviceLabel';
import { useActivity } from '../../shared/activity/activityStore';
import './tuner.css';
import { tunerGetState, tunerSaveState } from './api';
import { CentsMeter } from './components/CentsMeter';
import { InputLevel } from './components/InputLevel';
import { PitchTrace } from './components/PitchTrace';
import { StringStrip } from './components/StringStrip';
import { useTuner } from './hooks/useTuner';
import { useTunerReading, type TunerReading } from './hooks/useTunerReading';
import { A4_DEFAULT, A4_MAX, A4_MIN, midiToFreqAt, normalizeA4 } from './lib/tunerMath';
import { playReferenceTone, stopReferenceTone } from './lib/referenceTone';
import { DEFAULT_TUNING_ID, TUNINGS, tuningById, type Tuning } from './tuner.constants';

/** Payload for the `tuner:remote` event (assistant / CLI). `action: "stop"`
 *  is handled by the Studio host (it collapses the section). */
type TunerRemote = {
  tuning_id?: string | null;
  a4_hz?: number | null;
  /** 1 = highest string … n = lowest; 0 = back to auto. */
  string?: number | null;
  action?: string | null;
  /** Echoed back on `tuner:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

const TUNING_OPTIONS = TUNINGS.map((t) => ({ value: t.id, label: t.label }));
/** Screen-reader updates at most this often — a tuner changes constantly. */
const ANNOUNCE_MS = 1500;

/** The mic should only be live while the tuner is actually on screen: hidden
 *  tab (`display: none` → zero size), or the whole popup hidden. */
const useOnScreen = (ref: React.RefObject<HTMLElement | null>) => {
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let sized = true;
    let docVisible = document.visibilityState !== 'hidden';
    const update = () => setOnScreen(sized && docVisible);
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(([entry]) => {
            const r = entry.contentRect;
            sized = r.width > 0 || r.height > 0;
            update();
          });
    ro?.observe(el);
    const onVis = () => {
      docVisible = document.visibilityState !== 'hidden';
      update();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [ref]);
  return onScreen;
};

export const TunerShell = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [tuning, setTuning] = useState<Tuning>(() => tuningById(DEFAULT_TUNING_ID));
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [a4, setA4] = useState<number>(A4_DEFAULT);
  const [lockedIdx, setLockedIdx] = useState<number | null>(null);
  const [refTone, setRefTone] = useState(true);
  // Opening the tuner means "tune now" — it listens by default; Stop is the
  // explicit opt-out for this visit.
  const [wantListen, setWantListen] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  const onScreen = useOnScreen(rootRef);

  // Wait for the saved input device before opening the mic, so it doesn't
  // open the default first and then swap.
  const active = hydrated && wantListen && onScreen;
  const { listening, starting, error, devices, subscribe } = useTuner(deviceId, active, attempt);
  const reading = useTunerReading({ subscribe, listening, tuning, a4, lockedIdx });

  // "Active now" chip in the popup shell while the mic is open.
  useActivity(
    listening
      ? {
          id: 'tuner',
          label: 'Tuner',
          detail: tuning.label,
          target: { tab: 'studio', section: 'tuner' },
          stop: { title: 'Stop listening', run: () => setWantListen(false) },
        }
      : null,
  );

  useEffect(() => {
    tunerGetState()
      .then((s) => {
        setTuning(tuningById(s.tuning_id));
        setDeviceId(s.device_id ?? null);
        setA4(normalizeA4(s.a4_hz ?? A4_DEFAULT));
      })
      .catch(() => {})
      .finally(() => setHydrated(true));
  }, []);

  // Persist tuning / device / A4 (debounced) once hydrated.
  useEffect(() => {
    if (!hydrated) return;
    const id = window.setTimeout(() => {
      tunerSaveState({ tuning_id: tuning.id, device_id: deviceId, a4_hz: a4 }).catch(() => {});
    }, 200);
    return () => window.clearTimeout(id);
  }, [hydrated, tuning, deviceId, a4]);

  // The lock is per tuning shape; a tuning with fewer strings drops it.
  useEffect(() => {
    setLockedIdx((i) => (i !== null && i >= tuning.strings.length ? null : i));
  }, [tuning]);

  useEffect(() => () => stopReferenceTone(), []);

  const pickString = useCallback(
    (idx: number) => {
      const unlocking = lockedIdx === idx;
      setLockedIdx(unlocking ? null : idx);
      if (!unlocking && refTone) playReferenceTone(midiToFreqAt(tuning.strings[idx].midi, a4));
    },
    [lockedIdx, refTone, tuning, a4],
  );

  // Assistant / CLI: preset tuning, A4 and string lock, and start listening.
  // Rust re-emits until acked (the Studio section mounts this shell
  // mid-wait), so every payload is acked and repeats are deduped by `ack_id`.
  const lastAckRef = useRef<number | null>(null);
  const tuningRef = useRef(tuning);
  tuningRef.current = tuning;
  useEffect(() => {
    const unlisten = listen<TunerRemote>('tuner:remote', (e) => {
      const p = e.payload ?? {};
      if (p.action === 'stop') return; // Studio collapses the section + acks.
      const ackId = typeof p.ack_id === 'number' ? p.ack_id : null;
      if (ackId === null || ackId !== lastAckRef.current) {
        lastAckRef.current = ackId;
        const next = typeof p.tuning_id === 'string' ? tuningById(p.tuning_id) : null;
        if (next) setTuning(next);
        if (typeof p.a4_hz === 'number') setA4(normalizeA4(p.a4_hz));
        if (typeof p.string === 'number') {
          const n = (next ?? tuningRef.current).strings.length;
          setLockedIdx(p.string >= 1 && p.string <= n ? n - p.string : null);
        }
        setWantListen(true);
      }
      if (ackId !== null) {
        try {
          void emit('tuner:remote:ack', { ack_id: ackId }).catch(() => {});
        } catch {
          // Event bridge unavailable (tests / plain Vite) — Rust just times out.
        }
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);
  useTunerAnnouncements(reading);

  const centsRef = useRef<HTMLSpanElement>(null);
  const hzRef = useRef<HTMLSpanElement>(null);
  const lockedString = lockedIdx !== null ? tuning.strings[lockedIdx] : null;

  const deviceOptions = [
    { value: '', label: 'System default' },
    ...devices.map((d, i) => ({
      value: d.deviceId,
      label: d.label ? shortDeviceLabel(d.label) : `Microphone ${i + 1}`,
    })),
  ];
  const deviceValue = deviceId && devices.some((d) => d.deviceId === deviceId) ? deviceId : '';

  const status = error
    ? error === 'denied'
      ? 'Mic blocked'
      : 'No mic'
    : listening
      ? 'Listening'
      : starting
        ? 'Starting…'
        : 'Off';

  return (
    <div ref={rootRef} className="tuner-root" data-testid="tuner-shell">
      <div className="tuner-layout">
        {/* ── Hero: note, cents meter, direction, history ── */}
        <Card rounded="card" padding="lg" ariaLabel="Tuner reading" className="tuner-hero">
          <div className="tuner-hero__head">
            <span className="tuner-status text-meta" data-state={error ? 'error' : listening ? 'on' : 'off'}>
              <span className="tuner-status__dot" aria-hidden="true" />
              {status}
              <span className="t-tertiary tuner-status__meta">
                {tuning.label} · A4 {a4} Hz
              </span>
            </span>
            <Button
              size="lg"
              variant={wantListen && !error ? 'soft' : 'solid'}
              tone="accent"
              leadingIcon={wantListen && !error ? <StopCircleIcon size={16} /> : <MicIcon size={16} />}
              onClick={() => {
                if (error) {
                  setWantListen(true);
                  setAttempt((n) => n + 1);
                } else setWantListen((v) => !v);
              }}
              aria-pressed={wantListen && !error}
              data-testid="tuner-listen"
            >
              {error ? 'Retry' : wantListen ? 'Stop' : 'Start'}
            </Button>
          </div>

          <div className="tuner-stage">
            {error ? (
              <StatePanel
                tone="error"
                title={error === 'denied' ? 'Microphone access is blocked' : 'No microphone found'}
                body={
                  error === 'denied'
                    ? 'Allow Stash in System Settings → Privacy & Security → Microphone, then press Retry.'
                    : 'Connect a mic or audio interface, then press Retry.'
                }
              />
            ) : !wantListen ? (
              <StatePanel title="Tuner is off" body="Press Start and play an open string." />
            ) : (
              <>
                <NoteChip reading={reading} />
                <div className="tuner-readout" aria-hidden="true">
                  <span className="tuner-readout__cents tabular-nums" data-zone={reading.zone ?? undefined}>
                    <span ref={centsRef}>––</span>
                    <span className="tuner-readout__unit">¢</span>
                  </span>
                  <span className="tuner-readout__hz tabular-nums">
                    <span ref={hzRef}>–––</span> Hz
                  </span>
                  {lockedString && (
                    <span className="tuner-readout__target">
                      target {lockedString.name} · {midiToFreqAt(lockedString.midi, a4).toFixed(1)} Hz
                    </span>
                  )}
                </div>
              </>
            )}
          </div>

          <CentsMeter
            subscribe={subscribe}
            reading={reading}
            tuning={tuning}
            a4={a4}
            lockedIdx={lockedIdx}
            centsRef={centsRef}
            hzRef={hzRef}
          />

          <DirectionHint reading={reading} listening={listening} />

          {listening && <PitchTrace subscribe={subscribe} tuning={tuning} a4={a4} lockedIdx={lockedIdx} />}
        </Card>

        <div className="tuner-side">
          {/* ── Strings of the selected tuning ── */}
          <Card rounded="card" padding="lg" ariaLabel="Strings" className="tuner-card">
            <div className="tuner-card__head">
              <span className="text-title t-primary">Strings</span>
              <span className="text-meta t-tertiary tuner-card__hint">
                {lockedString ? `Locked to ${lockedString.name}` : 'Auto · nearest string'}
              </span>
              <span className="ml-auto flex items-center gap-1">
                {lockedString && (
                  <Button size="sm" variant="ghost" onClick={() => setLockedIdx(null)}>
                    Auto
                  </Button>
                )}
                <IconButton
                  size="md"
                  active={refTone}
                  title={refTone ? 'Reference tone on tap: on' : 'Reference tone on tap: off'}
                  onClick={() => setRefTone((v) => !v)}
                >
                  {refTone ? <SpeakerIcon size={16} /> : <SpeakerMutedIcon size={16} />}
                </IconButton>
              </span>
            </div>
            <StringStrip tuning={tuning} reading={reading} lockedIdx={lockedIdx} onPick={pickString} />
          </Card>

          {/* ── Setup ── */}
          <Card rounded="card" padding="lg" ariaLabel="Tuner setup" className="tuner-card tuner-setup">
            <label className="tuner-field tuner-field--tuning">
              <span className="text-meta t-secondary">Tuning</span>
              <Select
                label="Tuning"
                value={tuning.id}
                options={TUNING_OPTIONS}
                onChange={(id) => setTuning(tuningById(id))}
                placement="auto"
              />
            </label>
            <div className="tuner-field tuner-field--a4">
              <span className="text-meta t-secondary" id="tuner-a4-label">
                A4 reference
              </span>
              <NumberInput
                value={a4}
                onChange={(v) => setA4(normalizeA4(v ?? A4_DEFAULT))}
                min={A4_MIN}
                max={A4_MAX}
                step={1}
                suffix="Hz"
                ariaLabel="A4 reference in hertz"
              />
            </div>
            <div className="tuner-field tuner-field--input">
              <span className="text-meta t-secondary">Input</span>
              <Select
                label="Input device"
                value={deviceValue}
                options={deviceOptions}
                onChange={(v) => setDeviceId(v || null)}
                placement="auto"
              />
              <InputLevel subscribe={subscribe} listening={listening} />
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
};

/** Display form of a sharp note name: "C#" → "C♯". */
const prettyNote = (n: string | null) => (n ?? '').replace('#', '♯');

/** The focal point: the heard note as a huge light numeral in a chip that
 *  fills lime once the pitch has held in tune for `LOCK_MS`. */
const NoteChip = ({ reading }: { reading: TunerReading }) => {
  const heard = reading.note !== null && (reading.phase === 'live' || reading.phase === 'stale');
  return (
    <div
      className="tuner-note"
      data-zone={heard ? (reading.zone ?? undefined) : undefined}
      data-locked={(heard && reading.locked) || undefined}
      data-stale={reading.phase === 'stale' || undefined}
      data-empty={!heard || undefined}
    >
      <span className="tuner-note__letter">{heard ? prettyNote(reading.note) : 'E'}</span>
      {heard && <span className="tuner-note__oct">{reading.octave}</span>}
      {heard && reading.locked && (
        <span className="tuner-note__check" aria-hidden="true">
          <CheckIcon size={18} />
        </span>
      )}
    </div>
  );
};

/** Unambiguous instruction under the meter: which way to turn the peg. */
const DirectionHint = ({ reading, listening }: { reading: TunerReading; listening: boolean }) => {
  let icon: ReactNode = null;
  let text = '';
  let state = 'idle';
  if (!listening) {
    text = '';
  } else if (reading.phase === 'waiting') {
    text = 'Play an open string';
    state = 'waiting';
  } else if (reading.zone === 'in') {
    icon = <CheckIcon size={16} />;
    text = reading.locked ? 'In tune' : 'Hold it…';
    state = reading.locked ? 'locked' : 'in';
  } else if (reading.dir < 0) {
    icon = <ArrowUpIcon size={16} />;
    text = 'Flat · tune up';
    state = reading.zone === 'far' ? 'far' : 'near';
  } else if (reading.dir > 0) {
    icon = <ArrowDownIcon size={16} />;
    text = 'Sharp · tune down';
    state = reading.zone === 'far' ? 'far' : 'near';
  }
  return (
    <div className="tuner-hint" data-state={state} data-stale={reading.phase === 'stale' || undefined}>
      {text && (
        <span className="tuner-hint__pill text-body">
          {icon}
          {text}
        </span>
      )}
    </div>
  );
};

const StatePanel = ({ title, body, tone }: { title: string; body: string; tone?: 'error' }) => (
  <div className="tuner-state" data-tone={tone}>
    <span className="tuner-state__icon" aria-hidden="true">
      <MicIcon size={26} />
    </span>
    <span className="text-title t-primary">{title}</span>
    <span className="text-body t-secondary tuner-state__body">{body}</span>
  </div>
);

/** Throttled live-region updates: note + direction, at most every 1.5 s, and
 *  only when the message actually changes. */
const useTunerAnnouncements = (reading: TunerReading) => {
  const { announce } = useAnnounce();
  const lastRef = useRef({ msg: '', at: 0 });
  const timerRef = useRef<number | null>(null);
  const msg =
    reading.phase === 'live' && reading.note
      ? reading.locked
        ? `${reading.note}${reading.octave} in tune`
        : reading.zone === 'in'
          ? ''
          : `${reading.note}${reading.octave}, ${reading.dir < 0 ? 'flat, tune up' : 'sharp, tune down'}`
      : '';
  useEffect(() => {
    if (!msg || msg === lastRef.current.msg) return;
    const say = () => {
      lastRef.current = { msg, at: Date.now() };
      announce(msg);
    };
    const wait = ANNOUNCE_MS - (Date.now() - lastRef.current.at);
    if (wait <= 0) say();
    else timerRef.current = window.setTimeout(say, wait);
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [msg, announce]);
};
