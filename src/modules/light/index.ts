/* Embedded-only module: hosted by the Studio tab's Light section, so it
 * exports its panel instead of a `ModuleDefinition` — there is no tab in
 * `registry.ts`. The Studio shell lazy-imports from here, which keeps the
 * panel off-heap until the Light section is first opened. The light windows
 * themselves are a separate entry (`light.html` → `window/main.ts`). */
export { LightPanel } from './LightPanel';
