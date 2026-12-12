/** Small browser helpers of the take editor: boolean preferences in
 *  localStorage and the stage's fullscreen toggle. */

export const readFlag = (key: string): boolean => {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};

export const writeFlag = (key: string, on: boolean) => {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // best-effort preference
  }
};

type FullscreenEl = HTMLElement & { webkitRequestFullscreen?: () => void };
type FullscreenDoc = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };

/** Leave fullscreen, or put `el` in it (WebKit-prefixed fallback). */
export const toggleFullscreenOf = (el: HTMLElement | null) => {
  const d = document as FullscreenDoc;
  if (d.fullscreenElement ?? d.webkitFullscreenElement) {
    if (d.exitFullscreen) void d.exitFullscreen().catch(() => {});
    else d.webkitExitFullscreen?.();
    return;
  }
  const f = el as FullscreenEl | null;
  if (!f) return;
  if (f.requestFullscreen) void f.requestFullscreen().catch(() => {});
  else f.webkitRequestFullscreen?.();
};
