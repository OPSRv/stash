import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '../../shared/ui/Badge';
import { Button } from '../../shared/ui/Button';
import { RangeSlider } from '../../shared/ui/RangeSlider';
import { Spinner } from '../../shared/ui/Spinner';
import { Card } from '../../shared/ui/Card';
import { EmptyState } from '../../shared/ui/EmptyState';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { ConfirmDialog } from '../../shared/ui/ConfirmDialog';
import { useToast } from '../../shared/ui/Toast';
import {
  listHardwareDisplays,
  powerOffDisplay,
  powerOnDisplay,
  setDisplayBrightness,
  sleepDisplays,
  type DisplayDevice,
} from './api';

const MoonIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
  </svg>
);
const SunIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
  </svg>
);
const PowerIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M18.36 6.64a9 9 0 1 1-12.72 0M12 2v10" />
  </svg>
);

type BrightnessSliderProps = {
  value: number;
  onChange: (v: number) => void;
  onCommit: (v: number) => void;
  disabled?: boolean;
  note?: string;
};

const BrightnessSlider = ({ value, onChange, onCommit, disabled, note }: BrightnessSliderProps) => {
  const pct = Math.round(value * 100);
  return (
    <div>
      <div className="flex items-center gap-2">
        <SunIcon />
        {/* Wrap in a div so pointer-up / key-up bubble up for commit */}
        <div
          className="flex-1"
          onPointerUp={(e) => {
            const input = e.currentTarget.querySelector('input');
            if (input) onCommit(Number(input.value) / 100);
          }}
          onKeyUp={(e) => {
            const input = e.currentTarget.querySelector('input');
            if (input) onCommit(Number(input.value) / 100);
          }}
        >
          <RangeSlider
            value={pct}
            min={0}
            max={100}
            step={1}
            label="Brightness"
            disabled={disabled}
            onChange={(v) => onChange(v / 100)}
            className="w-full"
          />
        </div>
        <span className="t-primary text-heading font-light tabular-nums w-[72px] text-right">
          {pct}%
        </span>
      </div>
      {note && <div className="t-tertiary text-meta mt-1">{note}</div>}
    </div>
  );
};

const DisplayCard = ({
  d,
  alone,
  powering,
  onChangeBrightness,
  onCommitBrightness,
  onPowerOff,
  onPowerOn,
}: {
  d: DisplayDevice;
  alone: boolean;
  powering: boolean;
  onChangeBrightness: (id: number, v: number) => void;
  onCommitBrightness: (id: number, v: number) => void;
  onPowerOff: (d: DisplayDevice) => void;
  onPowerOn: (d: DisplayDevice) => void;
}) => {
  const off = d.mirrors !== 0;
  // Brightness slider is always interactive when the display is on: for
  // built-in / Studio Display we drive DisplayServices; for everything else
  // we fall back to DDC/CI. The backend picks the right channel, so the UI
  // never needs to grey the slider out based on capability reporting — which
  // lies on many USB-C docks anyway.
  const brightness = d.brightness ?? 0.7;
  const sliderDisabled = off;
  const note = !d.supports_brightness && !off
    ? 'Panel does not respond to DisplayServices or DDC — change may have no effect.'
    : undefined;

  // NB: `overflow-hidden` is *not* on the outer card any more — if it were,
  // any dropdown/popup (e.g. the resolution Select below) would get clipped
  // and render underneath the card. Instead we move the clip onto a
  // dedicated child that only wraps the decorative glow, so visual effects
  // stay bounded while popovers escape freely.
  return (
    <div className="relative rounded-[var(--r-card)] p-(--sp-card) [background:var(--bg-pane)]">
      <div className="relative flex items-center gap-4 mb-6">
        <div
          aria-hidden
          className={`shrink-0 w-14 h-10 rounded-md relative [box-shadow:inset_0_0_0_1.5px_currentColor] ${
            off ? 't-ghost' : 'accent-fg [background:var(--accent-fog)]'
          }`}
        >
          <div className="absolute left-1/2 -translate-x-1/2 -bottom-1 w-5 h-1 rounded-b [background:currentColor] opacity-60" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <div className="t-primary text-title font-medium truncate">{d.name}</div>
            {d.is_main && (
              <Badge tone="neutral">main</Badge>
            )}
            {d.is_builtin && (
              <Badge tone="neutral">built-in</Badge>
            )}
            {off && (
              <Badge tone="danger">off</Badge>
            )}
          </div>
          <div className="t-tertiary text-meta">
            {d.is_builtin ? 'Built-in' : 'External'} · ID {d.id}
          </div>
        </div>
        {off ? (
          <Button
            size="sm"
            variant="solid"
            tone="success"
            leadingIcon={<PowerIcon />}
            onClick={() => onPowerOn(d)}
            loading={powering}
          >
            Turn on
          </Button>
        ) : (
          <Button
            size="sm"
            variant="soft"
            tone="danger"
            leadingIcon={<PowerIcon />}
            onClick={() => onPowerOff(d)}
            loading={powering}
            disabled={alone}
            title={
              alone
                ? 'At least one other display is needed as a mirror target'
                : d.is_main
                ? 'Turn off main display (another will become main)'
                : 'Turn off this display'
            }
          >
            Turn off
          </Button>
        )}
      </div>

      <BrightnessSlider
        value={brightness}
        onChange={(v) => onChangeBrightness(d.id, v)}
        onCommit={(v) => onCommitBrightness(d.id, v)}
        disabled={sliderDisabled}
        note={note}
      />
    </div>
  );
};

export const DisplaysPanel = () => {
  const [displays, setDisplays] = useState<DisplayDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [pendingOff, setPendingOff] = useState<DisplayDevice | null>(null);
  const { toast } = useToast();

  const refresh = useCallback(async () => {
    try {
      setDisplays(await listHardwareDisplays());
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    refresh();
    // Re-poll every 3 s so external changes (e.g. user plugs monitor,
    // System Settings changes layout) are reflected without a manual refresh.
    const id = window.setInterval(refresh, 3000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const masterId = useMemo(() => {
    if (!displays) return null;
    const main = displays.find((d) => d.is_main && d.mirrors === 0);
    return main?.id ?? displays.find((d) => d.mirrors === 0)?.id ?? null;
  }, [displays]);

  const handleChangeBrightness = useCallback((id: number, v: number) => {
    setDisplays((prev) =>
      prev ? prev.map((d) => (d.id === id ? { ...d, brightness: v } : d)) : prev,
    );
  }, []);

  const handleCommitBrightness = useCallback(
    async (id: number, v: number) => {
      try {
        await setDisplayBrightness(id, v);
      } catch (e) {
        toast({
          title: 'Failed to change brightness',
          description: String(e),
          variant: 'error',
        });
        refresh();
      }
    },
    [toast, refresh],
  );

  const handlePowerOn = useCallback(
    async (d: DisplayDevice) => {
      setBusyId(d.id);
      try {
        await powerOnDisplay(d.id);
        toast({ title: 'Display turned on', variant: 'success' });
        await refresh();
      } catch (e) {
        toast({ title: 'Failed to turn on', description: String(e), variant: 'error' });
      } finally {
        setBusyId(null);
      }
    },
    [refresh, toast],
  );

  const confirmPowerOff = useCallback(async () => {
    if (!pendingOff || masterId === null) {
      setPendingOff(null);
      return;
    }
    const target = pendingOff;
    setPendingOff(null);
    setBusyId(target.id);
    try {
      await powerOffDisplay(target.id, masterId);
      toast({
        title: 'Display turned off',
        description: 'Use the Turn on button next to this display to re-enable it',
        variant: 'success',
      });
      await refresh();
    } catch (e) {
      toast({ title: 'Failed to turn off', description: String(e), variant: 'error' });
    } finally {
      setBusyId(null);
    }
  }, [pendingOff, masterId, refresh, toast]);

  const handleSleepAll = useCallback(async () => {
    try {
      await sleepDisplays();
      toast({ title: 'Displays sleeping', variant: 'success' });
    } catch (e) {
      toast({ title: 'Failed', description: String(e), variant: 'error' });
    }
  }, [toast]);

  return (
    <PageCanvas
      title="Displays"
      subtitle="Brightness via DisplayServices or DDC/CI · turning off the main display makes another one main automatically."
      actions={
        <Button
          variant="solid"
          tone="neutral"
          size="md"
          leadingIcon={<MoonIcon />}
          onClick={handleSleepAll}
        >
          Sleep all
        </Button>
      }
    >
      {(error || !displays || displays.length === 0) && (
        <Card rounded="card" padding="lg" className="min-h-[280px] flex items-center justify-center">
          {error ? (
            <EmptyState title="Displays unavailable" description={error} />
          ) : !displays ? (
            <Spinner />
          ) : (
            <EmptyState title="No displays found" />
          )}
        </Card>
      )}
      {!error && displays && displays.length > 0 && (
        <CardGrid minItem={380}>
          {displays.map((d) => (
            <DisplayCard
              key={d.id}
              d={d}
              alone={displays.length < 2}
              powering={busyId === d.id}
              onChangeBrightness={handleChangeBrightness}
              onCommitBrightness={handleCommitBrightness}
              onPowerOff={setPendingOff}
              onPowerOn={handlePowerOn}
            />
          ))}
        </CardGrid>
      )}

      <ConfirmDialog
        open={pendingOff !== null}
        title="Turn off this display?"
        description={
          pendingOff
            ? `${pendingOff.name}${pendingOff.is_main ? ' (main — another display will become main first)' : ''} will be programmatically turned off: brightness drops to 0, the external monitor enters DPMS sleep, and macOS stops sending windows there. Current brightness is saved and restored when turned back on.`
            : undefined
        }
        confirmLabel="Turn off"
        tone="danger"
        onConfirm={confirmPowerOff}
        onCancel={() => setPendingOff(null)}
      />
    </PageCanvas>
  );
};
