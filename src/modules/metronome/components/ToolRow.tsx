import type { ReactNode } from 'react';
import { Toggle } from '../../../shared/ui/Toggle';
import { SetupRow } from './SetupRow';

type ToolRowProps = {
  label: string;
  enabled: boolean;
  onToggle: (on: boolean) => void;
  /** Accessible name of the switch. */
  toggleLabel: string;
  /** One-line state hint beside the switch. */
  hint: ReactNode;
  testId?: string;
  children: ReactNode;
};

/** A setup tile with an on/off switch whose fields reveal below it
 *  (grid-rows 0fr → 1fr) and drop from tab + a11y order while off. */
export const ToolRow = ({ label, enabled, onToggle, toggleLabel, hint, testId, children }: ToolRowProps) => (
  <SetupRow label={label} align="start">
    <div className="metro-tool" data-testid={testId}>
      <div className="metro-tool-head">
        <Toggle checked={enabled} onChange={onToggle} label={toggleLabel} />
        <span className="min-w-0 text-meta t-tertiary">{hint}</span>
      </div>
      <div className="metro-tool-bay" data-open={enabled || undefined}>
        <div className="metro-tool-bay-inner">
          <div className="metro-tool-fields" inert={!enabled}>
            {children}
          </div>
        </div>
      </div>
    </div>
  </SetupRow>
);

/** A labelled control inside a tool bay: caption above, control below. */
export const ToolField = ({ caption, children }: { caption: string; children: ReactNode }) => (
  <div className="metro-tool-field">
    <span className="text-meta t-tertiary">{caption}</span>
    {children}
  </div>
);
