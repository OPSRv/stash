import { useEffect, useRef, useState, type RefObject } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { isImportable } from './AddTrackMenu';

type Args = {
  /** The lane area: drops (and the hover highlight) count only over it. */
  targetRef: RefObject<HTMLElement | null>;
  disabled: boolean;
  /** Files dropped at viewport point (clientX, clientY). */
  onDrop: (paths: string[], clientX: number, clientY: number) => void;
};

/** Is the webview point (physical px) over `el`? */
const over = (el: HTMLElement | null, p: { x: number; y: number }) => {
  if (!el) return null;
  const dpr = window.devicePixelRatio || 1;
  const x = p.x / dpr;
  const y = p.y / dpr;
  const r = el.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom ? { x, y } : null;
};

/**
 * Audio / video files dragged from Finder onto the editor's lanes: `over`
 * while a supported file hovers them, `onDrop` with the drop point (the
 * editor turns it into a time and a track). The OS-level Tauri event is
 * the only one carrying real paths (see `separator/DropZone.tsx`).
 */
export const useMediaDrop = ({ targetRef, disabled, onDrop }: Args): boolean => {
  const [hovering, setHovering] = useState(false);
  const latest = useRef({ onDrop, disabled });
  latest.current = { onDrop, disabled };

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let wanted = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === 'enter') {
          wanted = !latest.current.disabled && p.paths.some(isImportable);
          setHovering(wanted && over(targetRef.current, p.position) !== null);
        } else if (p.type === 'over') {
          setHovering(wanted && over(targetRef.current, p.position) !== null);
        } else if (p.type === 'leave') {
          wanted = false;
          setHovering(false);
        } else if (p.type === 'drop') {
          setHovering(false);
          wanted = false;
          const at = over(targetRef.current, p.position);
          const files = p.paths.filter(isImportable);
          if (at && files.length > 0 && !latest.current.disabled) latest.current.onDrop(files, at.x, at.y);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* outside Tauri (tests, vite) — no drops */
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [targetRef]);

  return hovering;
};
