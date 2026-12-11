/* Embedded-only module: hosted by the Studio tab's "Practice journal"
 * section (no tab in `registry.ts`). Studio lazy-imports from here, so the
 * journal stays off-heap until the section is first opened. Capture runs in
 * Rust (`src-tauri/src/modules/practice`), independent of this view. */
export { PracticeJournal } from './PracticeJournal';
