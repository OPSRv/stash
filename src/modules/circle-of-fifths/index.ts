/* Embedded-only module: hosted by the Studio tab's Circle section, so it
 * exports its shell instead of a `ModuleDefinition` — there is no tab in
 * `registry.ts`. The Studio shell lazy-imports from here, which keeps the
 * whole module off-heap until the Circle section is first opened. */
export { CircleShell } from './CircleShell';
