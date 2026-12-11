// Entry of the `light-<display>` windows (light.html). Deliberately no React
// and no styles beyond the HTML shell: it paints the lit rects Rust sends and
// nothing else, so each window costs one tiny chunk.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { LIGHT_CONFIG_EVENT, type LightWindowConfig } from '../lightProtocol';

const root = document.getElementById('light') as HTMLDivElement;
let lastSeq = -1;

const paint = (cfg: LightWindowConfig | null) => {
  // Pull and push can race: keep the newest only.
  if (!cfg || cfg.seq <= lastSeq) return;
  lastSeq = cfg.seq;
  const [r, g, b] = cfg.color;
  const fill = `rgb(${r}, ${g}, ${b})`;
  root.replaceChildren(
    ...cfg.rects.map(({ x, y, w, h }) => {
      const el = document.createElement('div');
      el.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${fill}`;
      return el;
    }),
  );
};

void listen<LightWindowConfig>(LIGHT_CONFIG_EVENT, (e) => paint(e.payload));
void invoke<LightWindowConfig | null>('light_window_config')
  .then(paint)
  .catch(() => {});
