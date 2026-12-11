/** Rust ↔ light window contract. Dependency-free on purpose: the light
 *  window entry imports it without pulling the panel or its primitives. */

/** Rust → light window: what to paint. */
export const LIGHT_CONFIG_EVENT = 'light:config';

export type LightRect = { x: number; y: number; w: number; h: number };

export type LightWindowConfig = {
  /** Monotonic; a page keeps the newest config it has seen. */
  seq: number;
  color: [number, number, number];
  /** Window-local CSS px. Empty = nothing lit. */
  rects: LightRect[];
};
