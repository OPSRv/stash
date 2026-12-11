/* Embedded-only module: hosted by the Studio tab's Tuner section, so it
 * exports its shell instead of a `ModuleDefinition` — there is no tab in
 * `registry.ts`. The Studio shell lazy-imports from here, which keeps the mic
 * capture + pitch detection off-heap until the Tuner section is opened. */
export { TunerShell } from './TunerShell';
