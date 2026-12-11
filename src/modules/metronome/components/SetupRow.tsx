import type { ReactNode } from 'react';

/** One tile of the setup sheet: a flat `--bg-elev` inner surface with the
 *  caption on the left and its control(s) on the right. Tiles are separated
 *  by the sheet's gap, never by hairlines. `align="start"` top-aligns the
 *  body for tall rows (Trainer). */
type SetupRowProps = {
  label: string;
  children: ReactNode;
  align?: 'center' | 'start';
};

export const SetupRow = ({ label, children, align = 'center' }: SetupRowProps) => (
  <div className="metro-row" data-align={align}>
    <span className="metro-row-label text-meta t-secondary">{label}</span>
    <div className="metro-row-body">{children}</div>
  </div>
);
