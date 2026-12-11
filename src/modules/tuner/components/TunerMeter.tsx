/* Flat cents meter: a chunky `--bg-track` bar with a centre mark and the
 * in-tune window tinted success-soft. A solid dot rides the bar at the
 * current offset (±50 ¢ edge to edge) — accent while off pitch, success once
 * in tune; hidden while no pitch is detected. */

type Props = {
  /** Signed cents from the target, clamped to ±50 for display. */
  cents: number;
  /** A pitch is currently detected. */
  active: boolean;
  /** Within the in-tune window. */
  inTune: boolean;
  /** Half-width of the in-tune window in cents. */
  windowCents: number;
};

const MAX_CENTS = 50;

const pct = (c: number) => 50 + (Math.max(-MAX_CENTS, Math.min(MAX_CENTS, c)) / MAX_CENTS) * 50;

export const TunerMeter = ({ cents, active, inTune, windowCents }: Props) => {
  const zoneW = (windowCents / MAX_CENTS) * 50 * 2;
  return (
    <div className="tuner-meter" aria-hidden="true">
      <div className="tuner-meter-track">
        <span className="tuner-meter-zone" style={{ left: `${50 - zoneW / 2}%`, width: `${zoneW}%` }} />
        <span className="tuner-meter-centre" />
        {active && (
          <span
            className="tuner-meter-dot"
            data-tuned={inTune || undefined}
            style={{ left: `${pct(cents)}%` }}
          />
        )}
      </div>
      <div className="tuner-meter-scale text-meta t-tertiary tabular-nums">
        <span>♭ −50</span>
        <span>0</span>
        <span>+50 ♯</span>
      </div>
    </div>
  );
};
