import type { ReactNode } from 'react';
import { isAudible } from '../../../shared/audio/mixPolicy';
import { LevelMeter, type LevelMeterHandle } from '../../../shared/ui/LevelMeter';
import { RangeSlider } from '../../../shared/ui/RangeSlider';
import { TrackToggle } from '../../../shared/ui/TrackToggle';
import { MASTER_L, MASTER_R } from './previewEngine';
import { TrackTitle, type TrackActions } from './TrackTitle';
import {
  formatGainDb,
  formatPan,
  GAIN_DB_MAX,
  GAIN_DB_MIN,
  type Master,
  type Track,
} from './timeline.types';

export type TrackPatch = { gain_db?: number; pan?: number; muted?: boolean; solo?: boolean };

/** dB fader: −∞ … +12 dB, double-click → 0 dB, value shown beside it. */
const Fader = ({
  label,
  db,
  onChange,
}: {
  label: string;
  db: number;
  onChange: (db: number, coalesce?: boolean) => void;
}) => (
  <>
    <RangeSlider
      size="sm"
      className="min-w-0 flex-1"
      label={`${label} level`}
      min={GAIN_DB_MIN}
      max={GAIN_DB_MAX}
      step={0.5}
      value={db}
      valueText={`${formatGainDb(db)} dB`}
      onChange={(v) => onChange(v, true)}
      onDoubleClick={() => onChange(0)}
    />
    <span className="take-mix-db shrink-0 text-meta tabular-nums t-secondary" aria-hidden>
      {formatGainDb(db)}
    </span>
  </>
);

type HeaderProps = {
  track: Track;
  height: number;
  anySolo: boolean;
  /** Meters exist only when the preview runs through Web Audio. */
  meter: ((h: LevelMeterHandle | null) => void) | null;
  onChange: (patch: TrackPatch, coalesce?: string) => void;
  /** Extra readout after the name (A/V offset badge, lane position). */
  extra?: ReactNode;
  /** Rename / reorder / remove (null = none). */
  actions: TrackActions | null;
};

/** Mixer header left of an audio lane: name, mute / solo, fader, pan and a
 *  post-fader meter. Double-click a slider to reset it. */
export const TrackHeader = ({ track, height, anySolo, meter, onChange, extra, actions }: HeaderProps) => {
  const heard = isAudible(track, anySolo) && track.gain_db > GAIN_DB_MIN;
  return (
    <div className="take-tr-label take-mix-head group relative" style={{ height }} data-silent={!heard || undefined}>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
        <div className="take-mix-row flex min-w-0 items-center">
          <TrackTitle track={track} actions={actions} />
          {extra}
          <TrackToggle
            tone="mute"
            active={track.muted}
            title={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
            onClick={() => onChange({ muted: !track.muted })}
          >
            M
          </TrackToggle>
          <TrackToggle
            tone="solo"
            active={track.solo}
            title={track.solo ? `Unsolo ${track.name}` : `Solo ${track.name}`}
            onClick={() => onChange({ solo: !track.solo })}
          >
            S
          </TrackToggle>
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <Fader
            label={track.name}
            db={track.gain_db}
            onChange={(gain_db, coalesce) => onChange({ gain_db }, coalesce ? `gain:${track.id}` : undefined)}
          />
          <RangeSlider
            size="sm"
            showFill={false}
            className="take-mix-pan shrink-0"
            label={`${track.name} pan`}
            min={-1}
            max={1}
            step={0.05}
            value={track.pan}
            valueText={formatPan(track.pan)}
            onChange={(pan) => onChange({ pan }, `pan:${track.id}`)}
            onDoubleClick={() => onChange({ pan: 0 })}
          />
        </div>
      </div>
      {meter && (
        <LevelMeter ref={meter} orientation="vertical" label={`${track.name} level meter`} className="take-mix-meter" />
      )}
    </div>
  );
};

type MasterProps = {
  master: Master;
  meter: ((id: string) => (h: LevelMeterHandle | null) => void) | null;
  onChange: (patch: { gain_db?: number; muted?: boolean }, coalesce?: string) => void;
};

/** Master strip: fader + mute in the header column, stereo meter across the
 *  lane area. Always visible under the lanes. */
export const MasterStrip = ({ master, meter, onChange }: MasterProps) => (
  <div className="take-mix-master flex min-w-0" role="group" aria-label="Master">
    <div className="take-tr-gutter take-tr-label take-mix-head flex shrink-0 items-center gap-1">
      <span className="shrink-0 text-meta font-medium t-primary">Master</span>
      <Fader
        label="Master"
        db={master.gain_db}
        onChange={(gain_db, coalesce) => onChange({ gain_db }, coalesce ? 'gain:master' : undefined)}
      />
      <TrackToggle
        tone="mute"
        active={master.muted}
        title={master.muted ? 'Unmute the master' : 'Mute the master'}
        onClick={() => onChange({ muted: !master.muted })}
      >
        M
      </TrackToggle>
    </div>
    <div className="take-tr-label flex min-w-0 flex-1 flex-col justify-center gap-1 px-2">
      {meter ? (
        <>
          <LevelMeter ref={meter(MASTER_L)} label="Master left level meter" />
          <LevelMeter ref={meter(MASTER_R)} label="Master right level meter" />
        </>
      ) : (
        <span className="text-meta t-tertiary">Meters need the Web Audio preview — levels still apply</span>
      )}
    </div>
  </div>
);
