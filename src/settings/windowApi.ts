import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LogicalSize } from '@tauri-apps/api/dpi';
import { loadSettings, readLegacySetting, saveSetting } from './store';
import {
  clampPopupSize,
  LEGACY_POPUP_MIN_SIZE,
  POPUP_DEFAULT_SIZE,
  type PopupSize,
} from './popupSize';

/// Whether the user has pinned the popup somewhere other than under the tray.
export const popupPositionStatus = (): Promise<boolean> =>
  invoke<boolean>('popup_position_status');

/// Drop the pinned position and snap the popup back under the tray icon.
export const popupPositionReset = (): Promise<void> => invoke('popup_position_reset');

/// Saved popup size, or `null` when the user never resized it. Falls back to
/// the legacy `popupWidth`/`popupHeight` keys, honouring them only when they
/// hold a real user choice (≥ the old floor) rather than the old 920×640
/// default that the store persisted for everyone.
export const loadPopupSize = async (): Promise<PopupSize | null> => {
  const s = await loadSettings();
  if (s.popupSize) return clampPopupSize(s.popupSize);
  const [w, h] = await Promise.all([
    readLegacySetting('popupWidth'),
    readLegacySetting('popupHeight'),
  ]);
  if (
    typeof w === 'number' &&
    typeof h === 'number' &&
    w >= LEGACY_POPUP_MIN_SIZE.width &&
    h >= LEGACY_POPUP_MIN_SIZE.height
  ) {
    return clampPopupSize({ width: w, height: h });
  }
  return null;
};

export const savePopupSize = (size: PopupSize): Promise<void> =>
  saveSetting('popupSize', clampPopupSize(size));

/// Apply a logical size to the popup window.
export const setPopupWindowSize = ({ width, height }: PopupSize): Promise<void> =>
  getCurrentWindow().setSize(new LogicalSize(width, height));

/// Restore the fresh-install size (1500×860) and forget the saved one.
export const resetPopupSize = async (): Promise<void> => {
  await setPopupWindowSize(POPUP_DEFAULT_SIZE);
  await saveSetting('popupSize', null);
};
