import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '../../shared/ui/Badge';
import { Card } from '../../shared/ui/Card';
import { Checkbox } from '../../shared/ui/Checkbox';
import { Kbd } from '../../shared/ui/Kbd';
import { RangeSlider } from '../../shared/ui/RangeSlider';
import { SegmentedControl, type SegmentOption } from '../../shared/ui/SegmentedControl';
import { Toggle } from '../../shared/ui/Toggle';
import { Tooltip } from '../../shared/ui/Tooltip';
import {
  KELVIN_MAX,
  KELVIN_MIN,
  LIGHT_HOTKEY,
  THICKNESS_MAX,
  THICKNESS_MIN,
  lightDisplays,
  lightGet,
  lightOff,
  lightOn,
  lightSet,
  onLightState,
  type LightDisplay,
  type LightSettings,
  type LightShape,
  type LightSnapshot,
} from './api';
import './light.css';

const KELVIN_PRESETS = [2700, 3200, 4300, 5600, 6500] as const;
const KELVIN_PRESET_TITLES: Record<number, string> = {
  2700: 'Warm tungsten',
  3200: 'Studio tungsten',
  4300: 'Neutral',
  5600: 'Daylight (camera default)',
  6500: 'Cool daylight',
};

const SHAPE_OPTIONS: ReadonlyArray<SegmentOption<LightShape>> = [
  { value: 'full', label: 'Full', title: 'Whole screen' },
  { value: 'frame', label: 'Frame', title: 'Border around the screen — softer, keeps the middle usable' },
  { value: 'left', label: 'Left', title: 'Left half — side light' },
  { value: 'right', label: 'Right', title: 'Right half — side light' },
];

/** Live updates while dragging a slider: at most one IPC per frame-ish. */
const SEND_INTERVAL_MS = 50;

type Patch = Partial<LightSettings>;

/** Studio's Light section: master switch, displays, intensity, colour
 *  temperature, shape, boost and auto-with-REC. Every change applies live
 *  (throttled) and persists in Rust. */
export const LightPanel = () => {
  const [snap, setSnap] = useState<LightSnapshot | null>(null);
  const [displays, setDisplays] = useState<LightDisplay[]>([]);
  const pending = useRef<Patch>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSent = useRef(0);

  const refreshDisplays = useCallback(() => {
    void lightDisplays()
      .then(setDisplays)
      .catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    void lightGet()
      .then((s) => {
        if (alive) setSnap(s);
      })
      .catch(() => {});
    refreshDisplays();
    // Monitors come and go; re-list when the popup comes back.
    window.addEventListener('focus', refreshDisplays);
    const un = onLightState((s) => {
      // Rust echoes every change; while a throttled send is pending keep the
      // optimistic values so sliders don't jump back mid-drag.
      if (Object.keys(pending.current).length === 0) setSnap(s);
      else setSnap({ ...s, settings: { ...s.settings, ...pending.current } });
    });
    return () => {
      alive = false;
      window.removeEventListener('focus', refreshDisplays);
      void un.then((f) => f()).catch(() => {});
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refreshDisplays]);

  const flush = useCallback(() => {
    timer.current = null;
    const patch = pending.current;
    pending.current = {};
    if (Object.keys(patch).length === 0) return;
    lastSent.current = Date.now();
    void lightSet(patch).catch(() => {});
  }, []);

  const update = useCallback(
    (patch: Patch) => {
      setSnap((s) => (s ? { ...s, settings: { ...s.settings, ...patch } } : s));
      pending.current = { ...pending.current, ...patch };
      if (timer.current) return;
      const wait = Math.max(0, SEND_INTERVAL_MS - (Date.now() - lastSent.current));
      timer.current = setTimeout(flush, wait);
    },
    [flush],
  );

  const setOn = (on: boolean) => {
    setSnap((s) => (s ? { ...s, on } : s));
    void (on ? lightOn() : lightOff()).catch(() => {});
  };

  const mainId = displays.find((d) => d.main)?.id;
  // Effective selection: connected picks, or the main display when none.
  const lit = useMemo(() => {
    const picked = (snap?.settings.displays ?? []).filter((id) => displays.some((d) => d.id === id));
    return picked.length > 0 ? picked : mainId !== undefined ? [mainId] : [];
  }, [snap?.settings.displays, displays, mainId]);

  if (!snap) return null;
  const s = snap.settings;
  const boostAvailable = displays.some((d) => lit.includes(d.id) && d.supportsBrightness);

  const toggleDisplay = (id: number, checked: boolean) => {
    const next = checked ? [...lit.filter((x) => x !== id), id] : lit.filter((x) => x !== id);
    if (next.length === 0) return; // keep at least one display lit
    update({ displays: next });
  };

  return (
    <Card rounded="card" padding="lg" ariaLabel="Fill light" className="light-panel flex flex-col gap-4 text-body">
      {/* Narrow cards: the hotkey hint wraps under the switch. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Toggle checked={snap.on} onChange={setOn} label="Fill light" />
        <span className="font-medium">{snap.on ? (snap.auto ? 'On · auto' : 'On') : 'Off'}</span>
        <span className="t-tertiary ml-auto flex items-center gap-1.5 text-meta">
          <Kbd>{LIGHT_HOTKEY}</Kbd> toggle · <Kbd>Esc</Kbd> off
        </span>
      </div>

      <fieldset className="flex flex-col gap-1.5">
        <legend className="t-tertiary mb-1 text-meta">Displays</legend>
        {displays.map((d) => {
          const checked = lit.includes(d.id);
          return (
            <div key={d.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <Checkbox
                size="sm"
                checked={checked}
                disabled={checked && lit.length === 1}
                onChange={(c) => toggleDisplay(d.id, c)}
                label={d.name}
              />
              {d.main && <Badge tone="accent">main</Badge>}
              <span className="t-tertiary text-meta tabular-nums">
                {Math.round(d.width)}×{Math.round(d.height)}
              </span>
              {s.boost && checked && !d.supportsBrightness && (
                <Tooltip label="This display's brightness can't be controlled — boost is skipped here">
                  <span className="t-tertiary ml-auto text-meta" tabIndex={0}>
                    no boost
                  </span>
                </Tooltip>
              )}
            </div>
          );
        })}
      </fieldset>

      <label className="flex flex-col gap-1">
        <span className="flex items-center justify-between text-meta">
          <span className="t-tertiary">Brightness</span>
          <span className="tabular-nums">{s.brightness}%</span>
        </span>
        <RangeSlider
          value={s.brightness}
          min={0}
          max={100}
          label="Light brightness"
          onChange={(v) => update({ brightness: v })}
        />
      </label>

      <div className="flex flex-col gap-1">
        <span className="flex items-center justify-between text-meta">
          <span className="t-tertiary">Temperature</span>
          <span className="tabular-nums">{s.kelvin} K</span>
        </span>
        <RangeSlider
          value={s.kelvin}
          min={KELVIN_MIN}
          max={KELVIN_MAX}
          step={50}
          showFill={false}
          className="light-kelvin-range"
          label="Light colour temperature"
          onChange={(v) => update({ kelvin: v })}
        />
        <SegmentedControl
          size="sm"
          ariaLabel="Temperature presets"
          className="w-full [&>*]:flex-1"
          value={String(s.kelvin)}
          onChange={(v) => update({ kelvin: Number(v) })}
          options={KELVIN_PRESETS.map((k) => ({
            value: String(k),
            label: `${k}`,
            title: `${k} K — ${KELVIN_PRESET_TITLES[k]}`,
          }))}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="t-tertiary text-meta">Shape</span>
        <SegmentedControl
          size="sm"
          ariaLabel="Light shape"
          className="w-full [&>*]:flex-1"
          value={s.shape}
          onChange={(shape) => update({ shape })}
          options={SHAPE_OPTIONS}
        />
        {s.shape === 'frame' && (
          <label className="flex items-center gap-2 text-meta">
            <span className="t-secondary shrink-0">Thickness</span>
            <RangeSlider
              value={s.frameThickness}
              min={THICKNESS_MIN}
              max={THICKNESS_MAX}
              step={4}
              label="Frame thickness"
              onChange={(v) => update({ frameThickness: v })}
            />
            <span className="w-12 shrink-0 text-right tabular-nums">{s.frameThickness} pt</span>
          </label>
        )}
      </div>

      <div className="flex items-center gap-3">
        <Toggle checked={s.boost} onChange={(boost) => update({ boost })} label="Boost display brightness" />
        <div className="flex min-w-0 flex-col">
          <span>Boost</span>
          <span className="t-tertiary text-meta">
            {boostAvailable
              ? 'Display brightness to max while lit, restored after'
              : 'Not available on the selected displays'}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <Toggle
          checked={s.autoWithRec}
          onChange={(autoWithRec) => update({ autoWithRec })}
          label="Auto with recording"
        />
        <div className="flex min-w-0 flex-col">
          <span>Auto with REC</span>
          <span className="t-tertiary text-meta">On when a take starts, off after Stop</span>
        </div>
      </div>
      <div className="pl-14">
        <Checkbox
          size="sm"
          checked={s.autoAtCountIn}
          disabled={!s.autoWithRec}
          onChange={(autoAtCountIn) => update({ autoAtCountIn })}
          label="Start at count-in"
        />
      </div>
    </Card>
  );
};
