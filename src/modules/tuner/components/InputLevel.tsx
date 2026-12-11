import { useEffect, useRef } from 'react';
import type { TunerFrameListener } from '../hooks/useTuner';

/* Thin input-level bar under the input picker — proof the mic hears the
 * guitar before any pitch is detected. Scaled via a CSS var from the frame
 * stream (fast attack, slow release) — no React renders. */

type Props = {
  subscribe: (fn: TunerFrameListener) => () => void;
  listening: boolean;
};

export const InputLevel = ({ subscribe, listening }: Props) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!listening) {
      el.style.setProperty('--tuner-level', '0');
      return;
    }
    let shown = 0;
    let lastText = '';
    return subscribe(({ level }) => {
      shown = level > shown ? level : shown + (level - shown) * 0.08;
      el.style.setProperty('--tuner-level', shown.toFixed(3));
      // Coarse 10 % steps for assistive tech — no per-frame attribute churn.
      const text = `${Math.round(shown * 10) * 10}%`;
      if (text !== lastText) {
        lastText = text;
        el.setAttribute('aria-valuenow', String(Math.round(shown * 10) * 10));
      }
    });
  }, [subscribe, listening]);

  return (
    <div
      ref={ref}
      className="tuner-level"
      data-on={listening || undefined}
      role="meter"
      aria-label="Input level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
    >
      <span className="tuner-level__fill" />
    </div>
  );
};
