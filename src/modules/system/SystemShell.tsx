import { useEffect, useMemo, useRef, useState } from 'react';
import { ProcessesPanel } from './ProcessesPanel';
import { Badge } from '../../shared/ui/Badge';
import { IconButton } from '../../shared/ui/IconButton';
import { SearchInput } from '../../shared/ui/SearchInput';
import { SideNav, type SideNavGroup } from '../../shared/ui/SideNav';
import { PanelLeftIcon } from '../../shared/ui/icons';
import { SmartScanPanel } from './SmartScanPanel';
import { DockerPanel } from './DockerPanel';
import { DisplaysPanel } from './DisplaysPanel';
import { LargeFilesPanel } from './LargeFilesPanel';
import { CachesPanel } from './CachesPanel';
import { LaunchAgentsPanel } from './LaunchAgentsPanel';
import { UninstallerPanel } from './UninstallerPanel';
import { DashboardPanel } from './DashboardPanel';
import { TrashBinsPanel } from './TrashBinsPanel';
import { NodeModulesPanel } from './NodeModulesPanel';
import { DiskHogsPanel } from './DiskHogsPanel';
import { DuplicatesPanel } from './DuplicatesPanel';
import { BatteryPanel } from './BatteryPanel';
import { QuickActionsPanel } from './QuickActionsPanel';
import { PrivacyPanel } from './PrivacyPanel';
import { NetworkPanel } from './NetworkPanel';
import { PlaceholderPanel } from './PlaceholderPanel';

type Tab =
  | 'dashboard'
  | 'smart-scan'
  | 'processes'
  | 'network'
  | 'displays'
  | 'battery'
  | 'quick-actions'
  | 'large-files'
  | 'node-modules'
  | 'caches'
  | 'docker'
  | 'trash-bins'
  | 'disk-hogs'
  | 'duplicates'
  | 'uninstaller'
  | 'launch-agents'
  | 'privacy';

type NavItem = {
  id: Tab;
  label: string;
  hint: string;
  glyph: string;
  implemented: boolean;
  group: 'overview' | 'storage' | 'system' | 'security';
};

const NAV: NavItem[] = [
  // Overview
  {
    id: 'dashboard',
    label: 'Overview',
    hint: 'CPU, RAM, disk, battery',
    glyph: 'M3 13h4l3-8 4 14 3-6h4',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'smart-scan',
    label: 'Smart clean',
    hint: 'One click — everything at once',
    glyph: 'M13 2 4 14h7l-1 8 9-12h-7z',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'processes',
    label: 'Processes',
    hint: 'Heavy tasks, RAM, CPU',
    glyph: 'M3 4h18v4H3zM3 10h18v4H3zM3 16h18v4H3z',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'network',
    label: 'Network',
    hint: 'Active connections',
    glyph: 'M5 12a14 14 0 0 1 14 0M3 8a20 20 0 0 1 18 0M7 16a8 8 0 0 1 10 0',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'displays',
    label: 'Displays',
    hint: 'Brightness, sleep monitors',
    glyph: 'M3 4h18v12H3zM8 20h8M12 16v4',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'battery',
    label: 'Battery',
    hint: 'Cycles, condition, capacity',
    glyph: 'M3 8h14v8H3zM17 10h2v4h-2zM6 11h6',
    implemented: true,
    group: 'overview',
  },
  {
    id: 'quick-actions',
    label: 'Quick actions',
    hint: 'Sleep, Lock, DNS, Spotlight',
    glyph: 'M13 2 4 14h7l-1 8 9-12h-7z',
    implemented: true,
    group: 'overview',
  },

  // Storage
  {
    id: 'large-files',
    label: 'Large files',
    hint: 'Find and remove heavy files',
    glyph: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'node-modules',
    label: 'node_modules',
    hint: 'Recursive in chosen folder',
    glyph: 'M3 7l9-4 9 4v10l-9 4-9-4z',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'caches',
    label: 'Caches',
    hint: 'Browsers, npm, Xcode',
    glyph: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'docker',
    label: 'Docker',
    hint: 'Images, volumes, cache',
    glyph: 'M3 7h4v4H3zM8 7h4v4H8zM13 7h4v4h-4zM8 3h4v4H8zM2 14h20c0 3-3 6-10 6-6 0-10-3-10-6z',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'trash-bins',
    label: 'Trash bins',
    hint: 'All volumes · Empty all',
    glyph: 'M3 6h18M8 6l1-3h6l1 3M6 6l1 14h10l1-14',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'disk-hogs',
    label: 'Disk hogs',
    hint: 'iOS, Mail, Xcode, TM',
    glyph: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 7v5l3 2',
    implemented: true,
    group: 'storage',
  },
  {
    id: 'duplicates',
    label: 'Duplicates',
    hint: 'SHA-256 + size',
    glyph: 'M4 4h12v12H4zM8 8h12v12H8z',
    implemented: true,
    group: 'storage',
  },

  // System
  {
    id: 'uninstaller',
    label: 'Uninstaller',
    hint: 'Apps + leftovers',
    glyph: 'M9 7V4h6v3M5 7h14l-1 13H6z',
    implemented: true,
    group: 'system',
  },
  {
    id: 'launch-agents',
    label: 'Login items',
    hint: 'LaunchAgents',
    glyph: 'M12 2v6M12 22v-4M4 12H2M22 12h-2M5 5l1.5 1.5M19 19l-1.5-1.5M5 19l1.5-1.5M19 5l-1.5 1.5',
    implemented: true,
    group: 'system',
  },

  // Security
  {
    id: 'privacy',
    label: 'Privacy',
    hint: 'History, recents, QuickLook',
    glyph: 'M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z',
    implemented: true,
    group: 'security',
  },
];

const GROUP_LABEL: Record<NavItem['group'], string> = {
  overview: 'Overview',
  storage: 'Storage',
  system: 'System',
  security: 'Security',
};

const navGlyph = (d: string) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);

/// Panels that compose their own bento canvas (several cards on a
/// PageCanvas). Every other panel is list-shaped and is framed by the shell
/// in a single full-height card.
const CANVAS_PANELS: ReadonlySet<Tab> = new Set(['dashboard', 'quick-actions', 'battery', 'displays']);

const SIDEBAR_COLLAPSED_KEY = 'stash:system:sidebar-collapsed';

export const SystemShell = () => {
  const [tab, setTab] = useState<Tab>('dashboard');
  const [query, setQuery] = useState('');
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(() => {
    try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  const setSidebarCollapsed = (v: boolean) => {
    setSidebarCollapsedState(v);
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, v ? '1' : '0'); } catch { /* ignore */ }
  };
  const searchRef = useRef<HTMLInputElement | null>(null);
  const active = NAV.find((n) => n.id === tab) ?? NAV[0];

  // Cmd+F anywhere in this tab focuses the sidebar filter. We handle
  // the shortcut locally — when the popup shell captures keyboard events
  // it doesn't forward them to us, and this way the behaviour survives
  // even inside scrolling panels.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) {
        // Mark handled so PopupShell's global Esc doesn't blur again
        // (or worse, hide the popup once a follow-up Esc lands on body).
        e.preventDefault();
        setQuery('');
        searchRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const filteredIds = useMemo<Set<Tab> | null>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return new Set(
      NAV.filter(
        (n) =>
          n.label.toLowerCase().includes(q) || n.hint.toLowerCase().includes(q),
      ).map((n) => n.id),
    );
  }, [query]);

  const body = (() => {
    switch (tab) {
      case 'dashboard':
        return <DashboardPanel />;
      case 'smart-scan':
        return <SmartScanPanel />;
      case 'docker':
        return <DockerPanel />;
      case 'processes':
        return <ProcessesPanel />;
      case 'network':
        return <NetworkPanel />;
      case 'displays':
        return <DisplaysPanel />;
      case 'battery':
        return <BatteryPanel />;
      case 'quick-actions':
        return <QuickActionsPanel />;
      case 'large-files':
        return <LargeFilesPanel />;
      case 'node-modules':
        return <NodeModulesPanel />;
      case 'caches':
        return <CachesPanel />;
      case 'trash-bins':
        return <TrashBinsPanel />;
      case 'disk-hogs':
        return <DiskHogsPanel />;
      case 'duplicates':
        return <DuplicatesPanel />;
      case 'uninstaller':
        return <UninstallerPanel />;
      case 'launch-agents':
        return <LaunchAgentsPanel />;
      case 'privacy':
        return <PrivacyPanel />;
      default:
        return <PlaceholderPanel item={active} />;
    }
  })();

  const groups: NavItem['group'][] = ['overview', 'storage', 'system', 'security'];

  const navGroups: SideNavGroup<Tab>[] = groups.map((g) => ({
    id: g,
    label: GROUP_LABEL[g],
    items: NAV.filter((n) => n.group === g)
      .filter((n) => sidebarCollapsed || !filteredIds || filteredIds.has(n.id))
      .map((n) => ({
        id: n.id,
        label: n.label,
        hint: n.hint,
        icon: navGlyph(n.glyph),
        badge: n.implemented ? undefined : (
          <Badge tone="neutral" className="uppercase tracking-wider">soon</Badge>
        ),
      })),
  }));

  return (
    <div className="flex h-full min-h-0">
      <div className="shrink-0 h-full min-h-0 py-(--sp-canvas) pl-(--sp-canvas)">
        <SideNav
          ariaLabel="System module sections"
          groups={navGroups}
          value={tab}
          onChange={(id) => {
            if (sidebarCollapsed) setSidebarCollapsed(false);
            setTab(id);
          }}
          collapsed={sidebarCollapsed}
          header={
            sidebarCollapsed ? (
              <IconButton
                onClick={() => setSidebarCollapsed(false)}
                title="Expand sidebar"
                tooltipSide="right"
                size="lg"
              >
                <PanelLeftIcon size={16} />
              </IconButton>
            ) : (
              <div className="flex items-center gap-1.5">
                <div className="flex-1 min-w-0">
                  <SearchInput
                    variant="surface"
                    value={query}
                    onChange={setQuery}
                    placeholder="Search  ⌘F"
                    inputRef={searchRef}
                  />
                </div>
                <IconButton onClick={() => setSidebarCollapsed(true)} title="Collapse sidebar">
                  <PanelLeftIcon size={16} />
                </IconButton>
              </div>
            )
          }
          footer={
            !sidebarCollapsed && filteredIds && filteredIds.size === 0 ? (
              <div className="px-3 py-2 t-tertiary text-meta">Nothing found</div>
            ) : undefined
          }
        />
      </div>
      <section className="flex-1 min-w-0 min-h-0 flex flex-col">
        {CANVAS_PANELS.has(tab) ? (
          body
        ) : (
          <div className="flex-1 min-h-0 flex flex-col p-(--sp-canvas)">
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[var(--r-card)] [background:var(--bg-pane)]">
              {body}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};

export type { NavItem };
