// Blocks the browser context menu across the whole app, keeping it
// in input fields, where it is needed for copy/paste/spellcheck.
const EDITABLE_SELECTOR =
  'input, textarea, [contenteditable="true"], [contenteditable=""]';

export function installContextMenuGuard(target: Window): () => void {
  const handler = (e: MouseEvent) => {
    const node = e.target as HTMLElement | null;
    if (node?.closest?.(EDITABLE_SELECTOR)) return;
    e.preventDefault();
  };
  target.addEventListener('contextmenu', handler);
  return () => target.removeEventListener('contextmenu', handler);
}
