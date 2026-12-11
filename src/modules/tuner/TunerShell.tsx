import { useEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { MicIcon } from '../../shared/ui/icons';
import { Button } from '../../shared/ui/Button';
import { CardHeader } from '../../shared/ui/Card';
import './tuner.css';
import { tunerGetState, tunerSaveState } from './api';
import { DeviceSelect } from './components/DeviceSelect';
import { Fretboard } from './components/Fretboard';
import { TunerMeter } from './components/TunerMeter';
import { TuningSelect } from './components/TuningSelect';
import { useTuner } from './hooks/useTuner';
import { A4_HZ, DEFAULT_TUNING_ID, IN_TUNE_CENTS, tuningById, type Tuning } from './tuner.constants';

/** Payload for the `tuner:remote` event (assistant / CLI). */
type TunerRemote = {
  tuning_id?: string | null;
  /** Echoed back on `tuner:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
};

export const TunerShell = () => {
  const [tuning, setTuning] = useState<Tuning>(() => tuningById(DEFAULT_TUNING_ID));
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);

  const { listening, error, reading, devices, toggle, start } = useTuner(deviceId);

  // Hydrate the saved tuning + input device on first mount.
  useEffect(() => {
    tunerGetState()
      .then((s) => {
        setTuning(tuningById(s.tuning_id));
        setDeviceId(s.device_id ?? null);
      })
      .catch(() => {})
      .finally(() => {
        loadedRef.current = true;
      });
  }, []);

  // Persist the selected tuning + device (debounced) once hydrated.
  useEffect(() => {
    if (!loadedRef.current) return;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      tunerSaveState({ tuning_id: tuning.id, device_id: deviceId }).catch(() => {});
    }, 200);
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, [tuning, deviceId]);

  // Engage the mic as soon as the tuner opens — a tuner that isn't listening
  // is just a diagram. `useTuner` releases the mic again on unmount.
  useEffect(() => {
    start();
  }, [start]);

  // Assistant / CLI can preset the tuning from natural language. The shell is
  // only mounted while the modal is open, so the Rust side also persists the
  // choice; this listener applies it live when the modal happens to be open.
  // Rust re-emits until acked (the modal mounts this shell mid-wait), so
  // every payload is acked and repeats are deduped by `ack_id`.
  const lastAckRef = useRef<number | null>(null);
  useEffect(() => {
    const unlisten = listen<TunerRemote>('tuner:remote', (e) => {
      const p = e.payload ?? {};
      const ackId = typeof p.ack_id === 'number' ? p.ack_id : null;
      if (ackId === null || ackId !== lastAckRef.current) {
        lastAckRef.current = ackId;
        if (typeof p.tuning_id === 'string') setTuning(tuningById(p.tuning_id));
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

  const hasPitch = listening && reading.midi >= 0;
  const inTune = hasPitch && Math.abs(reading.cents) <= IN_TUNE_CENTS;
  const noteLetter = reading.note?.replace(/\d+$/, '') ?? '–';
  const noteOctave = reading.note?.match(/\d+$/)?.[0] ?? '';
  const flat = hasPitch && !inTune && reading.cents < 0;
  const status = !listening ? 'Mic muted' : !hasPitch ? 'Play a note' : inTune ? 'In tune' : flat ? 'Flat' : 'Sharp';
  const centsLabel = hasPitch ? `${reading.cents > 0 ? '+' : ''}${Math.round(reading.cents)}` : '––';

  // Rendered inside a modal surface (`--bg-pane`), so the "cards" here are
  // the bento inner surfaces: `--bg-elev` at `--r-card-inner`, split by gaps.
  return (
    // Query container (it stretches to the host modal's width), so the
    // pickers stack when the modal is phone-narrow.
    <div className="@container flex w-full flex-col gap-3" data-testid="tuner-shell">
      {/* Hero — note name, cents and the flat meter. */}
      <section className="tuner-surface" aria-label="Tuner reading">
        <CardHeader
          title="Chromatic"
          subtitle={
            error ? (
              <span className="tuner-error">{error}</span>
            ) : (
              `A4 = ${A4_HZ} Hz · ${tuning.label}`
            )
          }
          action={
            <Button
              size="sm"
              variant={listening ? 'soft' : 'solid'}
              tone="accent"
              leadingIcon={<MicIcon size={14} />}
              onClick={toggle}
              aria-pressed={listening}
              aria-label={listening ? 'Mute tuner microphone' : 'Engage tuner microphone'}
              data-testid="tuner-mic"
            >
              {listening ? 'Listening' : 'Listen'}
            </Button>
          }
        />

        <div className="mt-4 flex items-end justify-between gap-4">
          <div className="tuner-note t-primary" data-tuned={inTune || undefined}>
            {noteLetter}
            <span className="tuner-note-oct text-title t-tertiary">{noteOctave}</span>
          </div>
          <div className="flex flex-col items-end pb-1">
            <span
              className="tuner-cents text-heading font-light tabular-nums"
              data-tuned={inTune || undefined}
              data-off={hasPitch && !inTune ? true : undefined}
            >
              {centsLabel}
              <span className="text-meta t-tertiary"> ¢</span>
            </span>
            <span className="text-meta t-secondary tabular-nums">
              {status}
              {hasPitch ? ` · ${reading.freq.toFixed(1)} Hz` : ''}
            </span>
          </div>
        </div>

        <div className="mt-3">
          <TunerMeter cents={reading.cents} active={hasPitch} inTune={inTune} windowCents={IN_TUNE_CENTS} />
        </div>
      </section>

      {/* Chromatic note placed on the neck; the tuning labels the targets. */}
      <section className="tuner-surface" aria-label="Fretboard">
        <Fretboard tuning={tuning} reading={reading} hasPitch={hasPitch} inTune={inTune} />
      </section>

      {/* Tuning + input pickers. */}
      <section className="tuner-surface grid grid-cols-2 gap-3 @max-md:grid-cols-1" aria-label="Tuner setup">
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-meta t-secondary">Tuning</span>
          <TuningSelect value={tuning} onChange={setTuning} />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-meta t-secondary">Input</span>
          <DeviceSelect value={deviceId} devices={devices} onChange={setDeviceId} />
        </label>
      </section>
    </div>
  );
};
