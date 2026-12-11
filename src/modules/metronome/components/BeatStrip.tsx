type Props = {
  numerator: number;
  accents: boolean[];
  activeBeat: number;
  onToggleAccent: (idx: number) => void;
};

/** One flat dot per beat. The playing beat is solid accent, accented beats
 *  carry an accent-soft fill, the rest sit on `--bg-track`. Each dot is a
 *  switch — clicking toggles that beat's accent. */
export const BeatStrip = ({ numerator, accents, activeBeat, onToggleAccent }: Props) => (
  <div className="metro-beats" data-testid="beat-strip">
    {Array.from({ length: numerator }, (_, i) => {
      const isAccent = accents[i] ?? false;
      return (
        <button
          key={i}
          type="button"
          role="switch"
          aria-checked={isAccent}
          aria-label={`Beat ${i + 1}${isAccent ? ' (accent)' : ''}`}
          onClick={() => onToggleAccent(i)}
          className="metro-beat ring-focus"
          data-accent={isAccent || undefined}
          data-active={i === activeBeat || undefined}
          data-testid={`beat-dot-${i}`}
        >
          <span className="metro-beat-dot" aria-hidden="true" />
        </button>
      );
    })}
  </div>
);
