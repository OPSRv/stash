import { useEffect, useMemo, useState } from 'react';
import { Badge } from '../../../shared/ui/Badge';
import { Button } from '../../../shared/ui/Button';
import { Drawer } from '../../../shared/ui/Drawer';
import { IconButton } from '../../../shared/ui/IconButton';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { ProgressBar } from '../../../shared/ui/ProgressBar';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { SearchInput } from '../../../shared/ui/SearchInput';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Select } from '../../../shared/ui/Select';
import { Spinner } from '../../../shared/ui/Spinner';
import { Toggle } from '../../../shared/ui/Toggle';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloseIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  TrashIcon,
} from '../../../shared/ui/icons';
import { fxDevices, fxPlugins } from '../api';
import type { FxChannel, FxDevices, FxPlugin, FxSlot } from './fx.types';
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
  <div className="group fx-slot flex items-center gap-2 px-2 py-1.5" data-bypassed={slot.bypass || undefined}>
    <span className="t-tertiary text-meta tabular-nums w-4 shrink-0 text-right">{index + 1}</span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5">
        <span className="t-primary text-body truncate">{slot.name || 'Plugin'}</span>
        <Badge tone="neutral">{slot.format === 'au' ? 'AU' : 'VST3'}</Badge>
      </div>
      {error ? (
        <p className="text-meta text-[color:var(--color-danger-fg)] truncate">
          {error}
        </p>
      ) : (
        slot.vendor && <p className="t-tertiary text-meta truncate">{slot.vendor}</p>
      )}
    </div>
    <div className="fx-slot-actions flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
      <IconButton title="Move up" disabled={index === 0} onClick={() => void fx.move(slot.key, index - 1)}>
        <ArrowUpIcon size={13} />
      </IconButton>
      <IconButton
        title="Move down"
        disabled={index === count - 1}
        onClick={() => void fx.move(slot.key, index + 1)}
      >
        <ArrowDownIcon size={13} />
      </IconButton>
      <IconButton title="Remove from chain" tone="danger" onClick={() => void fx.remove(slot.key)}>
        <TrashIcon size={13} />
      </IconButton>
    </div>
    <IconButton
      title={active ? 'Open plugin window' : 'Turn FX on to open the plugin window'}
      disabled={!active || Boolean(error)}
      onClick={() => void fx.openEditor(slot.key)}
    >
      <SlidersIcon size={14} />
    </IconButton>
    <Toggle
      checked={!slot.bypass}
      onChange={(on) => void fx.bypass(slot.key, !on)}
      label={slot.bypass ? `Enable ${slot.name}` : `Bypass ${slot.name}`}
    />
  </div>
);

const PluginBrowser = ({ fx, onDone }: { fx: FxController; onDone: () => void }) => {
  const [plugins, setPlugins] = useState<FxPlugin[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [query, setQuery] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const load = (rescan: boolean) => {
    setScanning(true);
    setErr(null);
    fxPlugins(rescan)
      .then(setPlugins)
      .catch((e) => setErr(String(e)))
      .finally(() => setScanning(false));
  };
  useEffect(() => load(false), []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = plugins ?? [];
    return q
      ? list.filter((p) => `${p.vendor} ${p.name}`.toLowerCase().includes(q))
      : list;
  }, [plugins, query]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="Search installed effects"
          compact
          autoFocus
        />
        <IconButton title="Rescan plugin folders" disabled={scanning} onClick={() => load(true)}>
          <RefreshIcon size={14} />
        </IconButton>
        <IconButton title="Close plugin list" onClick={onDone}>
          <CloseIcon size={13} />
        </IconButton>
      </div>
      {scanning && (
        <div className="flex items-center gap-2 t-secondary text-meta px-1">
          <Spinner size={12} /> Scanning plugins — each one is checked in isolation, this can take a
          minute.
        </div>
      )}
      {err && <p className="text-meta text-[color:var(--color-danger-fg)] px-1">{err}</p>}
      {!scanning && plugins && shown.length === 0 && (
        <p className="t-tertiary text-meta px-1">
          {plugins.length === 0
            ? 'No VST3 or Audio Unit effects found. Install some, then rescan.'
            : 'Nothing matches.'}
        </p>
      )}
      <div className="fx-browser flex flex-col overflow-y-auto">
        {shown.map((p) => (
          <button
            key={`${p.format}:${p.uid}`}
            type="button"
            className="fx-browser-row ring-focus flex items-center gap-2 px-2 py-1 text-left"
            onClick={() => {
              void fx.add(p).then((ok) => ok && onDone());
            }}
          >
            <PlusIcon size={12} className="t-tertiary shrink-0" />
            <span className="t-primary text-body truncate flex-1">{p.name}</span>
            <span className="t-tertiary text-meta truncate max-w-[40%]">{p.vendor}</span>
            <Badge tone="neutral">{p.format === 'au' ? 'AU' : 'VST3'}</Badge>
          </button>
        ))}
      </div>
    </div>
  );
};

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
          <div className="fx-section flex flex-col gap-3">
            <p className="t-secondary text-body">
              Plugins run in a separate low-latency audio engine, so a misbehaving plugin can never
              take Stash down. It's a one-time download (a few MB).
            </p>
            {fx.install ? (
              <ProgressBar
                value={fx.install.total ? fx.install.received / fx.install.total : 0}
                ariaLabel="Downloading the plugin host"
              />
            ) : (
              <Button tone="accent" variant="solid" onClick={() => void fx.doInstall()}>
                Install plugin host
              </Button>
            )}
          </div>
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
                {browsing && <PluginBrowser fx={fx} onDone={() => setBrowsing(false)} />}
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
