import './TransportButton.css';
import type { ReactNode } from 'react';
import { Tooltip } from './Tooltip';

export type TransportButtonSize = 'sm' | 'md' | 'lg';
export type TransportButtonTone = 'accent' | 'neutral' | 'danger';

export interface TransportButtonProps {
  children: ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  disabled?: boolean;
  size?: TransportButtonSize;
  tone?: TransportButtonTone;
  'data-testid'?: string;
}

const SIZE_PX: Record<TransportButtonSize, number> = {
  sm: 24,
  md: 30,
  lg: 38,
};

/// Flat round transport button (play / stop / record). A neutral
/// `--bg-elev` disc at rest; `active` on the accent tone turns it into a
/// solid accent disc with an `--accent-fg` glyph — no halo, no pulse.
/// `title` feeds both `aria-label` and the shared `Tooltip`. Used as the
/// master play/pause of the Stems mixer and the drum machine.
export const TransportButton = ({
  children,
  onClick,
  title,
  active = false,
  disabled = false,
  size = 'md',
  tone = 'accent',
  'data-testid': dataTestId,
}: TransportButtonProps) => {
  const px = SIZE_PX[size];
  return (
    <Tooltip label={title}>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={title}
        aria-pressed={active}
        data-active={active ? 'true' : 'false'}
        data-tone={tone}
        data-testid={dataTestId}
        style={{ width: px, height: px }}
        className="stash-transport-btn"
      >
        {children}
      </button>
    </Tooltip>
  );
};
