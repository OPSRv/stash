/* Embedded-only module: hosted by the Studio tab's Drums section, so it
 * exports its shell instead of a `ModuleDefinition` — there is no tab in
 * `registry.ts`. The Studio shell lazy-imports from here, which keeps the
 * whole module (synth, sequencer, renderer) off-heap until Drums is opened. */
export { DrumsShell } from './DrumsShell';
