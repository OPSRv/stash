/// Single source of truth (TS side) for the popup window's size limits.
/// `src-tauri/tauri.conf.json` (popup window `width`/`height`/`minWidth`/
/// `minHeight`) must mirror these values — JSON can't import them.

export interface PopupSize {
  width: number;
  height: number;
}

/** Smallest logical size the popup can be dragged to (phone layout floor). */
export const POPUP_MIN_SIZE: PopupSize = { width: 380, height: 560 };

/** Size of a fresh install and the target of Settings → "Reset size". */
export const POPUP_DEFAULT_SIZE: PopupSize = { width: 1500, height: 860 };

/**
 * Before the minimum dropped to 380×560 the size lived in `popupWidth` /
 * `popupHeight` and was only ever written at or above this floor; anything
 * smaller there is the old 920×640 default, not a user choice.
 */
export const LEGACY_POPUP_MIN_SIZE: PopupSize = { width: 1500, height: 840 };

export const clampPopupSize = ({ width, height }: PopupSize): PopupSize => ({
  width: Math.max(POPUP_MIN_SIZE.width, Math.round(width)),
  height: Math.max(POPUP_MIN_SIZE.height, Math.round(height)),
});
