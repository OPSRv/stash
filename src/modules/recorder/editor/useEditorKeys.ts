import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

const OVERLAYS = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

/** A menu / dialog / popover other than the editor (or a surface around it)
 *  is up — it owns the keyboard (its Esc, arrows, Enter). */
const overlayOpen = (root: HTMLElement | null): boolean => {
  for (const el of document.querySelectorAll(OVERLAYS)) {
    if (el === root || el.contains(root) || el.closest('[hidden]')) continue;
    return true;
  }
  return false;
};

/** Text-entry targets own every key; range inputs and our handle sliders own
 *  their navigation keys. */
const isTextField = (el: Element | null): boolean => {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  return !['range', 'checkbox', 'radio', 'button'].includes(type);
};
const ownsNavKeys = (el: Element | null): boolean =>
  el instanceof HTMLElement &&
  ((el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'range') ||
    el.closest('[data-own-arrows]') !== null ||
    el.getAttribute('role') === 'slider');
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/** Enter on these keeps its native meaning (activate / submit) instead of Apply. */
const isInteractive = (el: Element | null): boolean =>
  el instanceof HTMLElement &&
  el.closest('button, a, input, select, textarea, [role="button"], [role="slider"], [role="tab"]') !== null;

type Args = {
  /** Plain keys (no ⌘ / ⌃ / ⌥); return true when handled. */
  onKey: (e: KeyboardEvent) => boolean;
  /** Modified keys (⌘ / ⌃ / ⌥) besides undo / redo; return true when
   *  handled — anything else passes through to the app. */
  onChord: (e: KeyboardEvent) => boolean;
  /** ⌘Z / ⌃Z undo; ⇧⌘Z / ⌃⇧Z / ⌃Y (and ⌘Y) redo — also while a slider or
   *  button has focus; only text fields keep their native text undo. */
  onUndo: () => void;
  onRedo: () => void;
  /** A confirmation dialog owns the keyboard. */
  suspended: boolean;
  /** The editor's own dialog element: any OTHER open menu / dialog
   *  (context menus, confirmations, popovers) suspends the editor's keys. */
  root: RefObject<HTMLElement | null>;
  /** The cheatsheet is open: only Esc / ? (close it) and Tab (its trap). */
  sheetOpen: boolean;
  closeSheet: () => void;
};

/** The editor's keyboard: a window capture listener that runs before the
 *  PopupShell / Studio / Drums handlers and shields them while the editor is
 *  open (a modal surface). Modified shortcuts it takes: undo / redo and what
 *  `onChord` claims (split, link, zoom, A/V nudge) — every other ⌘ / ⌃ / ⌥
 *  chord (app shortcuts, copy, tab switch) passes through untouched, and
 *  text fields keep all their keys. */
export const useEditorKeys = ({ onKey, onChord, onUndo, onRedo, suspended, root, sheetOpen, closeSheet }: Args) => {
  const latest = useRef({ onKey, onChord, onUndo, onRedo, suspended, sheetOpen, closeSheet });
  useLayoutEffect(() => {
    latest.current = { onKey, onChord, onUndo, onRedo, suspended, sheetOpen, closeSheet };
  });

  useEffect(() => {
    const shield = (e: KeyboardEvent) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const k = latest.current;
      if (k.suspended) return;
      if (k.sheetOpen) {
        if (e.key === 'Escape' || e.key === '?') {
          e.preventDefault();
          k.closeSheet();
        }
        if (e.key !== 'Tab') shield(e);
        return;
      }
      if (overlayOpen(root.current)) return;
      const target = document.activeElement;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !isTextField(target)) {
        // `code` too: with a non-Latin layout (Ukrainian) `key` is 'я' / 'н'.
        const key =
          e.code === 'KeyZ' ? 'z' : e.code === 'KeyY' ? 'y' : e.key.toLowerCase();
        if (key === 'z' || key === 'y') {
          e.preventDefault();
          shield(e);
          if (key === 'y' || e.shiftKey) k.onRedo();
          else k.onUndo();
          return;
        }
      }
      if (isTextField(target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) {
        if (NAV_KEYS.has(e.key) && ownsNavKeys(target)) return;
        if (k.onChord(e)) {
          e.preventDefault();
          shield(e);
        }
        return;
      }
      if (NAV_KEYS.has(e.key) && ownsNavKeys(target)) return;
      if (e.key === 'Tab' || (e.key === 'Enter' && isInteractive(target))) return;
      if (k.onKey(e)) {
        e.preventDefault();
        shield(e);
        return;
      }
      // Unhandled keys must not leak to the views underneath (pedal toggles,
      // tap tempo, drum transport…).
      if (e.key.length === 1 || NAV_KEYS.has(e.key)) shield(e);
    };
    // A focused button would otherwise activate on Space's keyup.
    const onKeyUp = (e: KeyboardEvent) => {
      const k = latest.current;
      if (k.suspended || k.sheetOpen || overlayOpen(root.current)) return;
      if (e.key !== ' ' || isTextField(document.activeElement)) return;
      e.preventDefault();
      shield(e);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [root]);
};
