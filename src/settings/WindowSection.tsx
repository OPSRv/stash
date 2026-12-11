import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '../shared/ui/Button';
import { Toggle } from '../shared/ui/Toggle';
import { SettingRow } from './SettingRow';
import { SettingsSection } from './SettingsLayout';
import { popupPositionReset, popupPositionStatus, resetPopupSize } from './windowApi';

interface WindowSectionProps {
  autostartOn: boolean;
  onToggleAutostart: (next: boolean) => void;
}

/// Window-behaviour rows: launch-at-login + popup position + popup size. Lives under
/// General because both shape *how* the window appears, not the look of
/// it (theme/accent stay in Appearance).
export const WindowSection = ({ autostartOn, onToggleAutostart }: WindowSectionProps) => {
  const [posMoved, setPosMoved] = useState(false);

  useEffect(() => {
    popupPositionStatus().then(setPosMoved).catch(() => {});
    const unlistenPromise = listen<boolean>('popup:position_changed', (e) =>
      setPosMoved(e.payload),
    );
    return () => {
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, []);

  return (
    <SettingsSection label="Window">
      <SettingRow
        title="Launch at login"
        description="Starts Stash quietly in the menubar when you log in."
        control={
          <Toggle
            checked={autostartOn}
            onChange={onToggleAutostart}
            label="Launch at login"
          />
        }
      />
      <SettingRow
        title="Position"
        description={
          posMoved
            ? 'Custom position — pinned where you dropped it. Reset to snap back under the tray icon.'
            : 'Follows the menubar icon. Drag the popup by its tab header to pin it anywhere.'
        }
        control={
          <Button
            size="sm"
            variant="solid"
            disabled={!posMoved}
            onClick={() => {
              popupPositionReset().catch(() => {});
            }}
          >
            Reset position
          </Button>
        }
      />
      <SettingRow
        title="Size"
        description="Drag any edge of the popup to resize it — down to phone width. Reset restores the default 1500×860."
        control={
          <Button
            size="sm"
            variant="solid"
            onClick={() => {
              resetPopupSize().catch(() => {});
            }}
          >
            Reset size
          </Button>
        }
      />
    </SettingsSection>
  );
};
