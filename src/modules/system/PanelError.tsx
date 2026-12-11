import { EmptyState } from '../../shared/ui/EmptyState';

/// Error state of a list-shaped System panel, composed inside the panel
/// card (centred glyph + title + message) instead of a raw red line.
export const PanelError = ({ error }: { error: string }) => (
  <EmptyState
    glyph
    icon={
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      </svg>
    }
    title="Couldn't load this panel"
    description={`Error: ${error}`}
  />
);
