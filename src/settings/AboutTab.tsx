import { useEffect, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { Button } from '../shared/ui/Button';
import { Card } from '../shared/ui/Card';
import { Badge } from '../shared/ui/Badge';
import { Kbd } from '../shared/ui/Kbd';
import { modules } from '../modules/registry';
import { TAB_ICONS } from '../shell/tabIcons';
import { SettingsTab } from './SettingsLayout';
import { UpdateCheckRow } from './UpdateCheckRow';
import logoUrl from '../../logo.svg?url';

const GITHUB_URL = 'https://github.com/OPSRv/stash';

const pillars = [
  {
    title: 'UI/UX',
    body: 'Predictable, focus never gets lost, instant feedback.',
  },
  {
    title: 'Modularity',
    body: 'Every tab is standalone, with its own API, tests and lazy popup view.',
  },
  {
    title: 'Performance',
    body: 'Lazy tabs, prefetch on hover, bundle stubs for heavy deps.',
  },
];

/// Pulled from CLAUDE.md / package.json so this card stays honest. The
/// labels stay short — this is a mood line, not an SBOM.
const stack = ['Tauri 2', 'React 19', 'TypeScript', 'Rust'];

const openUrl = (url: string) => {
  import('@tauri-apps/plugin-opener')
    .then(({ openUrl: open }) => open(url))
    .catch((e) => console.error('open url failed', e));
};

const moduleCount = modules.length;

/// Settings is its own gear — listing it again in the module grid would be
/// duplicate noise. Same for `system` (no popup view, only tray actions).
const showcaseModules = modules
  .filter((m) => m.id !== 'settings' && TAB_ICONS[m.id])
  .sort((a, b) => (a.tabShortcutDigit ?? 99) - (b.tabShortcutDigit ?? 99));

export const AboutTab = () => {
  const [version, setVersion] = useState('…');

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  return (
    <SettingsTab layout="single">
      <div className="flex flex-col gap-(--sp-gap)">
        <Card padding="lg" rounded="card" className="relative overflow-hidden">
          <div className="relative flex items-start gap-3">
            <img
              src={logoUrl}
              alt=""
              width={44}
              height={44}
              className="shrink-0 rounded-xl"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <div className="t-primary text-heading font-semibold tracking-tight">Stash</div>
                <Badge tone="accent">v{version}</Badge>
              </div>
              <div className="t-secondary text-meta mt-0.5">
                macOS menubar multitool — a deliberate Frankenstein for small tasks.
              </div>
              <div className="t-tertiary text-meta mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="inline-flex items-center gap-0.5">
                  <Kbd>⌘</Kbd>
                  <Kbd>⇧</Kbd>
                  <Kbd>V</Kbd>
                </span>
                <span>toggle</span>
              </div>
            </div>
          </div>
        </Card>

        <div className="grid grid-cols-4 gap-(--sp-gap)">
          {[
            { value: String(moduleCount), label: 'modules' },
            { value: '100%', label: 'offline' },
            { value: '0', label: 'telemetry' },
            { value: '920×640', label: 'popup' },
          ].map((s) => (
            <Card key={s.label} padding="lg" rounded="card">
              <div className="t-primary text-display tabular-nums">{s.value}</div>
              <div className="t-tertiary text-meta">{s.label}</div>
            </Card>
          ))}
        </div>

        <Card padding="lg" rounded="card" heading="Modules" subheading="Click to open the tab">
          <div className="grid grid-cols-9 gap-2">
            {showcaseModules.map((m) => {
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent('stash:navigate', { detail: m.id }),
                    )
                  }
                  title={
                    m.tabShortcutDigit
                      ? `${m.title} · ⌘⌥${m.tabShortcutDigit}`
                      : m.title
                  }
                  className="group relative flex flex-col items-center gap-1.5 rounded-[var(--r-card-inner)] py-3 px-1 [background:var(--bg-elev)] transition-colors hover:[background:var(--color-surface-muted)] ring-focus"
                >
                  <span className="inline-flex h-5 w-5 items-center justify-center t-secondary">
                    {TAB_ICONS[m.id]}
                  </span>
                  <span className="t-secondary text-meta truncate max-w-full">
                    {m.title}
                  </span>
                  {typeof m.tabShortcutDigit === 'number' && (
                    <span
                      className="absolute top-0.5 right-1 text-meta font-mono tabular-nums t-tertiary"
                    >
                      {m.tabShortcutDigit}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </Card>

        <div className="grid grid-cols-3 gap-(--sp-gap)">
          {pillars.map((p) => (
            <Card key={p.title} padding="lg" rounded="card">
              <div className="t-primary text-title font-medium">{p.title}</div>
              <div className="t-secondary text-body mt-1">{p.body}</div>
            </Card>
          ))}
        </div>

        <Card padding="lg" rounded="card">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="t-tertiary text-meta">Built with</span>
            {stack.map((s) => (
              <Badge key={s} tone="accent">
                {s}
              </Badge>
            ))}
          </div>
        </Card>

        <UpdateCheckRow />

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button size="md" tone="accent" variant="solid" onClick={() => openUrl(GITHUB_URL)}>
            GitHub
          </Button>
        </div>
      </div>
    </SettingsTab>
  );
};
