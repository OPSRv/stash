import { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';
import { Badge } from '../../shared/ui/Badge';
import { Card } from '../../shared/ui/Card';
import { CardGrid, PageCanvas } from '../../shared/ui/PageCanvas';
import { RadialGauge } from './RadialGauge';
import { Sparkline } from '../../shared/ui/Sparkline';
import { dashboardMetrics, type DashboardMetrics, type NetIface } from './api';
import { formatBytes } from './format';
import { usePausedInterval } from './usePausedInterval';

const HISTORY = 40;
const POLL_MS = 1500;

const formatUptime = (sec: number): string => {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};

/// Format per-second throughput. We stay in binary units for consistency
/// with `formatBytes` elsewhere — switching to decimal Mbps for the
/// network meter alone would confuse users comparing numbers across cards.
const formatRate = (bytesPerSec: number): string => `${formatBytes(Math.max(0, Math.round(bytesPerSec)))}/s`;

/// Ping latency → semantic status colour. This is status, not decoration,
/// so it keeps green / yellow / red through the shared tone tokens.
const pingColor = (ms: number): string =>
  ms < 30
    ? 'var(--color-success-fg)'
    : ms < 100
    ? 'var(--color-warning-fg)'
    : 'var(--color-danger-fg)';

const IFACE_LABEL: Record<NetIface['kind'], string> = {
  wifi: 'Wi-Fi',
  ethernet: 'Ethernet',
  vpn: 'VPN',
  loopback: 'Loopback',
  other: 'Network',
};

const WIFI_GLYPH =
  'M5 12a14 14 0 0 1 14 0M3 8a20 20 0 0 1 18 0M7 16a8 8 0 0 1 10 0';
const ETHERNET_GLYPH =
  'M3 7h18v8H3zM7 15v4M12 15v4M17 15v4';
const DEFAULT_GLYPH = 'M4 12h16';

type RateHistory = {
  rx: number[];
  tx: number[];
  rxRate: number;
  txRate: number;
};

const IfaceCard = ({
  iface,
  hist,
  ping,
}: {
  iface: NetIface;
  hist: RateHistory | undefined;
  ping: number | null;
}) => {
  const glyph =
    iface.kind === 'wifi'
      ? WIFI_GLYPH
      : iface.kind === 'ethernet'
      ? ETHERNET_GLYPH
      : DEFAULT_GLYPH;
  return (
    <Card
      rounded="card"
      padding="lg"
      className="flex-1 min-h-[220px] flex flex-col"
      headerIcon={<Glyph d={glyph} />}
      heading={
        <span className="flex items-center gap-2">
          {IFACE_LABEL[iface.kind]}
          {iface.is_primary && <Badge tone="accent" className="uppercase">primary</Badge>}
        </span>
      }
      subheading={iface.name}
      headerAction={
        iface.is_primary ? (
          <span className="t-tertiary text-meta tabular-nums">
            Ping 1.1.1.1 ·{' '}
            {ping !== null ? (
              <span style={{ color: pingColor(ping) }}>{ping.toFixed(1)} ms</span>
            ) : (
              'offline'
            )}
          </span>
        ) : undefined
      }
    >
      <div className="flex gap-8 tabular-nums">
        <div>
          <div className="t-tertiary text-meta">↓ Download</div>
          <div className="t-primary text-heading font-light">
            {hist ? formatRate(hist.rxRate) : '…'}
          </div>
        </div>
        <div>
          <div className="t-tertiary text-meta">↑ Upload</div>
          <div className="t-primary text-heading font-light">
            {hist ? formatRate(hist.txRate) : '…'}
          </div>
        </div>
      </div>
      {/* Download = accent area line; upload = muted dashed line. Both
          series share one box so they read as one chart. */}
      <div className="relative flex-1 min-h-[60px] mt-4">
        {hist && hist.rx.length >= 2 && (
          <>
            <div className="absolute inset-0">
              <Sparkline fluid values={hist.rx} label="Download rate over time" />
            </div>
            <div className="absolute inset-0">
              <Sparkline fluid values={hist.tx} color="var(--fg-faint)" dashed />
            </div>
          </>
        )}
      </div>
    </Card>
  );
};

const Glyph = ({ d, size = 18 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);

/// Hero card of the top row: title + accent glyph circle, one big light
/// numeral with a caption, and a radial gauge on the right.
const HeroGauge = ({
  title,
  glyph,
  ratio,
  value,
  caption,
  gaugeLabel,
}: {
  title: string;
  glyph: string;
  ratio?: number;
  value: ReactNode;
  caption: ReactNode;
  gaugeLabel?: string;
}) => (
  <Card rounded="card" padding="lg" heading={title} headerIcon={<Glyph d={glyph} />}>
    <div className="flex items-end justify-between gap-3">
      <div className="min-w-0">
        <div className="t-primary text-display tabular-nums truncate">{value}</div>
        <div className="mt-1 t-tertiary text-body tabular-nums truncate">{caption}</div>
      </div>
      {ratio !== undefined && (
        <RadialGauge value={ratio} size={84} thickness={10} label={gaugeLabel ?? ''} />
      )}
    </div>
  </Card>
);

const CPU_GLYPH = 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3';
const MEM_GLYPH = 'M3 7h18v10H3zM7 7v10M11 7v10M15 7v10M3 20h18';
const DISK_GLYPH = 'M12 3c5 0 8 1.5 8 3.5v11c0 2-3 3.5-8 3.5s-8-1.5-8-3.5v-11C4 4.5 7 3 12 3zM4 6.5c0 2 3 3.5 8 3.5s8-1.5 8-3.5';
const BATTERY_GLYPH = 'M3 8h14v8H3zM17 10h2v4h-2zM6 11h6';
const SYS_GLYPH = 'M3 13h4l3-8 4 14 3-6h4';

export const DashboardPanel = () => {
  const [m, setM] = useState<DashboardMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cpuHist = useRef<number[]>([]);
  const memHist = useRef<number[]>([]);
  /// Per-interface byte history keyed by iface name. We store cumulative
  /// rx/tx since kernel boot (what `netstat` returns) plus a derived
  /// per-second rate computed as (current - previous) / seconds_elapsed.
  const ifaceHist = useRef<
    Map<string, { lastRx: number; lastTx: number; lastAt: number; rx: number[]; tx: number[]; rxRate: number; txRate: number }>
  >(new Map());
  // Suppress repeated alerts — once a threshold has fired we wait until
  // the metric recovers (goes back below 80% of the threshold) before we
  // let it fire again. Prevents "CPU 91%" from notifying every 1.5 s.
  const alertState = useRef<{ cpu: boolean; mem: boolean; disk: boolean; battery: boolean }>({
    cpu: false,
    mem: false,
    disk: false,
    battery: false,
  });
  const [, tick] = useState(0);

  const fireAlert = useCallback(async (title: string, body: string) => {
    try {
      let granted = await isPermissionGranted();
      if (!granted) {
        const req = await requestPermission();
        granted = req === 'granted';
      }
      if (granted) sendNotification({ title, body });
    } catch {
      /* non-fatal */
    }
  }, []);

  const poll = useCallback(async () => {
    try {
      const next = await dashboardMetrics();
      setM(next);
      cpuHist.current = [...cpuHist.current, next.cpu_percent].slice(-HISTORY);
      memHist.current = [
        ...memHist.current,
        next.mem_pressure_percent,
      ].slice(-HISTORY);

      // Derive per-second rate as the delta since the previous poll. We
      // clamp at zero to handle counter resets (e.g. Wi-Fi reconnect).
      const now = Date.now();
      for (const iface of next.interfaces) {
        const prev = ifaceHist.current.get(iface.name);
        if (prev) {
          const dt = Math.max(0.001, (now - prev.lastAt) / 1000);
          const rxRate = Math.max(0, (iface.rx_bytes - prev.lastRx) / dt);
          const txRate = Math.max(0, (iface.tx_bytes - prev.lastTx) / dt);
          ifaceHist.current.set(iface.name, {
            lastRx: iface.rx_bytes,
            lastTx: iface.tx_bytes,
            lastAt: now,
            rx: [...prev.rx, rxRate].slice(-HISTORY),
            tx: [...prev.tx, txRate].slice(-HISTORY),
            rxRate,
            txRate,
          });
        } else {
          ifaceHist.current.set(iface.name, {
            lastRx: iface.rx_bytes,
            lastTx: iface.tx_bytes,
            lastAt: now,
            rx: [],
            tx: [],
            rxRate: 0,
            txRate: 0,
          });
        }
      }
      // Drop stats for interfaces that vanished (e.g. Wi-Fi turned off).
      const live = new Set(next.interfaces.map((i) => i.name));
      for (const name of Array.from(ifaceHist.current.keys())) {
        if (!live.has(name)) ifaceHist.current.delete(name);
      }

      // Threshold-driven toasts — use macOS notification centre so the
      // user sees them even when Stash popup is closed. Each condition
      // gets a one-shot latch; recovery resets it so a flapping signal
      // doesn't notify every tick.
      if (next.cpu_percent >= 90 && !alertState.current.cpu) {
        alertState.current.cpu = true;
        fireAlert('CPU under load', `${next.cpu_percent.toFixed(0)}% · load ${next.load_1m.toFixed(2)}`);
      } else if (next.cpu_percent < 72) {
        alertState.current.cpu = false;
      }
      if (next.mem_pressure_percent >= 90 && !alertState.current.mem) {
        alertState.current.mem = true;
        fireAlert('RAM critical', `Used ${next.mem_pressure_percent.toFixed(0)}%`);
      } else if (next.mem_pressure_percent < 72) {
        alertState.current.mem = false;
      }
      if (next.disk_total_bytes > 0) {
        const freePct = (next.disk_free_bytes / next.disk_total_bytes) * 100;
        if (freePct < 10 && !alertState.current.disk) {
          alertState.current.disk = true;
          fireAlert('Disk almost full', `${freePct.toFixed(0)}% remaining`);
        } else if (freePct >= 15) {
          alertState.current.disk = false;
        }
      }
      if (
        next.battery_percent !== null &&
        next.battery_percent < 20 &&
        next.battery_charging === false &&
        !alertState.current.battery
      ) {
        alertState.current.battery = true;
        fireAlert('Battery draining', `${next.battery_percent.toFixed(0)}%`);
      } else if (
        next.battery_percent === null ||
        next.battery_percent >= 30 ||
        next.battery_charging === true
      ) {
        alertState.current.battery = false;
      }

      tick((x) => x + 1);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [fireAlert]);
  usePausedInterval(poll, POLL_MS);

  const pct = (used: number, total: number) => (total > 0 ? used / total : 0);
  const diskRatio = m ? pct(m.disk_used_bytes, m.disk_total_bytes) : 0;

  return (
    <PageCanvas
      title="System overview"
      subtitle="Live metrics, updated every 1.5 s"
      actions={
        m ? (
          <span className="h-9 px-4 rounded-full inline-flex items-center gap-2 [background:var(--bg-pane)] t-secondary text-meta tabular-nums">
            <span aria-hidden className="w-2 h-2 rounded-full [background:var(--stash-accent)]" />
            Uptime: <span className="t-primary">{formatUptime(m.uptime_seconds)}</span>
          </span>
        ) : undefined
      }
    >
      {error && (
        <Card
          tone="danger"
          rounded="card"
          padding="lg"
          heading="Metrics unavailable"
          subheading={error}
        />
      )}

      <CardGrid cols={4}>
        <HeroGauge
          title="CPU"
          glyph={CPU_GLYPH}
          ratio={m ? Math.min(1, m.cpu_percent / 100) : 0}
          value={m ? `${m.cpu_percent.toFixed(0)}%` : '—'}
          caption={m ? `Load ${m.load_1m.toFixed(2)}` : 'Waiting for data'}
          gaugeLabel="CPU"
        />
        <HeroGauge
          title="Memory"
          glyph={MEM_GLYPH}
          ratio={m ? pct(m.mem_used_bytes, m.mem_total_bytes) : 0}
          value={m ? formatBytes(m.mem_used_bytes) : '—'}
          caption={
            m
              ? `of ${formatBytes(m.mem_total_bytes)} · pressure ${m.mem_pressure_percent.toFixed(0)}%`
              : 'Waiting for data'
          }
          gaugeLabel="RAM"
        />
        <HeroGauge
          title="Disk"
          glyph={DISK_GLYPH}
          ratio={diskRatio}
          value={m ? formatBytes(m.disk_free_bytes) : '—'}
          caption={m ? `free of ${formatBytes(m.disk_total_bytes)}` : 'Waiting for data'}
          gaugeLabel={m && m.disk_total_bytes > 0 ? `${(diskRatio * 100).toFixed(0)}%` : 'Disk'}
        />
        {m && m.battery_percent !== null ? (
          <HeroGauge
            title="Battery"
            glyph={BATTERY_GLYPH}
            ratio={(m.battery_percent ?? 0) / 100}
            value={`${(m.battery_percent ?? 0).toFixed(0)}%`}
            caption={m.battery_charging ? 'Charging · on power' : 'Discharging'}
            gaugeLabel={m.battery_charging ? 'AC' : 'BAT'}
          />
        ) : (
          <HeroGauge
            title="Processes"
            glyph={SYS_GLYPH}
            value={m ? m.process_count.toLocaleString() : '—'}
            caption="running"
          />
        )}
      </CardGrid>

      <CardGrid
        fill
        className="min-h-[440px]"
        style={{ gridTemplateColumns: 'minmax(0, 1.55fr) minmax(0, 1fr)' }}
      >
        <div className="min-h-0 flex flex-col gap-(--sp-gap)">
          <Card
            rounded="card"
            padding="lg"
            className="flex-1 min-h-[220px] flex flex-col"
            heading="CPU load"
            subheading="Last minute"
            headerAction={
              <span className="t-tertiary text-meta tabular-nums">
                <span className="t-primary text-heading font-light">
                  {m ? `${m.cpu_percent.toFixed(0)}` : '—'}
                </span>{' '}
                % now
              </span>
            }
          >
            <div className="flex-1 min-h-[80px]">
              <Sparkline fluid values={cpuHist.current} max={100} label="CPU usage over the last minute" />
            </div>
          </Card>
          {m && m.interfaces.length > 0 ? (
            m.interfaces
              .slice(0, 2)
              .map((iface) => (
                <IfaceCard
                  key={iface.name}
                  iface={iface}
                  hist={ifaceHist.current.get(iface.name)}
                  ping={m.ping_ms}
                />
              ))
          ) : (
            <Card
              rounded="card"
              padding="lg"
              className="flex-1 min-h-[160px]"
              heading="Network"
              subheading={m ? 'No active interfaces' : 'Waiting for data'}
              headerIcon={<Glyph d={WIFI_GLYPH} />}
            />
          )}
        </div>

        <div className="min-h-0 flex flex-col gap-(--sp-gap)">
          <Card
            rounded="card"
            padding="lg"
            className="flex-1 min-h-[200px] flex flex-col"
            heading="Memory pressure"
            subheading="Last minute"
            headerAction={
              <span className="t-tertiary text-meta tabular-nums">
                <span className="t-primary text-heading font-light">
                  {m ? m.mem_pressure_percent.toFixed(0) : '—'}
                </span>{' '}
                %
              </span>
            }
          >
            <div className="flex-1 min-h-[80px]">
              <Sparkline fluid values={memHist.current} max={100} label="Memory pressure over the last minute" />
            </div>
          </Card>
          <Card rounded="card" padding="lg" heading="System" headerIcon={<Glyph d={SYS_GLYPH} />}>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 tabular-nums">
              <div>
                <dt className="t-tertiary text-meta">Processes</dt>
                <dd className="t-primary text-title">
                  {m ? `${m.process_count.toLocaleString()} processes` : '—'}
                </dd>
              </div>
              <div>
                <dt className="t-tertiary text-meta">Load 1 / 5 / 15 min</dt>
                <dd className="t-primary text-title">
                  {m
                    ? `${m.load_1m.toFixed(2)} / ${m.load_5m.toFixed(2)} / ${m.load_15m.toFixed(2)}`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="t-tertiary text-meta">Free disk</dt>
                <dd className="t-primary text-title">{m ? formatBytes(m.disk_free_bytes) : '—'}</dd>
              </div>
              <div>
                <dt className="t-tertiary text-meta">Ping 1.1.1.1</dt>
                <dd className="text-title">
                  {m && m.ping_ms !== null ? (
                    <span style={{ color: pingColor(m.ping_ms) }}>{m.ping_ms.toFixed(1)} ms</span>
                  ) : (
                    <span className="t-tertiary">{m ? 'offline' : '—'}</span>
                  )}
                </dd>
              </div>
            </dl>
          </Card>
        </div>
      </CardGrid>
    </PageCanvas>
  );
};
