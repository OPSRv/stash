import { useEffect, useState } from 'react';
import {
  oledSendText,
  oledSetEnabled,
  oledSetPort,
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

const parsePort = (raw: string): number | null => {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
};

const deviceLine = (s: OledStatus): string =>
  ['Listening', 'Device online', s.device_ip, s.device_fw && `fw ${s.device_fw}`]
    .filter(Boolean)
    .join(' · ');

/// Settings → General → OLED display: the ESP32 status screen that
/// mirrors Pomodoro / Metronome / Drums / Music (else clock + CPU/RAM).
/// Stash serves frames; the device polls. All state lives in Rust
/// (`oled` module); this only drives it.
export const OledSection = () => {
  const [status, setStatus] = useState<OledStatus | null>(null);
  const [port, setPort] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    oledStatus()
      .then((s) => {
        setStatus(s);
        setPort(String(s.port));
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

  const commitPort = () => {
    if (!status) return;
    const next = parsePort(port.trim());
    if (next === null) {
      setError('Port must be a number from 1 to 65535.');
      setPort(String(status.port));
      return;
    }
    if (next === status.port) return;
    void run(() => oledSetPort(next)).then((ok) => {
      if (!ok) setPort(String(status.port));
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

  const badge = !status.enabled ? (
    <Badge tone="neutral">Off</Badge>
  ) : status.bind_error ? (
    <Badge tone="danger">Bind error</Badge>
  ) : status.device_online ? (
    <Badge tone="success">Device online</Badge>
  ) : (
    <Badge tone="neutral">Waiting for device</Badge>
  );

  const connectionDescription = !status.enabled
    ? 'Turn on the status display to start serving frames.'
    : status.bind_error
      ? `Bind error on port ${status.port}: ${status.bind_error}`
      : status.device_online
        ? deviceLine(status)
        : `Listening on port ${status.port} · Waiting for device…`;

  const pollUrl = `http://${status.lan_ip ?? '<this Mac’s LAN IP>'}:${status.port}/oled/screen`;

  return (
    <SettingsSection label="OLED DISPLAY">
      <SettingRow
        title="Status display"
        description="Serves what Stash is doing to an ESP32 OLED over Wi-Fi."
        control={
          <Toggle
            checked={status.enabled}
            onChange={(v) => void run(() => oledSetEnabled(v))}
            label="OLED status display"
          />
        }
      />
      <SettingRow
        title="Port"
        description={`Device polls ${pollUrl}`}
        control={
          <Input
            size="sm"
            className="w-[90px]"
            value={port}
            inputMode="numeric"
            spellCheck={false}
            aria-label="OLED server port"
            onChange={(e) => setPort(e.target.value)}
            onBlur={commitPort}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitPort();
              if (e.key === 'Escape') setPort(String(status.port));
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
            ? 'Sent — the device shows it for 15 seconds on its next poll.'
            : status.enabled
              ? 'Shows a test message on the device for 15 seconds.'
              : 'Turn on the status display first.'
        }
        control={
          <Button
            size="sm"
            variant="soft"
            onClick={() => void sendTest()}
            loading={sending}
            disabled={sending || !status.enabled}
          >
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
