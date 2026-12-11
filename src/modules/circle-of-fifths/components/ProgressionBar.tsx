/* Progression bar: transport (play/stop + BPM), preset fill, copy / clear,
 * and the horizontal strip of draggable chord chips. The ⌥-click transpose
 * handler (`transposeTo`) and the playback handle live in `lib/actions` so
 * non-component callers (CircleShell wiring, assistant pushes) share them.
 *
 * Playback note: the Play button is explicit user intent, so it sounds even
 * when `soundOn` is off — that toggle gates only the implicit previews
 * (chip click / wheel audition). BPM edits take effect on the next Play. */

import { useEffect, useState } from 'react';
import { accentSolid } from '../../../shared/theme/accent';
import { Card } from '../../../shared/ui/Card';
import { IconButton } from '../../../shared/ui/IconButton';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { useToast } from '../../../shared/ui/Toast';
import { CloseIcon, CopyIcon, PlayIcon, StopCircleIcon, TrashIcon } from '../../../shared/ui/icons';
import { copyText } from '../../../shared/util/clipboard';
import { playCurrentProgression, previewChord, stopProgression } from '../lib/actions';
import { pretty } from '../lib/format';
import { PRESETS, presetChords, progressionText } from '../lib/progressions';
import { chordName, romanNumeral } from '../lib/theory';
import { MAX_BPM, MIN_BPM, getState, setState, useStore } from '../store';

/** The empty-value option renders as the trigger placeholder; picking a real
 * preset fills the progression in the current key (re-picking it refills). */
const PRESET_OPTIONS: SelectOption<string>[] = [
  { value: '', label: 'Preset…' },
  ...PRESETS.map((p) => ({ value: p.id, label: p.label })),
];

type DropPos = 'before' | 'after';

export const ProgressionBar = () => {
  const progression = useStore((s) => s.progression);
  const playingIndex = useStore((s) => s.playingIndex);
  const bpm = useStore((s) => s.bpm);
  const key = useStore((s) => s.key);
  const { toast } = useToast();

  /* ── Playback ──────────────────────────────────────────────────────── */

  /* Derived from playingIndex (set by the run's first onStep within one
   * macrotask of Play, cleared by onStep(null) on stop/finish). The brief
   * pre-first-tick window where the button still reads "Play" is harmless:
   * clicking again just restarts the run. */
  const playing = playingIndex !== null;

  useEffect(() => () => stopProgression(), []);

  /* ── Edits ─────────────────────────────────────────────────────────── */

  const [presetId, setPresetId] = useState('');

  const applyPreset = (id: string): void => {
    setPresetId(id);
    if (!id) return;
    stopProgression(); // a sounding run would highlight stale chips
    setState({ progression: presetChords(id, getState().key) });
  };

  const clearProgression = (): void => {
    stopProgression();
    setPresetId('');
    setState({ progression: [] });
  };

  /* Structural edits stop playback: the run plays the snapshot captured at
   * Play time, so the pulse would land on the wrong chip afterwards. */
  const removeAt = (index: number): void => {
    stopProgression();
    setState((s) => ({ progression: s.progression.filter((_, i) => i !== index) }));
  };

  const copyProgression = async (): Promise<void> => {
    const s = getState();
    const ok = await copyText(progressionText(s.progression, s.key));
    toast({
      title: ok ? 'Progression copied' : 'Copy failed',
      variant: ok ? 'success' : 'error',
    });
  };

  /* ── Drag reorder (same HTML5 idiom as the Valeton signal chain) ───── */

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropAt, setDropAt] = useState<{ index: number; pos: DropPos } | null>(null);

  const clearDrag = (): void => {
    setDragIdx(null);
    setDropAt(null);
  };

  const onDrop = (target: number): void => {
    const from = dragIdx;
    const drop = dropAt;
    clearDrag();
    if (from === null || drop === null || drop.index !== target || from === target) return;
    stopProgression(); // see removeAt — reorder desyncs the playing pulse
    setState((s) => {
      const next = [...s.progression];
      const [moved] = next.splice(from, 1);
      // The store is mutable from outside (assistant pushes); if the
      // progression shrank mid-drag, the stale index yields no chord.
      if (!moved) return {};
      let at = drop.index + (drop.pos === 'after' ? 1 : 0);
      if (from < at) at -= 1; // removal above shifted the insertion point
      next.splice(at, 0, moved);
      return { progression: next };
    });
  };

  const empty = progression.length === 0;

  return (
    <Card
      rounded="card"
      padding="lg"
      className="flex min-w-0 shrink-0 flex-col"
      ariaLabel="Chord progression"
      heading="Progression"
      subheading={
        empty
          ? 'Click chords in the key card to build one'
          : '⌥-click a key on the circle to transpose the progression into it'
      }
      headerAction={
        <>
          <NumberInput
            size="sm"
            className="w-24 shrink-0"
            value={bpm}
            onChange={(next) => {
              if (next != null) setState({ bpm: next });
            }}
            min={MIN_BPM}
            max={MAX_BPM}
            suffix="BPM"
            ariaLabel="Tempo in beats per minute"
          />
          <Select
            size="sm"
            label="Fill from preset"
            value={presetId}
            onChange={applyPreset}
            options={PRESET_OPTIONS}
            placement="auto"
          />
          <IconButton
            size="lg"
            title={playing ? 'Stop' : 'Play progression'}
            active={playing}
            onClick={playing ? stopProgression : playCurrentProgression}
            disabled={!playing && empty}
          >
            {playing ? <StopCircleIcon size={16} /> : <PlayIcon size={16} />}
          </IconButton>
          <IconButton
            size="lg"
            title="Copy progression"
            onClick={() => void copyProgression()}
            disabled={empty}
          >
            <CopyIcon size={16} />
          </IconButton>
          <IconButton
            size="lg"
            title="Clear progression"
            tone="danger"
            onClick={clearProgression}
            disabled={empty}
          >
            <TrashIcon size={16} />
          </IconButton>
        </>
      }
    >
      {/* Chip strip — scrolls horizontally past the card width, bar hidden
          by the global scrollbar rules. */}
      <div className="-mt-2 -mr-2 flex h-16 min-w-0 items-stretch gap-3 overflow-x-auto py-2 pr-2">
        {empty ? (
          <p className="circle-empty-strip flex flex-1 items-center px-4 text-meta t-tertiary whitespace-nowrap @max-xl:whitespace-normal">
            No chords yet — pick from the key card, a preset or the assistant.
          </p>
        ) : (
          progression.map((chord, i) => (
            <div
              // Index keys are fine here: chords carry no identity and the
              // list mutates only via the handlers above.
              key={`${i}-${chord.root}-${chord.quality}`}
              className={`group relative flex shrink-0 cursor-grab ${
                dragIdx === i ? 'opacity-50' : ''
              }`}
              draggable
              onDragStart={() => setDragIdx(i)}
              onDragEnd={clearDrag}
              onDragOver={(e) => {
                e.preventDefault();
                if (dragIdx === null || dragIdx === i) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const before = e.clientX - rect.left < rect.width / 2;
                setDropAt({ index: i, pos: before ? 'before' : 'after' });
              }}
              onDrop={(e) => {
                e.preventDefault();
                onDrop(i);
              }}
            >
              <button
                type="button"
                className={`circle-chip ring-focus h-full min-w-16 ${
                  playingIndex === i ? 'circle-chip-playing' : ''
                }`}
                onClick={() => previewChord(chord)}
                onMouseEnter={() => setState({ hoveredChord: chord })}
                onMouseLeave={() => setState({ hoveredChord: null })}
              >
                <span className="circle-chip-roman text-meta">{pretty(romanNumeral(chord, key))}</span>
                <span className="text-body font-medium whitespace-nowrap">
                  {pretty(chordName(chord))}
                </span>
              </button>
              {/* Remove — hover-revealed round chip on the chip's corner. */}
              <span className="absolute -right-1.5 -top-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
                <IconButton size="sm" title="Remove chord" onClick={() => removeAt(i)}>
                  <CloseIcon size={11} />
                </IconButton>
              </span>
              {dropAt?.index === i && (
                // Drop marker while dragging — a solid accent bar in the gap.
                <span
                  aria-hidden
                  className={`pointer-events-none absolute inset-y-1 w-1 rounded-full ${
                    dropAt.pos === 'before' ? '-left-[6px]' : '-right-[6px]'
                  }`}
                  style={{ background: accentSolid() }}
                />
              )}
            </div>
          ))
        )}
      </div>
    </Card>
  );
};
