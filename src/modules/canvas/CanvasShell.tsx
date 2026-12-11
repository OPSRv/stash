import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { IconButton } from '../../shared/ui/IconButton';
import { Button } from '../../shared/ui/Button';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { useScrollFades } from '../../shared/hooks/useScrollFades';
import { CopyIcon, DownloadIcon, PlusIcon, CloseIcon } from '../../shared/ui/icons';
import { useToast } from '../../shared/ui/Toast';
import { ContextMenu, type ContextMenuItem } from '../../shared/ui/ContextMenu';
import { CanvasStage, type CanvasStageHandle, type ContextMenuInfo } from './CanvasStage';
import { ToolRail } from './ToolRail';
import { LayersPanel } from './LayersPanel';
import { Inspector } from './Inspector';
import { canvasStore, useCanvas } from './store';
import {
  canvasCaptureImage,
  canvasCaptureText,
  canvasDeleteProject,
  canvasListProjects,
  canvasSaveAsset,
  canvasSaveProject,
  canvasWritePng,
  copyPngToClipboard,
  probeImageSrc,
  rasterizeSvgFile,
  readClipboardImage,
  readImageFile,
  type PastedImage,
} from './api';
import { projectFromRecord, sceneToJson } from './persist';
import { CANVAS_PASTE_EVENT } from './pendingImage';
import { TOOLS } from './tools';
import { DEFAULT_STYLE, nid, type ImageNode, type ToolKind } from './types';

const HOTKEYS: Record<string, ToolKind> = Object.fromEntries(
  TOOLS.map((t) => [t.hotkey, t.kind]),
);
const isTextTarget = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
};

// Layout-independent letter for the physical key. On non-Latin layouts (e.g.
// Ukrainian) `e.key` yields Cyrillic, so ⌘V / single-key tool shortcuts never
// match — `e.code` ('KeyV') is stable across layouts. Mirrors how PopupShell
// keys ⌘W off `e.code` for the same reason.
const codeLetter = (e: KeyboardEvent): string =>
  /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : '';

const Mini = ({ d }: { d: string }) => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
const UndoIcon = () => <Mini d="M9 7 4 12l5 5M4 12h11a5 5 0 0 1 0 10h-1" />;
const RedoIcon = () => <Mini d="M15 7l5 5-5 5M20 12H9a5 5 0 0 0 0 10h1" />;
const FitIcon = () => <Mini d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />;
const PasteIcon = () => <Mini d="M9 4h6v3H9zM7 5H5v15h14V5h-2M9 12h6M9 16h4" />;
const PanelIcon = () => <Mini d="M4 5h16v14H4zM14 5v14" />;
const CaptureImgIcon = () => <Mini d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 12h8M9 9h6v6H9z" />;
const CaptureTextIcon = () => <Mini d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 9h8M8 12h8M8 15h5" />;

export const CanvasShell = () => {
  const state = useCanvas();
  const { toast } = useToast();
  const stageRef = useRef<CanvasStageHandle>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [layersOpen, setLayersOpen] = useState(true);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<ContextMenuInfo | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const actionFades = useScrollFades(actionsRef);
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const hydrated = useRef(false);
  const saveTimer = useRef<number | null>(null);

  const project = state.projects.find((p) => p.id === state.activeId) ?? state.projects[0];
  const ui = state.ui[project.id] ?? { tool: 'select' as const, selectedIds: [], editingId: null };

  // ---- load persisted projects once on first mount ----------------------
  useEffect(() => {
    let cancelled = false;
    canvasListProjects()
      .then(async (records) => {
        if (cancelled || records.length === 0) return;
        const loaded = (await Promise.all(records.map((r) => projectFromRecord(r.scene_json)))).filter(
          (p): p is NonNullable<typeof p> => p !== null,
        );
        if (!cancelled) canvasStore.hydrate(loaded);
      })
      .catch(() => {})
      .finally(() => {
        hydrated.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // ---- debounced autosave of the active project -------------------------
  useEffect(() => {
    if (!hydrated.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    const idx = state.projects.findIndex((p) => p.id === project.id);
    saveTimer.current = window.setTimeout(() => {
      void canvasSaveProject({
        id: project.id,
        title: project.title,
        scene_json: sceneToJson(project),
        updated_at: project.updatedAt,
        sort_order: idx < 0 ? 0 : idx,
      }).catch(() => {});
    }, 800);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, project.updatedAt, project.title]);

  const addImageNode = (img: PastedImage, opts: { newProject?: boolean } = {}) => {
    const pid = opts.newProject ? canvasStore.newProject() : project.id;
    const existingImages = opts.newProject
      ? 0
      : project.nodes.filter((n) => n.tool === 'image').length;
    const first = existingImages === 0;
    if (first) canvasStore.setProjectSize(pid, img.width, img.height);
    const offset = existingImages * 48;
    const id = nid('image');
    const node: ImageNode = {
      id,
      tool: 'image',
      name: 'Image',
      visible: true,
      locked: false,
      x: first ? 0 : offset + 40,
      y: first ? 0 : offset + 40,
      rotation: 0,
      assetId: id,
      src: img.src,
      width: img.width,
      height: img.height,
      style: { ...DEFAULT_STYLE },
    };
    canvasStore.addNode(pid, node);
    // Offload bytes to the asset store so they never bloat scene_json.
    void canvasSaveAsset(id, img.src).catch(() => {});
  };

  // ---- capture events from the global hotkeys ---------------------------
  useEffect(() => {
    const unImg = listen<string>('canvas:open-capture', async (e) => {
      const img = await probeImageSrc(`data:image/png;base64,${e.payload}`);
      if (img) addImageNode(img, { newProject: true });
    });
    const unTxt = listen<{ text: string }>('canvas:ocr-text', (e) => {
      const text = e.payload?.text ?? '';
      toast(
        text.trim()
          ? { title: 'Text copied', description: text.slice(0, 80) }
          : { title: 'No text found', variant: 'error' },
      );
    });
    return () => {
      void unImg.then((f) => f());
      void unTxt.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPaste = async () => {
    const img = await readClipboardImage();
    if (img) addImageNode(img);
    else if (state.clipboard?.length) canvasStore.pasteClipboard(project.id);
    else toast({ title: 'Clipboard has no image', variant: 'error' });
  };

  // "Open in Canvas" hand-off from the Clipboard tab: it copies the image to
  // the OS clipboard, navigates here, and dispatches this event so we paste it.
  // Guarded so repeated pings from the sender only paste once.
  useEffect(() => {
    let handled = false;
    const handler = () => {
      if (handled) return;
      handled = true;
      void onPaste().finally(() => {
        window.setTimeout(() => {
          handled = false;
        }, 1000);
      });
    };
    window.addEventListener(CANVAS_PASTE_EVENT, handler);
    return () => window.removeEventListener(CANVAS_PASTE_EVENT, handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onCopyVisible = async () => {
    const url = stageRef.current?.toPng(2);
    if (!url) return void toast({ title: 'Nothing to copy', variant: 'error' });
    try {
      await copyPngToClipboard(url);
      toast({ title: 'Copied to clipboard' });
    } catch (e) {
      toast({ title: 'Copy failed', description: String(e), variant: 'error' });
    }
  };

  const onCopyRegion = async (url: string) => {
    try {
      await copyPngToClipboard(url);
      toast({ title: 'Region copied' });
    } catch (e) {
      toast({ title: 'Copy failed', description: String(e), variant: 'error' });
    }
  };

  const onSave = async () => {
    const url = stageRef.current?.toPng(2);
    if (!url) return void toast({ title: 'Nothing to save', variant: 'error' });
    // Suspend popup auto-hide so the native save dialog's blur doesn't dismiss us.
    await invoke('set_popup_auto_hide', { enabled: false }).catch(() => {});
    try {
      const path = await saveDialog({
        defaultPath: `${project.title || 'canvas'}.png`,
        filters: [{ name: 'PNG', extensions: ['png'] }],
      });
      if (path) {
        await canvasWritePng(path, url);
        toast({ title: 'Saved' });
      }
    } catch (e) {
      toast({ title: 'Save failed', description: String(e), variant: 'error' });
    } finally {
      await invoke('set_popup_auto_hide', { enabled: true }).catch(() => {});
    }
  };

  const onCaptureImage = async () => {
    const b64 = await canvasCaptureImage();
    if (!b64) return;
    const img = await probeImageSrc(`data:image/png;base64,${b64}`);
    if (img) addImageNode(img, { newProject: true });
  };

  const onCaptureText = async () => {
    const text = await canvasCaptureText();
    if (text === null) return; // cancelled
    toast(
      text.trim()
        ? { title: 'Text copied', description: text.slice(0, 80) }
        : { title: 'No text found', variant: 'error' },
    );
  };

  const onClose = (id: string) => {
    canvasStore.closeProject(id);
    void canvasDeleteProject(id).catch(() => {});
  };

  // Shell-level shortcuts: clipboard (system image + internal layers).
  // All editor shortcuts run at the window level so ⌘V / ⌘Z / tool keys work the
  // moment the Canvas tab is open — no need to click the stage first. Guarded so
  // they only fire when this tab is the visible one and focus isn't in a field.
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (!rootRef.current || rootRef.current.offsetParent === null) return;
    if (isTextTarget(e.target) || ui.editingId) return;
    const meta = e.metaKey || e.ctrlKey;
    const k = codeLetter(e);
    const sel = ui.selectedIds;
    if (meta && k === 'c') {
      if (sel.length) {
        canvasStore.copySelection(project.id);
        toast({ title: `Copied ${sel.length} layer(s)` });
      }
      return;
    }
    if (meta && k === 'v') {
      e.preventDefault();
      void onPaste();
      return;
    }
    if (meta && k === 's') {
      e.preventDefault();
      void onSave();
      return;
    }
    if (meta && k === 'z') {
      e.preventDefault();
      if (e.shiftKey) canvasStore.redo(project.id);
      else canvasStore.undo(project.id);
      return;
    }
    if (meta && k === 'd') {
      e.preventDefault();
      if (sel.length) canvasStore.duplicate(project.id, sel);
      return;
    }
    if (meta) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (sel.length) {
        e.preventDefault();
        canvasStore.removeNodes(project.id, sel);
      }
      return;
    }
    if (e.key === 'Escape') {
      if (sel.length) {
        e.preventDefault();
        canvasStore.setSelected(project.id, []);
      }
      return;
    }
    if (!e.altKey && k && HOTKEYS[k]) canvasStore.setTool(project.id, HOTKEYS[k]);
  };

  useEffect(() => {
    const fn = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, []);

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = [...e.dataTransfer.files].find(
      (f) => f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.svg'),
    );
    if (!file) return;
    const isSvg = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
    const img = isSvg ? await rasterizeSvgFile(file) : await readImageFile(file);
    if (img) addImageNode(img);
  };

  const menuItems = (): ContextMenuItem[] => {
    const sel = ui.selectedIds;
    if (sel.length) {
      return [
        { kind: 'action', label: 'Duplicate', shortcut: '⌘D', onSelect: () => canvasStore.duplicate(project.id, sel) },
        { kind: 'action', label: 'Copy', shortcut: '⌘C', onSelect: () => canvasStore.copySelection(project.id) },
        { kind: 'action', label: 'Bring to front', onSelect: () => canvasStore.bringToFront(project.id, sel) },
        { kind: 'action', label: 'Send to back', onSelect: () => canvasStore.sendToBack(project.id, sel) },
        { kind: 'separator' },
        { kind: 'action', label: 'Delete', tone: 'danger', shortcut: '⌫', onSelect: () => canvasStore.removeNodes(project.id, sel) },
      ];
    }
    return [
      { kind: 'action', label: 'Paste', shortcut: '⌘V', onSelect: () => void onPaste() },
      { kind: 'action', label: 'Select all', onSelect: () => canvasStore.setSelected(project.id, project.nodes.map((n) => n.id)) },
    ];
  };

  return (
    <div
      ref={rootRef}
      className="h-full w-full min-h-0"
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      <PageCanvas scroll={false} ariaLabel="Canvas editor">
      {/* Floating pill row on the canvas: project tabs left, actions right.
          Compact: the two pills wrap onto their own full-width lines and the
          action pill scrolls sideways inside itself (bar hidden). */}
      <div className="flex shrink-0 items-center justify-between gap-3 @max-2xl:flex-wrap @max-2xl:gap-(--sp-gap)">
        <div className="flex min-w-0 items-center gap-1 rounded-full p-1 [background:var(--bg-pane)] @max-2xl:max-w-full">
          <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
            {state.projects.map((p) => {
              const active = p.id === project.id;
              return (
                <div
                  key={p.id}
                  className={`group flex h-9 shrink-0 items-center gap-0.5 rounded-full pl-4 pr-1 text-body font-medium transition-colors ${
                    active ? '[background:var(--bg-elev)]' : 'hover:[background:var(--bg-hover)]'
                  }`}
                >
                  {renaming === p.id ? (
                    <input
                      autoFocus
                      defaultValue={p.title}
                      onBlur={(e) => {
                        canvasStore.renameProject(p.id, e.target.value || p.title);
                        setRenaming(null);
                      }}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                      className="w-28 bg-transparent outline-none t-primary"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => canvasStore.setActive(p.id)}
                      onDoubleClick={() => setRenaming(p.id)}
                      className={`ring-focus rounded-full ${active ? 't-primary' : 't-tertiary'}`}
                    >
                      {p.title}
                    </button>
                  )}
                  <span
                    className={`transition-opacity ${
                      active ? '' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                    }`}
                  >
                    <IconButton title="Close tab" onClick={() => onClose(p.id)} tooltipSide="bottom" size="sm">
                      <CloseIcon />
                    </IconButton>
                  </span>
                </div>
              );
            })}
          </div>
          <IconButton title="New canvas" onClick={() => canvasStore.newProject()} size="lg">
            <PlusIcon />
          </IconButton>
        </div>

        <div className="relative flex shrink-0 rounded-full [background:var(--bg-pane)] @max-2xl:w-full @max-2xl:min-w-0 @max-2xl:shrink">
        <div
          ref={actionsRef}
          className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 rounded-full p-1 @max-2xl:overflow-x-auto @max-2xl:[&>*]:shrink-0"
        >
          <IconButton title="Capture region → annotate (⌘⇧S)" onClick={() => void onCaptureImage()}>
            <CaptureImgIcon />
          </IconButton>
          <IconButton title="Capture region → OCR text (⌘⇧O)" onClick={() => void onCaptureText()}>
            <CaptureTextIcon />
          </IconButton>
          <span aria-hidden className="mx-1 h-5 w-px [background:var(--hairline-strong)]" />
          <IconButton title="Undo (⌘Z)" disabled={!canvasStore.canUndo(project.id)} onClick={() => canvasStore.undo(project.id)}>
            <UndoIcon />
          </IconButton>
          <IconButton title="Redo (⌘⇧Z)" disabled={!canvasStore.canRedo(project.id)} onClick={() => canvasStore.redo(project.id)}>
            <RedoIcon />
          </IconButton>
          <IconButton title="Fit to view" onClick={() => stageRef.current?.fit()}>
            <FitIcon />
          </IconButton>
          <span aria-hidden className="mx-1 h-5 w-px [background:var(--hairline-strong)]" />
          <IconButton title="Paste image / layers (⌘V)" onClick={() => void onPaste()}>
            <PasteIcon />
          </IconButton>
          <IconButton title="Save PNG (⌘S)" onClick={() => void onSave()}>
            <DownloadIcon />
          </IconButton>
          <Button size="sm" variant="solid" tone="accent" leadingIcon={<CopyIcon />} onClick={() => void onCopyVisible()}>
            Copy visible
          </Button>
          <IconButton
            title={panelOpen ? 'Hide panels' : 'Show panels'}
            active={panelOpen}
            onClick={() => setPanelOpen((v) => !v)}
            size="lg"
          >
            <PanelIcon />
          </IconButton>
        </div>
        {/* Compact: the strip scrolls sideways with no bar — fade the
            clipped edge(s) so the hidden actions read as "more". */}
        <span aria-hidden className="scroll-fade scroll-fade--start" data-visible={actionFades.start} />
        <span aria-hidden className="scroll-fade scroll-fade--end" data-visible={actionFades.end} />
        </div>
      </div>

      {/* editor body: floating tool pill · stage card · side cards.
          Below 896 px (portrait tablet) the side cards move under the
          stage, side by side, so the stage keeps the full width. Compact:
          tool strip on top, stage card, then the side cards stacked
          full-width below it (the page scrolls), never over the stage. */}
      <div className="flex min-h-0 flex-1 gap-(--sp-gap) @max-4xl:grid @max-4xl:grid-cols-[auto_minmax(0,1fr)] @max-4xl:grid-rows-[minmax(0,1fr)] @max-2xl:flex @max-2xl:flex-col">
        <ToolRail tool={ui.tool} onPick={(t) => canvasStore.setTool(project.id, t)} />
        <div className="flex min-w-0 flex-1 flex-col rounded-[var(--r-card)] p-2 [background:var(--bg-pane)] @max-2xl:h-[60dvh] @max-2xl:flex-none">
          {/* The measured box: CanvasStage's own `h-full w-full` container
              is observed by its ResizeObserver, so this wrapper must keep a
              definite flex size. */}
          <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden rounded-[var(--r-card-inner)] [background:var(--bg-window)]">
            <CanvasStage
              ref={stageRef}
              project={project}
              tool={ui.tool}
              selectedIds={ui.selectedIds}
              editingId={ui.editingId}
              onContextMenu={setMenu}
              onCopyRegion={(url) => void onCopyRegion(url)}
            />
          </div>
        </div>
        {panelOpen && (
          <div className="flex w-72 shrink-0 flex-col gap-(--sp-gap) @max-5xl:w-60 @max-4xl:col-start-2 @max-4xl:h-72 @max-4xl:w-auto @max-4xl:flex-row @max-2xl:h-auto @max-2xl:w-full @max-2xl:flex-col">
            {/* Layers is an accordion card: open, it takes the flexible
                space and scrolls internally while the Inspector card keeps a
                fixed share; collapsed, it shrinks to its header so the
                Inspector card claims the whole column. */}
            <div
              className={`overflow-hidden rounded-[var(--r-card)] [background:var(--bg-pane)] ${
                layersOpen ? 'min-h-0 flex-1 @max-4xl:min-w-0 @max-2xl:flex-none' : 'shrink-0 @max-4xl:self-start @max-2xl:self-auto'
              }`}
            >
              <LayersPanel
                project={project}
                selectedIds={ui.selectedIds}
                open={layersOpen}
                onToggle={() => setLayersOpen((v) => !v)}
              />
            </div>
            <div
              className={`no-scrollbar overflow-y-auto rounded-[var(--r-card)] [background:var(--bg-pane)] @max-4xl:h-auto! @max-4xl:min-h-0 @max-4xl:min-w-0 @max-4xl:flex-1 @max-2xl:flex-none @max-2xl:overflow-visible ${
                layersOpen ? 'shrink-0' : 'min-h-0 flex-1 @max-2xl:flex-none'
              }`}
              style={layersOpen ? { height: '46%' } : undefined}
            >
              <Inspector project={project} selectedIds={ui.selectedIds} />
            </div>
          </div>
        )}
      </div>
      </PageCanvas>

      <ContextMenu
        open={!!menu}
        x={menu?.clientX ?? 0}
        y={menu?.clientY ?? 0}
        items={menuItems()}
        onClose={() => setMenu(null)}
        label="Canvas actions"
      />
    </div>
  );
};
