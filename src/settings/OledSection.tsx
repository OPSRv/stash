import { useEffect, useState } from 'react';
import {
  oledSendText,
  oledSetEnabled,
  oledSetHost,
  oledStatus,
  onOledStatus,
  type OledStatus,
} from '../modules/oled/api';
import { Badge } from '../shared/ui/Badge';
import { Button } from '../shared/ui/Button';
import { Input } from '../shared/ui/Input';
import { Toggle } from '../shared/ui/Toggle';
import { SettingRow } from './SettingRow';
import { SettingsSection } from './SettingsLayout';

const deviceLine = (s: OledStatus): string => {
  const d = s.device;
  if (!d) return s.host;
  return [d.name ?? s.host, d.fw && `fw ${d.fw}`, d.ip, d.rssi != null && `${d.rssi} dBm`]
    .filter(Boolean)
    .join(' · ');
};

/// Settings → General → OLED display: the ESP32 status screen that
/// mirrors Pomodoro / Metronome / Drums / Music (else clock + CPU/RAM).
/// All state lives in Rust (`oled` module); this only drives it.
export const OledSection = () => {
  const [status, setStatus] = useState<OledStatus | null>(null);
  const [host, setHost] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    oledStatus()
      .then((s) => {
        setStatus(s);
        setHost(s.host);
      })
      .catch((e) => setError(String(e)));
    const un = onOledStatus(setStatus);
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, []);

  const run = async (op: () => Promise<OledStatus>) => {
    setError(null);
    try {
      setStatus(await op());
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  };

  const commitHost = () => {
    const next = host.trim();
    if (!status || next === status.host) return;
    void run(() => oledSetHost(next)).then((ok) => {
      if (!ok) setHost(status.host);
    });
  };

  const sendTest = async () => {
    setSending(true);
    setSent(false);
    const ok = await run(() => oledSendText('Hello from Stash', 'TEST'));
    setSending(false);
    setSent(ok);
  };

  if (!status) return null;

  const badge = status.connected ? (
    <Badge tone="success">Connected</Badge>
  ) : status.last_error ? (
    <Badge tone="danger">Offline</Badge>
  ) : (
    <Badge tone="neutral">{status.enabled ? 'Connecting…' : 'Off'}</Badge>
  );

  const connectionDescription = status.connected
    ? deviceLine(status)
    : status.last_error
      ? `${status.host}: ${status.last_error}`
      : status.enabled
        ? `Waiting for ${status.host}…`
        : 'Turn on the status display to start pushing frames.';

  return (
    <SettingsSection label="OLED DISPLAY">
      <SettingRow
        title="Status display"
        description="Pushes what Stash is doing to an ESP32 OLED over Wi-Fi."
        control={
          <Toggle
            checked={status.enabled}
            onChange={(v) => void run(() => oledSetEnabled(v))}
            label="OLED status display"
          />
        }
      />
      <SettingRow
        title="Device address"
        description="Hostname or IP of the display, e.g. stash-oled.local or 192.168.1.42."
        control={
          <Input
            size="sm"
            className="w-[180px]"
            value={host}
            spellCheck={false}
            aria-label="OLED device address"
            onChange={(e) => setHost(e.target.value)}
            onBlur={commitHost}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitHost();
              if (e.key === 'Escape') setHost(status.host);
            }}
          />
        }
      />
      <SettingRow
        title="Connection"
        description={connectionDescription}
        control={<span aria-live="polite">{badge}</span>}
      />
      <SettingRow
        title="Send test"
        description={
          sent
            ? 'Sent — the device shows it for 15 seconds.'
            : 'Shows a test message for 15 seconds, even while the display is off.'
        }
        control={
          <Button size="sm" variant="soft" onClick={() => void sendTest()} loading={sending} disabled={sending}>
            Send test
          </Button>
        }
      />
      {error && (
        <div className="t-danger text-meta pb-2" role="alert">
          {error}
        </div>
      )}
    </SettingsSection>
  );
};
