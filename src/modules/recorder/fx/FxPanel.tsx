import { useEffect, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { Drawer } from '../../../shared/ui/Drawer';
import { IconButton } from '../../../shared/ui/IconButton';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Select } from '../../../shared/ui/Select';
import { Spinner } from '../../../shared/ui/Spinner';
import { Toggle } from '../../../shared/ui/Toggle';
import { CloseIcon, PlusIcon } from '../../../shared/ui/icons';
import { fxDevices } from '../api';
import type { FxChannel, FxDevices, FxSlot } from './fx.types';
import { FxInstallCta } from './FxInstallCta';
import { FxSlotRow } from './FxSlotRow';
import { PluginBrowser } from './PluginBrowser';
import { useFxMeter, type FxController } from './useFx';

const CHANNELS = [
  { value: 'stereo', label: 'Stereo', title: 'Both inputs as stereo' },
  { value: 'left', label: 'In 1', title: 'Input 1 only, centred' },
  { value: 'right', label: 'In 2', title: 'Input 2 only, centred' },
] as const;

const BUFFERS = [32, 64, 128, 256, 512, 1024].map((n) => ({ value: String(n), label: `${n} frames` }));

const SYSTEM_DEFAULT = '';

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Thin peak meter fed by the FX host (only this re-renders at 20 Hz). */
const FxMeterBar = ({ side, enabled }: { side: 'in' | 'out'; enabled: boolean }) => {
  const level = useFxMeter(enabled, side);
  const clip = level >= 0.99;
  return (
    <div className="flex items-center gap-2">
      <span className="t-tertiary text-meta w-7 shrink-0 uppercase">{side}</span>
      <div className="fx-meter flex-1" aria-hidden>
        <span
          className="fx-meter-fill"
          data-clip={clip || undefined}
          style={{ width: `${Math.round(Math.sqrt(level) * 100)}%` }}
        />
      </div>
    </div>
  );
};

const SlotRow = ({
  slot,
  index,
  count,
  error,
  active,
  fx,
}: {
  slot: FxSlot;
  index: number;
  count: number;
  error?: string;
  active: boolean;
  fx: FxController;
}) => (
  <FxSlotRow
    index={index}
    count={count}
    name={slot.name}
    vendor={slot.vendor}
    format={slot.format}
    bypass={slot.bypass}
    error={error}
    openTitle={active ? 'Open plugin window' : 'Turn FX on to open the plugin window'}
    canOpen={active && !error}
    onMove={(to) => void fx.move(slot.key, to)}
    onRemove={() => void fx.remove(slot.key)}
    onOpen={() => void fx.openEditor(slot.key)}
    onBypass={(on) => void fx.bypass(slot.key, on)}
  />
);

type FxPanelProps = {
  open: boolean;
  onClose: () => void;
  fx: FxController;
  /** Recording in progress — device changes are locked. */
  recording: boolean;
};

/**
 * Plugin FX drawer: install the host, pick the interface, build the VST3 / AU
 * chain and monitor through it. Takes recorded while FX is on use the
 * processed sound (the video is lined up automatically; `Sync` nudges it).
 */
export const FxPanel = ({ open, onClose, fx, recording }: FxPanelProps) => {
  const s = fx.status;
  const cfg = s?.config;
  const [devices, setDevices] = useState<FxDevices | null>(null);
  const [browsing, setBrowsing] = useState(false);

  // Devices come from the FX host itself (CoreAudio names) — only fetched
  // while the drawer is open.
  useEffect(() => {
    if (!open || !s?.installed) return;
    let alive = true;
    fxDevices()
      .then((d) => alive && setDevices(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open, s?.installed]);

  const deviceOptions = (list: FxDevices['inputs'] | undefined) => [
    { value: SYSTEM_DEFAULT, label: 'System default' },
    ...(list ?? []).map((d) => ({ value: d.name, label: d.name })),
  ];

  return (
    <Drawer open={open} onClose={onClose} ariaLabel="Plugin FX" width={380}>
      <div className="flex flex-col gap-(--sp-gap) p-(--sp-card)">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="t-primary text-heading font-semibold">Plugin FX</h2>
            <p className="t-tertiary text-meta">
              VST3 and Audio Unit effects, monitored live and recorded into your takes.
            </p>
          </div>
          {s?.installed && (
            <Toggle
              checked={Boolean(s.engine)}
              onChange={(on) => void fx.enable(on)}
              label={s.engine ? 'Turn FX off' : 'Turn FX on'}
            />
          )}
          <IconButton size="lg" title="Close" onClick={onClose}>
            <CloseIcon size={14} />
          </IconButton>
        </div>

        {fx.error && (
          <div className="fx-error flex items-start gap-2 px-3 py-2.5">
            <p className="text-meta flex-1">{fx.error}</p>
            <IconButton title="Dismiss" onClick={fx.clearError}>
              <CloseIcon size={12} />
            </IconButton>
          </div>
        )}

        {!s ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : !s.installed ? (
          <FxInstallCta progress={fx.install} onInstall={() => void fx.doInstall()} />
        ) : (
          cfg && (
            <>
              <section className="fx-section flex flex-col gap-3" aria-label="Audio interface">
                <h3 className="t-primary text-title font-medium">Audio interface</h3>
                <div className="fx-grid">
                  <span className="t-tertiary text-meta">Input</span>
                  <Select
                    label="FX input device"
                    value={cfg.input ?? SYSTEM_DEFAULT}
                    onChange={(v) => void fx.setConfig({ input: v })}
                    options={deviceOptions(devices?.inputs)}
                    disabled={recording}
                    size="sm"
                  />
                  <span className="t-tertiary text-meta">Output</span>
                  <Select
                    label="FX output device"
                    value={cfg.output ?? SYSTEM_DEFAULT}
                    onChange={(v) => void fx.setConfig({ output: v })}
                    options={deviceOptions(devices?.outputs)}
                    disabled={recording}
                    size="sm"
                  />
                  <span className="t-tertiary text-meta">Channel</span>
                  <SegmentedControl
                    size="sm"
                    ariaLabel="FX input channel"
                    className="[&_button]:whitespace-nowrap"
                    options={CHANNELS}
                    value={cfg.channel}
                    onChange={(v: FxChannel) => void fx.setConfig({ channel: v })}
                  />
                  <span className="t-tertiary text-meta">Buffer</span>
                  <Select
                    label="Buffer size"
                    value={String(cfg.buffer)}
                    onChange={(v) => void fx.setConfig({ buffer: Number(v) })}
                    options={BUFFERS}
                    disabled={recording}
                    size="sm"
                  />
                  <span className="t-tertiary text-meta">Gain</span>
                  <div className="flex items-center gap-2">
                    <RangeSlider
                      label="FX input gain"
                      min={0}
                      max={4}
                      step={0.05}
                      value={cfg.input_gain}
                      onChange={(v) => void fx.setConfig({ input_gain: v })}
                      className="flex-1"
                    />
                    <span className="t-secondary text-meta tabular-nums w-10 text-right">
                      {pct(cfg.input_gain)}
                    </span>
                  </div>
                  <span className="t-tertiary text-meta">Monitor</span>
                  <div className="flex items-center gap-2">
                    <Toggle
                      checked={cfg.monitor}
                      onChange={(on) => void fx.setConfig({ monitor: on })}
                      label="Hear the processed signal"
                    />
                    <RangeSlider
                      label="Monitor level"
                      min={0}
                      max={2}
                      step={0.05}
                      value={cfg.monitor_gain}
                      onChange={(v) => void fx.setConfig({ monitor_gain: v })}
                      disabled={!cfg.monitor}
                      className="flex-1"
                    />
                    <span className="t-secondary text-meta tabular-nums w-10 text-right">
                      {pct(cfg.monitor_gain)}
                    </span>
                  </div>
                </div>
                {s.engine ? (
                  <>
                    <p className="t-tertiary text-meta">
                      {s.engine.input} → {s.engine.output} · {(s.engine.sample_rate / 1000).toFixed(1)}{' '}
                      kHz · {s.engine.buffer} frames (
                      {((s.engine.buffer / s.engine.sample_rate) * 1000).toFixed(1)} ms)
                    </p>
                    <FxMeterBar side="in" enabled={open} />
                    <FxMeterBar side="out" enabled={open} />
                  </>
                ) : (
                  <p className="t-tertiary text-meta">FX is off — takes use the regular input.</p>
                )}
              </section>

              <section className="fx-section flex flex-col gap-3" aria-label="Chain">
                <div className="flex min-h-8 items-center justify-between">
                  <h3 className="t-primary text-title font-medium">Chain</h3>
                  {!browsing && (
                    <Button size="sm" variant="soft" tone="accent" leadingIcon={<PlusIcon size={12} />} onClick={() => setBrowsing(true)}>
                      Add plugin
                    </Button>
                  )}
                </div>
                {browsing && <PluginBrowser onPick={(p) => fx.add(p)} onDone={() => setBrowsing(false)} />}
                {cfg.chain.length === 0 && !browsing ? (
                  <p className="t-tertiary text-meta">
                    No plugins yet — the dry input is recorded. Add an amp sim, reverb or anything
                    else you have installed.
                  </p>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {cfg.chain.map((slot, i) => (
                      <SlotRow
                        key={slot.key}
                        slot={slot}
                        index={i}
                        count={cfg.chain.length}
                        error={s.slot_errors[slot.key]}
                        active={Boolean(s.engine)}
                        fx={fx}
                      />
                    ))}
                  </div>
                )}
              </section>

              <section className="fx-section flex flex-col gap-3" aria-label="Video sync">
                <h3 className="t-primary text-title font-medium">Video sync</h3>
                <div className="flex items-center gap-2">
                  <NumberInput
                    value={cfg.sync_offset_ms}
                    onChange={(v) => void fx.setConfig({ sync_offset_ms: v ?? 0 })}
                    min={-2000}
                    max={2000}
                    step={5}
                    size="sm"
                    suffix="ms"
                    ariaLabel="Audio offset against video"
                    className="w-28"
                  />
                  <p className="t-tertiary text-meta flex-1">
                    Lined up automatically. If the sound still runs early, raise this; if late, lower
                    it.
                  </p>
                </div>
              </section>
            </>
          )
        )}
        {fx.busy && (
          <div className="flex items-center gap-2 t-tertiary text-meta">
            <Spinner size={12} /> Working…
          </div>
        )}
      </div>
    </Drawer>
  );
};
