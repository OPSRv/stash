import { useEffect, useRef } from 'react';
import { IconButton } from '../../../shared/ui/IconButton';
import { CloseIcon } from '../../../shared/ui/icons';
import type { CountInBeat } from '../hooks/useRecorderEngine';
import { CountInDisplay } from './CountInDisplay';

type Props = {
  stream: MediaStream;
  recording: boolean;
  /** Count-in running: undefined when idle / recording, null while arming. */
  countInBeat?: CountInBeat | null;
  /** Formatted take clock, shown while recording. */
  clock: string;
  onClose: () => void;
};

/** Live, muted camera monitor for video takes. Mirrored like a selfie view so
 *  moving your hand left moves it left on screen — the saved file is NOT
 *  mirrored (only this element is flipped). */
export const CameraPreview = ({ stream, recording, countInBeat, clock, onClose }: Props) => {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    void el.play().catch(() => {});
    return () => {
      el.srcObject = null;
    };
  }, [stream]);

  return (
    <div
      className="recorder-cam group relative overflow-hidden bg-black"
      data-recording={recording || undefined}
    >
      <video
        ref={ref}
        muted
        playsInline
        autoPlay
        className="recorder-cam-video block h-full w-full object-cover"
        aria-label="Camera preview"
      />
      {countInBeat !== undefined && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <CountInDisplay beat={countInBeat} variant="overlay" />
        </div>
      )}
      {recording ? (
        <div className="absolute left-2 top-2 flex items-center gap-1.5 recorder-scrim rounded-full px-2 py-0.5 text-meta tabular-nums">
          <span className="recorder-rec-dot" aria-hidden />
          {clock}
        </div>
      ) : countInBeat !== undefined ? null : (
        <div className="absolute right-2 top-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
          <IconButton onClick={onClose} title="Turn camera off" tooltipSide="left">
            <CloseIcon size={12} />
          </IconButton>
        </div>
      )}
    </div>
  );
};
