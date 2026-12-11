import { Suspense, useCallback, useEffect, useState } from 'react';
import { Card } from '../../shared/ui/Card';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { EmptyState } from '../../shared/ui/EmptyState';
import { IconButton } from '../../shared/ui/IconButton';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { SegmentedControl } from '../../shared/ui/SegmentedControl';
import {
  DEV_OPEN_TOOL_EVENT,
  peekPendingDevTool,
} from './pendingTool';
import { DEV_TOOLS, DEV_TOOLS_BY_ID } from './registry';
import { TileGrid } from './TileGrid';

const ChevronLeft = () => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="M15 6l-6 6 6 6" />
  </svg>
);

const WrenchGlyph = () => (
  <svg
    width="28"
    height="28"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d="m6 8 4 4-6 6 2 2 6-6 4 4 4-4-10-10z" />
  </svg>
);

/// Top-level shell for the Dev tab.
///
/// Drill-down navigation: the grid view and the active tool view are
/// mutually exclusive. Clicking a tile flips the shell into the tool
/// view; the back button in the floating pill above the tool's cards
/// returns to the grid. Tool
/// components are React.lazy so opening a tile only pays for that
/// chunk on first visit.
export function DevShell() {
  // On first mount, honour any pending tool the shell parked for us
  // (e.g. JWT auto-open). `peek` rather than `take` so the tool view
  // itself can still consume the payload after it lazy-mounts.
  const [activeToolId, setActiveToolId] = useState<string | null>(() => {
    const pending = peekPendingDevTool();
    if (pending && DEV_TOOLS_BY_ID[pending.toolId]) return pending.toolId;
    return null;
  });
  const activeTool = activeToolId ? DEV_TOOLS_BY_ID[activeToolId] : null;

  const openTool = useCallback((id: string) => setActiveToolId(id), []);
  const back = useCallback(() => setActiveToolId(null), []);

  // Live-update path: if the Dev tab is already mounted when the
  // shell decides a tool should open, jump to it without waiting for
  // a remount. Tools also subscribe to the same event so an already-
  // active view can refresh its inputs.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { toolId?: string }
        | undefined;
      if (!detail?.toolId || !DEV_TOOLS_BY_ID[detail.toolId]) return;
      setActiveToolId(detail.toolId);
    };
    window.addEventListener(DEV_OPEN_TOOL_EVENT, handler);
    return () => window.removeEventListener(DEV_OPEN_TOOL_EVENT, handler);
  }, []);

  if (activeTool) {
    const ToolView = activeTool.View;
    return (
      <PageCanvas scroll={false} ariaLabel={`${activeTool.title} tool`}>
        {/* Floating nav pill row on the canvas — back + tool identity on
            the left, a quick switcher between tools on the right. No
            edge-glued header strip. */}
        <div className="shrink-0 flex items-center justify-between gap-3 @max-2xl:flex-wrap @max-2xl:gap-2">
          <div className="min-w-0 flex items-center gap-3 rounded-full p-1 pr-5 [background:var(--bg-pane)] @max-2xl:w-full">
            <IconButton onClick={back} title="Back to all tools" size="lg">
              <ChevronLeft />
            </IconButton>
            <span
              aria-hidden
              className="shrink-0 w-9 h-9 rounded-full inline-flex items-center justify-center accent-fg [background:var(--accent-soft)]"
            >
              {activeTool.icon}
            </span>
            <span className="min-w-0">
              <span className="block t-primary text-title font-semibold truncate">
                {activeTool.title}
              </span>
              <span className="block t-tertiary text-meta truncate">
                {activeTool.description}
              </span>
            </span>
          </div>
          {DEV_TOOLS.length > 1 && (
            <div className="shrink-0 max-w-full rounded-full p-1 [background:var(--bg-pane)]">
              <SegmentedControl
                size="sm"
                ariaLabel="Switch dev tool"
                value={activeTool.id}
                onChange={openTool}
                options={DEV_TOOLS.map((t) => ({ value: t.id, label: t.title }))}
              />
            </div>
          )}
        </div>
        {/* Compact: the stacked tool cards set their own heights, so the
            slot grows to its content inside the scrolling canvas. */}
        <div className="flex-1 min-h-0 flex flex-col @max-2xl:flex-none">
          <Suspense fallback={<CenterSpinner />}>
            <ToolView />
          </Suspense>
        </div>
      </PageCanvas>
    );
  }

  if (DEV_TOOLS.length === 0) {
    return (
      <PageCanvas scroll={false}>
        <Card rounded="card" padding="lg" className="flex-1 min-h-0 flex items-center justify-center">
          <EmptyState
            glyph
            icon={<WrenchGlyph />}
            title="No dev tools yet"
            description="This tab will fill up as new utilities land. Drop a new tool into src/modules/dev/tools and it will appear here automatically."
          />
        </Card>
      </PageCanvas>
    );
  }

  return (
    <PageCanvas
      title="Developer tools"
      subtitle={`${DEV_TOOLS.length} local utilities · nothing leaves your Mac · drag a card to reorder`}
    >
      <TileGrid tools={DEV_TOOLS} onOpenTool={openTool} />
    </PageCanvas>
  );
}

export default DevShell;
