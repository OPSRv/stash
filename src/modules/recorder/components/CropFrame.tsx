import { useRef, type KeyboardEvent, type PointerEvent } from 'react';
import type { CropRect } from '../recorder.constants';

type Box = { left: number; top: number; width: number; height: number };

type Props = {
  /** The picture's rendered rect inside the stage (letterbox excluded), px. */
  box: Box;
  /** Frame in DISPLAY coordinates (as seen, i.e. after any mirroring), 0..1. */
  rect: CropRect;
  /** Move the frame's top-left to (x, y), display coords — the parent clamps. */
  onMoveTo: (x: number, y: number) => void;
};

const NUDGE = 0.01;
const NUDGE_BIG = 0.1;

/** Crop frame over the take: everything outside is dimmed, the frame drags
 *  (pointer capture) and nudges with the arrow keys when focused. Rule-of-
 *  thirds guides help framing. Positioned over the picture's actual content
 *  box, so `object-contain` letterboxing never lets it stray off the image. */
export const CropFrame = ({ box, rect, onMoveTo }: Props) => {
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { px: e.clientX, py: e.clientY, x: rect.x, y: rect.y };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || box.width <= 0 || box.height <= 0) return;
    onMoveTo(d.x + (e.clientX - d.px) / box.width, d.y + (e.clientY - d.py) / box.height);
  };

  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? NUDGE_BIG : NUDGE;
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const d = delta[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    onMoveTo(rect.x + d[0], rect.y + d[1]);
  };

  return (
    <div
      className="take-crop pointer-events-none absolute overflow-hidden"
      style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
    >
      <div
        role="group"
        aria-label="Crop frame. Drag or use the arrow keys to move it; Shift moves further."
        tabIndex={0}
        data-own-arrows
        className="take-crop-frame pointer-events-auto absolute"
        style={{
          left: `${rect.x * 100}%`,
          top: `${rect.y * 100}%`,
          width: `${rect.w * 100}%`,
          height: `${rect.h * 100}%`,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      />
    </div>
  );
};
