import { Button } from '../../../shared/ui/Button';
import { Card } from '../../../shared/ui/Card';
import { NumberInput } from '../../../shared/ui/NumberInput';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import {
  clipLen,
  DEFAULT_AUDIO_FADE_MS,
  DEFAULT_VIDEO_FADE_MS,
  formatGainDb,
  GAIN_DB_MAX,
  GAIN_DB_MIN,
  type Clip,
  type TimelineOp,
} from './timeline.types';

type Props = {
  clip: Clip;
  /** The selection is the clip's whole link group: fades reach every member. */
  linked: boolean;
  disabled: boolean;
  /** One undo step per gesture (`coalesce` merges a drag / typing). */
  onEdit: (ops: TimelineOp[], coalesce?: string) => void;
};

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex items-center gap-2">
    <span className="w-16 shrink-0 text-meta t-secondary">{label}</span>
    <div className="flex min-w-0 flex-1 items-center gap-1">{children}</div>
  </div>
);

/**
 * The selected clip's level and fades (shown when one clip — or one linked
 * group — is selected). The level is the clip's own, on top of its track
 * fader (sound clips only); fades are linear and always fit the clip.
 */
export const ClipInspector = ({ clip, linked, disabled, onEdit }: Props) => {
  const audio = clip.stream === 'audio';
  const len = clipLen(clip);
  const set = (patch: { gain_db?: number; fade_in_ms?: number; fade_out_ms?: number }, coalesce?: string) =>
    onEdit([{ op: 'set_clip', clip: clip.id, ...patch, ...(linked ? { linked: true } : {}) }], coalesce);
  const fade = (side: 'in' | 'out', v: number | null) =>
    set(side === 'in' ? { fade_in_ms: Math.max(0, v ?? 0) } : { fade_out_ms: Math.max(0, v ?? 0) }, `fade-${side}:${clip.id}`);
  const def = audio && !linked ? DEFAULT_AUDIO_FADE_MS : DEFAULT_VIDEO_FADE_MS;
  const untouched = clip.gain_db === 0 && clip.fade_in_ms === 0 && clip.fade_out_ms === 0;
  return (
    <Card rounded="card" padding="lg" heading={linked ? 'Linked clips' : audio ? 'Sound clip' : 'Picture clip'} className="shrink-0">
      <div className="flex flex-col gap-2">
        {audio && (
          <Row label="Level">
            <RangeSlider
              size="sm"
              className="min-w-0 flex-1"
              label="Clip level"
              min={GAIN_DB_MIN}
              max={GAIN_DB_MAX}
              step={0.5}
              value={clip.gain_db}
              valueText={`${formatGainDb(clip.gain_db)} dB`}
              disabled={disabled}
              onChange={(gain_db) => set({ gain_db }, `gain:${clip.id}`)}
              onDoubleClick={() => set({ gain_db: 0 })}
            />
            <span className="w-10 shrink-0 text-right text-meta tabular-nums t-secondary" aria-hidden>
              {formatGainDb(clip.gain_db)}
            </span>
          </Row>
        )}
        <Row label="Fade in">
          <NumberInput
            size="sm"
            className="min-w-0 flex-1"
            value={clip.fade_in_ms}
            min={0}
            max={len}
            step={10}
            suffix="ms"
            ariaLabel="Fade in (ms)"
            disabled={disabled}
            onChange={(v) => fade('in', v)}
          />
        </Row>
        <Row label="Fade out">
          <NumberInput
            size="sm"
            className="min-w-0 flex-1"
            value={clip.fade_out_ms}
            min={0}
            max={len}
            step={10}
            suffix="ms"
            ariaLabel="Fade out (ms)"
            disabled={disabled}
            onChange={(v) => fade('out', v)}
          />
        </Row>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="soft"
            disabled={disabled}
            onClick={() => set({ fade_in_ms: def, fade_out_ms: def })}
            title={`Fade both ends by ${def} ms (⌘D)`}
          >
            Default fades
          </Button>
          <Button
            size="sm"
            disabled={disabled || untouched}
            onClick={() => set(audio ? { gain_db: 0, fade_in_ms: 0, fade_out_ms: 0 } : { fade_in_ms: 0, fade_out_ms: 0 })}
            title="Level back to 0 dB, no fades"
          >
            Reset
          </Button>
        </div>
        <p className="text-meta t-tertiary">
          {audio ? 'Linear fades from / to silence. ⌥↑ / ⌥↓ nudge the level by 1 dB.' : 'Linear fades from / to black.'}
        </p>
      </div>
    </Card>
  );
};
