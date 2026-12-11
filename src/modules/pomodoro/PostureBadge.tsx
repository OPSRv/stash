import type { Posture } from './api';
import { POSTURE_LABEL } from './constants';

/// Small pill rendering the posture's label + emoji. The tint is the posture's
/// identifier hue (same triples as the timeline blocks in pomodoro.css); text
/// uses the theme foreground so both light and dark themes stay readable.
const STYLES: Record<Posture, { bg: string; emoji: string }> = {
  sit: { bg: 'rgba(130, 150, 190, 0.22)', emoji: '💺' },
  stand: { bg: 'rgba(90, 180, 130, 0.22)', emoji: '🧍' },
  walk: { bg: 'rgba(220, 150, 90, 0.22)', emoji: '🚶' },
};

interface PostureBadgeProps {
  posture: Posture;
  size?: 'sm' | 'md';
}

export const PostureBadge = ({ posture, size = 'sm' }: PostureBadgeProps) => {
  const style = STYLES[posture];
  const px = size === 'md' ? 'px-2 py-1 text-meta' : 'px-1.5 py-0.5 text-meta';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full font-medium t-primary ${px}`}
      style={{ background: style.bg }}
      aria-label={`Posture: ${POSTURE_LABEL[posture]}`}
    >
      <span aria-hidden>{style.emoji}</span>
      {POSTURE_LABEL[posture]}
    </span>
  );
};
