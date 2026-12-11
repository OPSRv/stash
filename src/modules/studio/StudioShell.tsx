import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
// Cross-module imports (deliberate trade-off, see CLAUDE.md "Modularity"):
// Studio owns no feature of its own — it only composes the music tools (and
// the Light panel), each
// of which stays a standalone module with its own store, Rust state and agent
// surface. Recorder and Metronome are eager because they must be mounted for
// their `*:remote` listeners (assistant control) as soon as the tab opens.
import { MetronomeShell } from '../metronome/MetronomeShell';
import { RecorderShell } from '../recorder/RecorderShell';
import type { DrumsRenderer } from '../recorder/recorder.constants';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { CollapsibleSection } from '../../shared/ui/CollapsibleSection';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { SplitPane } from '../../shared/ui/SplitPane';
import {
  loadLayout,
  RATIO_MAX,
  RATIO_MIN,
  saveLayout,
  type StudioLayout,
  type StudioToolId,
} from './studioLayout';

// Lazy: the drum machine (synth, sequencer, samples) stays off-heap until its
// section is first opened; then it stays mounted so a groove keeps playing
// while the section is collapsed.
const DrumsShell = lazy(() => import('../drums').then((m) => ({ default: m.DrumsShell })));
// Recorder backing tracks: "+ Track → Drums groove" renders the drum
// machine's pattern offline. Injected from here (the composer) so the
// Recorder never imports the Drums module; the dynamic import pulls only the
// renderer + model, never DrumsShell.
const renderDrums: DrumsRenderer = (opts) =>
  import('../drums/renderGroove').then((m) => m.renderDrumsGroove(opts));
// Lazy and mounted only while its section is open.
const CircleShell = lazy(() =>
  import('../circle-of-fifths').then((m) => ({ default: m.CircleShell })),
);
// Lazy and mounted only while its section is open (the light itself lives in
// Rust-owned windows, so collapsing the section never turns it off).
const LightPanel = lazy(() => import('../light').then((m) => ({ default: m.LightPanel })));

export const StudioShell = () => {
  const [layout, setLayout] = useState<StudioLayout>(loadLayout);
  const [drumsMounted, setDrumsMounted] = useState(layout.open.drums);
  if (layout.open.drums && !drumsMounted) setDrumsMounted(true);
  const [previewHost, setPreviewHost] = useState<HTMLDivElement | null>(null);

  // Persist with a short debounce so dragging the splitter doesn't write
  // localStorage on every pointer move.
  useEffect(() => {
    const id = setTimeout(() => saveLayout(layout), 200);
    return () => clearTimeout(id);
  }, [layout]);

  const setRatio = useCallback((ratio: number) => setLayout((l) => ({ ...l, ratio })), []);
  const setOpen = useCallback(
    (tool: StudioToolId, open: boolean) =>
      setLayout((l) => (l.open[tool] === open ? l : { ...l, open: { ...l.open, [tool]: open } })),
    [],
  );

  // Assistant drives the drum machine (`drums:remote`, re-emitted by Rust
  // until acked): mount DrumsShell so it can apply + ack, and expand its
  // section for anything but a pure status probe.
  useEffect(() => {
    const un = listen<{ action?: string | null }>('drums:remote', (e) => {
      setDrumsMounted(true);
      if (e.payload?.action !== 'status') setOpen('drums', true);
    });
    return () => {
      void un.then((f) => f());
    };
  }, [setOpen]);

  return (
    // Bento scaffold: the tools follow the app theme (light / dark) through
    // the shared tokens; every tool renders its own cards on the canvas.
    <div className="relative h-full min-h-0">
      <PageCanvas scroll={false} ariaLabel="Studio">
      <SplitPane
        ratio={layout.ratio}
        onRatioChange={setRatio}
        min={RATIO_MIN}
        max={RATIO_MAX}
        label="Resize recorder and tools"
        start={
          <section aria-label="Recorder" className="flex min-h-0 flex-1">
            <RecorderShell embedded previewHost={previewHost} renderDrums={renderDrums} />
          </section>
        }
        end={
          <div className="flex min-h-0 flex-1 flex-col gap-(--sp-gap) overflow-y-auto overflow-x-hidden">
            <CollapsibleSection
              title="Metronome"
              open={layout.open.metronome}
              onOpenChange={(o) => setOpen('metronome', o)}
              bodyClassName="flex h-[320px] shrink-0"
            >
              {/* Always mounted (hidden when collapsed) so the click keeps
                  ticking and `metronome:remote` stays answered. */}
              <MetronomeShell embedded />
            </CollapsibleSection>
            <CollapsibleSection
              title="Drums"
              open={layout.open.drums}
              onOpenChange={(o) => setOpen('drums', o)}
              bodyClassName="flex h-[520px] shrink-0 flex-col"
            >
              {drumsMounted && (
                <Suspense fallback={<CenterSpinner />}>
                  <DrumsShell />
                </Suspense>
              )}
            </CollapsibleSection>
            <CollapsibleSection
              title="Circle of fifths"
              open={layout.open.circle}
              onOpenChange={(o) => setOpen('circle', o)}
              bodyClassName="flex h-[480px] shrink-0 flex-col"
            >
              {layout.open.circle && (
                <Suspense fallback={<CenterSpinner />}>
                  <CircleShell />
                </Suspense>
              )}
            </CollapsibleSection>
            <CollapsibleSection
              title="Light"
              open={layout.open.light}
              onOpenChange={(o) => setOpen('light', o)}
              bodyClassName="flex shrink-0 flex-col"
            >
              {layout.open.light && (
                <Suspense fallback={<CenterSpinner />}>
                  <LightPanel />
                </Suspense>
              )}
            </CollapsibleSection>
          </div>
        }
      />
      </PageCanvas>
      {/* Overlay layer for the recorder's floating camera preview — spans the
          whole Studio so the framing stays in sight whichever tool you're
          using. Click-through except for the preview itself. */}
      <div ref={setPreviewHost} className="pointer-events-none absolute inset-0 z-20" />
    </div>
  );
};
