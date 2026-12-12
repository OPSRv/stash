import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
// Cross-module imports (deliberate trade-off, see CLAUDE.md "Modularity"):
// Studio owns no feature of its own — it only composes the music tools (and
// the Light panel), each
// of which stays a standalone module with its own store, Rust state and agent
// surface. Recorder and Metronome are eager because they must be mounted for
// their `*:remote` listeners (assistant control) as soon as the tab opens.
import { MetronomeShell } from '../metronome/MetronomeShell';
import { RecorderShell, type RecorderActivity } from '../recorder/RecorderShell';
import type { DrumsRenderer } from '../recorder/recorder.constants';
import { useActivity } from '../../shared/activity/activityStore';
import { useSectionRequest } from '../../shared/activity/navigate';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { CollapsibleSection } from '../../shared/ui/CollapsibleSection';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { SplitSeparator } from '../../shared/ui/SplitPane';
import {
  loadLayout,
  RATIO_MAX,
  RATIO_MIN,
  saveLayout,
  STUDIO_TOOL_IDS,
  type StudioLayout,
  type StudioToolId,
} from './studioLayout';
import './studio.css';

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
// Lazy and mounted only while its section is open: the journal is a
// read-only view (capture runs in Rust whether it's open or not).
const PracticeJournal = lazy(() => import('../practice').then((m) => ({ default: m.PracticeJournal })));
// Lazy and mounted only while its section is open: the tuner holds the
// microphone, so collapsing the section unmounts it and releases the mic.
const TunerShell = lazy(() => import('../tuner').then((m) => ({ default: m.TunerShell })));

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

  // Assistant drives the tuner (`tuner:remote`, re-emitted until acked):
  // expand its section so TunerShell mounts, applies the preset and acks.
  // `stop` just collapses it (which releases the mic) and is acked here,
  // since the shell is on its way out.
  useEffect(() => {
    const un = listen<{ action?: string | null; ack_id?: number | null }>('tuner:remote', (e) => {
      if (e.payload?.action === 'stop') {
        setOpen('tuner', false);
        const ackId = e.payload.ack_id;
        if (typeof ackId === 'number') void emit('tuner:remote:ack', { ack_id: ackId }).catch(() => {});
        return;
      }
      setOpen('tuner', true);
    });
    return () => {
      void un.then((f) => f());
    };
  }, [setOpen]);

  const gridRef = useRef<HTMLDivElement | null>(null);
  const [recActivity, setRecActivity] = useState<RecorderActivity>('idle');
  const recOpen = layout.open.recorder;

  // "Active now" chip for a take in flight. The Recorder only reports its
  // phase, so the elapsed clock starts when Studio sees `recording`.
  const [recSince, setRecSince] = useState<number | undefined>(undefined);
  const [prevRecActivity, setPrevRecActivity] = useState(recActivity);
  if (recActivity !== prevRecActivity) {
    setPrevRecActivity(recActivity);
    setRecSince(recActivity === 'recording' ? Date.now() : undefined);
  }
  useActivity(
    recActivity === 'idle'
      ? null
      : {
          id: 'recorder',
          label: REC_BADGE_LABEL[recActivity],
          tone: 'danger',
          since: recSince,
          target: { tab: 'studio', section: 'recorder' },
          destination: 'Recorder',
        },
  );

  // Deep links from the shell's "Active now" chips: open the section, then
  // scroll it into view, focus its header and flash it once.
  const [flash, setFlash] = useState<{ tool: StudioToolId; nonce: number } | null>(null);
  useSectionRequest('studio', (section) => {
    const tool = STUDIO_TOOL_IDS.find((t) => t === section);
    if (!tool) return;
    setOpen(tool, true);
    setFlash({ tool, nonce: Date.now() });
  });
  useEffect(() => {
    if (!flash) return;
    const el = gridRef.current?.querySelector<HTMLElement>(`.studio-sec-${flash.tool}`);
    if (!el) return;
    // Next frame: the tab has just been un-hidden and the section opened.
    const raf = requestAnimationFrame(() => {
      scrollSectionIntoView(el);
      el.querySelector<HTMLElement>('button[aria-expanded]')?.focus({ preventScroll: true });
      el.classList.remove('studio-sec--flash');
      void el.offsetWidth; // restart the animation on a repeat request
      el.classList.add('studio-sec--flash');
    });
    const done = window.setTimeout(() => el.classList.remove('studio-sec--flash'), 1500);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(done);
      el.classList.remove('studio-sec--flash');
    };
  }, [flash]);
  const ratio = Math.max(RATIO_MIN, Math.min(RATIO_MAX, layout.ratio));

  return (
    // Bento scaffold: the tools follow the app theme (light / dark) through
    // the shared tokens; every tool renders its own cards on the canvas.
    <div className="relative h-full min-h-0">
      <PageCanvas scroll={false} stackScroll={false} ariaLabel="Studio">
        {/* One flat grid for every layout (see studio.css): the Recorder, the
            separator and the tools column never change parents, so wide ↔
            stacked ↔ recorder-collapsed is a pure CSS re-placement and no
            shell ever remounts (a take keeps recording, the click keeps
            ticking, a groove keeps playing). Stacked, the tools column
            dissolves (`display: contents`) so Metronome can be ordered above
            the Recorder inside the single page scroller. */}
        <div className="studio-host">
          <div
            ref={gridRef}
            className="studio-grid"
            data-rec-open={recOpen}
            style={{ '--studio-ratio': `${ratio}%` } as CSSProperties}
          >
            <CollapsibleSection
              title="Recorder"
              open={recOpen}
              onOpenChange={(o) => setOpen('recorder', o)}
              className="studio-grid__rec studio-sec-recorder"
              fill
              bodyClassName="studio-grid__rec-body flex min-h-0 flex-1"
              trailing={!recOpen && recActivity !== 'idle' && <RecBadge activity={recActivity} />}
            >
              {/* Always mounted (hidden when collapsed): a take may be
                  rolling and `recorder:remote` must stay answered. */}
              <RecorderShell
                embedded
                previewHost={previewHost}
                renderDrums={renderDrums}
                onActivityChange={setRecActivity}
              />
            </CollapsibleSection>
            <SplitSeparator
              value={ratio}
              onRatioChange={setRatio}
              containerRef={gridRef}
              min={RATIO_MIN}
              max={RATIO_MAX}
              step={2}
              label="Resize recorder and tools"
              className="studio-grid__sep"
            />
            {/* Side by side this column scrolls on its own; stacked it
                dissolves into the page scroller. */}
            <div className="studio-grid__tools">
              <CollapsibleSection
                title="Metronome"
                open={layout.open.metronome}
                onOpenChange={(o) => setOpen('metronome', o)}
                className="studio-grid__metro studio-sec-metronome"
                bodyClassName="flex min-h-[300px] shrink-0"
              >
                {/* Always mounted (hidden when collapsed) so the click keeps
                    ticking and `metronome:remote` stays answered. Section
                    bodies size to their tool's content (no fixed heights). */}
                <MetronomeShell embedded />
              </CollapsibleSection>
              <CollapsibleSection
                title="Tuner"
                open={layout.open.tuner}
                onOpenChange={(o) => setOpen('tuner', o)}
                className="studio-sec-tuner"
                bodyClassName="flex shrink-0 flex-col"
              >
                {layout.open.tuner && (
                  <Suspense fallback={<CenterSpinner />}>
                    <TunerShell />
                  </Suspense>
                )}
              </CollapsibleSection>
              <CollapsibleSection
                title="Drums"
                open={layout.open.drums}
                onOpenChange={(o) => setOpen('drums', o)}
                className="studio-sec-drums"
                bodyClassName="flex shrink-0 flex-col"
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
                className="studio-sec-circle"
                bodyClassName="flex shrink-0 flex-col"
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
                className="studio-sec-light"
                bodyClassName="flex shrink-0 flex-col"
              >
                {layout.open.light && (
                  <Suspense fallback={<CenterSpinner />}>
                    <LightPanel />
                  </Suspense>
                )}
              </CollapsibleSection>
              <CollapsibleSection
                title="Practice journal"
                open={layout.open.journal}
                onOpenChange={(o) => setOpen('journal', o)}
                className="studio-sec-journal"
                bodyClassName="flex shrink-0 flex-col"
              >
                {layout.open.journal && (
                  <Suspense fallback={<CenterSpinner />}>
                    <PracticeJournal />
                  </Suspense>
                )}
              </CollapsibleSection>
            </div>
          </div>
        </div>
      </PageCanvas>
      {/* Overlay layer for the recorder's floating camera preview — spans the
          whole Studio so the framing stays in sight whichever tool you're
          using. Click-through except for the preview itself. */}
      <div ref={setPreviewHost} className="pointer-events-none absolute inset-0 z-20" />
    </div>
  );
};

/** Scroll `el` to the top of its nearest scrolling ancestor (the tools
 *  column side by side, the page scroller when stacked). Deliberately not
 *  `scrollIntoView`, which would also pan `overflow: hidden` ancestors of
 *  the popup shell. */
const scrollSectionIntoView = (el: HTMLElement) => {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if ((overflowY === 'auto' || overflowY === 'scroll') && p.scrollHeight > p.clientHeight) {
      const top = el.getBoundingClientRect().top - p.getBoundingClientRect().top + p.scrollTop;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      p.scrollTo({ top: Math.max(0, top - 8), behavior: reduce ? 'auto' : 'smooth' });
      return;
    }
  }
};

const REC_BADGE_LABEL: Record<Exclude<RecorderActivity, 'idle'>, string> = {
  countin: 'Count-in',
  recording: 'Recording',
  saving: 'Saving…',
};

/** Collapsed-Recorder header badge: a take is armed / rolling / saving out
 *  of sight. */
const RecBadge = ({ activity }: { activity: Exclude<RecorderActivity, 'idle'> }) => (
  <span
    role="status"
    className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full px-4 t-secondary text-meta [background:var(--bg-pane)]"
  >
    <span className="recorder-rec-dot" aria-hidden />
    {REC_BADGE_LABEL[activity]}
  </span>
);
