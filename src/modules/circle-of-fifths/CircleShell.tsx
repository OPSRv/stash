/* CircleShell — the embedded circle-of-fifths workspace hosted inside the
 * Valeton editor (the `Circle` toolbar button), the same arrangement as the
 * Metronome/Recorder shells: no tab of its own, the module stays standalone
 * under `src/modules/circle-of-fifths/`. See CLAUDE.md "Modularity".
 *
 * Layout (bento): the wheel card on the left with the selected key as its
 * display-size hero; on the right a workbench of cards — key chords and the
 * AI assistant side by side, then the progression and the fretboard. Global ←/→/Enter shortcuts walk the
 * key selection without focusing the wheel; they pause while a field or any
 * control inside the shell has focus (those implement their own keys). */

import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Card } from '../../shared/ui/Card';
import { IconButton } from '../../shared/ui/IconButton';
import { SpeakerIcon, SpeakerMutedIcon } from '../../shared/ui/icons';
import { AiPanel } from './components/AiPanel';
import { CircleSvg } from './components/CircleSvg';
import { FretboardHint } from './components/FretboardHint';
import { KeyPanel } from './components/KeyPanel';
import { ProgressionBar } from './components/ProgressionBar';
import { applyExternalProgression, previewChord, transposeTo } from './lib/actions';
import { keyLong, signatureText } from './lib/format';
import { keyAt, pc, slotOfKey } from './lib/theory';
import { getState, seedTuningFromTuner, setState, useStore } from './store';
import './circle.css';

/** Walk the selection one circle slot in `dir`, rotating it to 12 o'clock —
 * the same semantics as the wheel's own arrow keys. */
const stepKey = (dir: 1 | -1): void => {
  const { key } = getState();
  const slot = pc(slotOfKey(key) + dir);
  setState({ key: keyAt(slot, key.minor), rotation: slot });
};

/** Quiet tonic-triad audition of the current key (gated on `soundOn`). */
const auditionKey = (): void => {
  const { key } = getState();
  previewChord({ root: key.tonic, quality: key.minor ? 'min' : 'maj' });
};

export const CircleShell = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const soundOn = useStore((s) => s.soundOn);
  const key = useStore((s) => s.key);

  // First mount: let the tuner's persisted tuning seed ours (no-op once a
  // tuning was picked or persisted here).
  useEffect(() => {
    void seedTuningFromTuner();
  }, []);

  // Assistant pushes (`circle_progression` LLM tool → Rust emit). The
  // listener lives for the shell's lifetime; pushes made before the Circle
  // view was first opened are dropped by design — the tool's reply tells
  // the user where to look.
  useEffect(() => {
    const un = listen<{ key?: string; chords?: string[]; bpm?: number }>(
      'circle:progression',
      (e) => applyExternalProgression(e.payload),
    );
    return () => {
      void un.then((f) => f());
    };
  }, []);

  // Document-level shortcuts, active only while the shell is visible (the
  // Valeton shell stays mounted on other tabs). The inField guard mirrors
  // ValetonShell's; the contains() guard defers to focused inner widgets
  // (wheel, fretboard, chips) which handle their own arrows/Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const el = document.activeElement as HTMLElement | null;
      const tag = (el?.tagName ?? '').toUpperCase();
      const inField =
        /^(INPUT|SELECT|TEXTAREA)$/.test(tag) || el?.isContentEditable === true;
      if (inField) return;
      if (el && el !== document.body && rootRef.current.contains(el)) return;
      if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        e.preventDefault();
        stepKey(e.code === 'ArrowRight' ? 1 : -1);
      } else if (e.code === 'Enter') {
        e.preventDefault();
        auditionKey();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div
      ref={rootRef}
      className="grid min-h-0 flex-1 grid-cols-[minmax(0,0.75fr)_minmax(0,1fr)] gap-(--sp-gap)"
    >
      {/* Hero: the selected key at display size over the wheel. */}
      <Card
        rounded="card"
        padding="lg"
        className="flex min-h-0 min-w-0 flex-col"
        ariaLabel="Circle of fifths"
      >
        <div className="flex shrink-0 items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="t-tertiary text-meta">Key</div>
            <div className="truncate text-display t-primary" aria-live="polite">
              {keyLong(key)}
            </div>
            <div className="truncate text-body t-tertiary">{signatureText(key)}</div>
          </div>
          <IconButton
            size="lg"
            title={soundOn ? 'Sound on — click to mute previews' : 'Sound off — click to enable previews'}
            active={soundOn}
            onClick={() => setState({ soundOn: !getState().soundOn })}
          >
            {soundOn ? <SpeakerIcon size={18} /> : <SpeakerMutedIcon size={18} />}
          </IconButton>
        </div>
        <div className="relative mt-4 min-h-0 flex-1">
          <div className="absolute inset-0">
            <CircleSvg onAltSelect={transposeTo} />
          </div>
        </div>
      </Card>

      {/* Workbench: key chords + assistant over the progression and neck. */}
      <div className="flex min-h-0 min-w-0 flex-col gap-(--sp-gap)">
        <div className="grid min-h-0 flex-1 grid-cols-2 gap-(--sp-gap)">
          <KeyPanel />
          <AiPanel />
        </div>
        <ProgressionBar />
        <FretboardHint />
      </div>
    </div>
  );
};
