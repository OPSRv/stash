import { EmptyState } from '../../shared/ui/EmptyState';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '../../shared/ui/IconButton';
import { EyeIcon, TrashIcon } from '../../shared/ui/icons';
import { accent } from '../../shared/theme/accent';
import { canvasStore } from './store';
import { TOOL_BY_KIND } from './tools';
import type { CanvasNode, CanvasProject } from './types';

const Mini = ({ d }: { d: string }) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
const EyeOff = () => <Mini d="M3 3l18 18M10.6 10.7a2 2 0 0 0 2.8 2.8M9.4 5.3A9 9 0 0 1 21 12a16 16 0 0 1-2.2 3M6.1 6.2A16 16 0 0 0 3 12a9 9 0 0 0 12 6.4" />;
const LockOpen = () => <Mini d="M7 11V8a5 5 0 0 1 9.6-2M5 11h14v10H5zM12 15v3" />;
const LockClosed = () => <Mini d="M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v3" />;
const GripIcon = () => <Mini d="M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01" />;
// Disclosure chevron — rotates from ▸ (collapsed) to ▾ (open) via the caller.
const Chevron = () => <Mini d="M9 6l6 6-6 6" />;

const nodeLabel = (n: CanvasNode) =>
  n.tool === 'image' ? 'Image' : TOOL_BY_KIND[n.tool]?.title ?? n.name;

interface Props {
  project: CanvasProject;
  selectedIds: string[];
  /** Accordion state — when closed only the header shows and the Inspector
   *  below claims the freed vertical space. */
  open: boolean;
  onToggle: () => void;
}

export const LayersPanel = ({ project, selectedIds, open, onToggle }: Props) => {
  // Render top-most layer first (array is bottom-first).
  const rows = [...project.nodes].reverse();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const dragRef = useRef<string | null>(null);

  // Pointer-based reorder: WKWebView's native HTML5 drag-and-drop is unreliable,
  // so we track the drag ourselves on window pointer events and resolve the drop
  // target via elementFromPoint.
  useEffect(() => {
    if (!dragId) return;
    const rowIdAt = (x: number, y: number): string | null => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      return (el?.closest('[data-layer-id]') as HTMLElement | null)?.dataset.layerId ?? null;
    };
    const move = (e: PointerEvent) => setOverId(rowIdAt(e.clientX, e.clientY));
    const up = (e: PointerEvent) => {
      const from = dragRef.current;
      const to = rowIdAt(e.clientX, e.clientY);
      if (from && to && from !== to) {
        const topFirst = rows.map((n) => n.id).filter((id) => id !== from);
        const at = topFirst.indexOf(to);
        topFirst.splice(at < 0 ? topFirst.length : at, 0, from);
        // Store keeps nodes bottom-first → reverse the top-first view order.
        canvasStore.reorderNodes(project.id, [...topFirst].reverse());
      }
      dragRef.current = null;
      setDragId(null);
      setOverId(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [dragId, project.id, rows]);

  return (
    <div className="flex h-full min-h-0 flex-col" style={{ userSelect: dragId ? 'none' : undefined }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="ring-focus flex shrink-0 items-center gap-2 rounded-[var(--r-card)] px-5 pt-4 pb-3 text-left"
      >
        <span
          className="t-tertiary transition-transform"
          style={{ transform: open ? 'rotate(90deg)' : undefined }}
        >
          <Chevron />
        </span>
        <span className="t-primary text-title font-medium">Layers</span>
        {rows.length > 0 && (
          <span className="ml-auto rounded-full px-2 py-0.5 text-meta t-secondary [background:var(--bg-elev)] tabular-nums">
            {rows.length}
          </span>
        )}
      </button>
      {open && (
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {rows.length === 0 && (
          <EmptyState
            variant="compact"
            glyph
            icon={<LayersGlyph />}
            title="No layers"
            description="Draw with a tool or paste an image to add one."
          />
        )}
        {rows.map((n) => {
          const selected = selectedIds.includes(n.id);
          return (
            <div
              key={n.id}
              data-layer-id={n.id}
              className="group flex items-center gap-1 rounded-full px-2 py-1 hover:[background:var(--bg-hover)]"
              style={{
                background: selected ? accent(0.14) : undefined,
                boxShadow: overId === n.id && dragId && dragId !== n.id ? `inset 0 2px 0 ${accent(0.9)}` : undefined,
                opacity: dragId === n.id ? 0.5 : 1,
              }}
            >
              <span
                onPointerDown={(e) => {
                  e.preventDefault();
                  dragRef.current = n.id;
                  setDragId(n.id);
                }}
                className="cursor-grab text-[color:var(--color-text-tertiary)] opacity-50 transition-opacity hover:opacity-100 group-hover:opacity-100"
                style={{ touchAction: 'none' }}
                title="Drag to reorder"
              >
                <GripIcon />
              </span>
              <IconButton
                title={n.visible ? 'Hide layer' : 'Show layer'}
                onClick={() => canvasStore.toggleVisible(project.id, n.id)}
              >
                {n.visible ? <EyeIcon /> : <EyeOff />}
              </IconButton>
              <button
                type="button"
                onClick={() => canvasStore.setSelected(project.id, [n.id])}
                className="min-w-0 flex-1 truncate text-left text-body t-secondary"
                style={selected ? { color: 'var(--color-text-primary)' } : undefined}
              >
                {nodeLabel(n)}
              </button>
              <div className="flex items-center opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <IconButton
                  title={n.locked ? 'Unlock layer' : 'Lock layer'}
                  onClick={() => canvasStore.toggleLocked(project.id, n.id)}
                >
                  {n.locked ? <LockClosed /> : <LockOpen />}
                </IconButton>
                <IconButton title="Delete layer" tone="danger" onClick={() => canvasStore.removeNodes(project.id, [n.id])}>
                  <TrashIcon />
                </IconButton>
              </div>
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
};

const LayersGlyph = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m12 3 9 5-9 5-9-5 9-5z" />
    <path d="m3 13 9 5 9-5" />
  </svg>
);
