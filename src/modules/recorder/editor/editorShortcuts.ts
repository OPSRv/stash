import type { ShortcutGroup } from '../../../shared/ui/Cheatsheet';

/** The take editor's cheatsheet (?). Keep in step with `takeEditorKeys.ts`
 *  — video-only keys (fullscreen, crop, A/V sync) are left out for an audio
 *  take. */
export const editorShortcuts = (isVideo: boolean): ShortcutGroup[] =>
  ALL.filter((g) => isVideo || g.title !== 'A/V sync').map((g) =>
    isVideo ? g : { ...g, items: g.items.filter((i) => !VIDEO_ONLY.has(i.keys[0])) },
  );

const VIDEO_ONLY = new Set(['F', '⇧C']);
const isVideoEsc = 'Cancel the pending offset → close the crop → clear the selection → close';

const ALL: ShortcutGroup[] = [
  {
    title: 'Playback',
    items: [
      { keys: ['Space'], label: 'Play / pause' },
      { keys: ['L'], label: 'Play · again: 2× → 4×' },
      { keys: ['K'], label: 'Pause (speed back to the speed control)' },
      { keys: ['J'], label: 'Reverse shuttle (picture only, sound silent) · again: 2× → 4× · K stops · L plays forward' },
      { keys: ['←', '→', ',', '.'], label: 'Previous / next frame' },
      { keys: ['⇧←', '⇧→'], label: 'Back / forward 1 s' },
      { keys: ['↑', '↓'], label: 'Previous / next edit point' },
      { keys: ['Home', 'End'], label: 'Start / end of the edit' },
      { keys: ['I', 'O'], label: 'Set loop / trim in / out at the playhead' },
      { keys: ['⇧L'], label: 'Loop' },
      { keys: ['M'], label: 'Mute the monitor' },
      { keys: ['F'], label: 'Fullscreen' },
      { keys: ['⇧C'], label: 'Crop frame' },
      { keys: ['PgUp', 'PgDn'], label: 'Previous / next take' },
    ],
  },
  {
    title: 'Clips',
    items: [
      { keys: ['V', 'C'], label: 'Select tool / Razor tool' },
      { keys: ['S'], label: 'Snapping on / off' },
      { keys: ['Click'], label: 'Select a clip and its links · ⌥ just the clip · ⇧ add / remove' },
      { keys: ['Drag'], label: 'Move a clip (sideways, or onto another track of its kind)' },
      { keys: ['Drag space'], label: 'Rubber band: select the clips it touches · ⇧ add · a click seeks' },
      { keys: ['Right-click'], label: 'Clip menu: split, duplicate, link, fades, reset, in / out, delete' },
      { keys: ['Double-click'], label: 'Clip: set in / out around it' },
      { keys: ['Drag edge'], label: 'Trim · ⌘ ripple trim' },
      { keys: ['⌥⌘ Drag'], label: 'Slip: the material slides inside the clip (and its links) — position and length stay' },
      { keys: ['Drag corner'], label: 'Fade in / out (linear) — the small square at a clip’s top corner' },
      { keys: ['⌘D'], label: 'Default fades on the selected clips (10 ms sound · 500 ms picture)' },
      { keys: ['⌥↑', '⌥↓'], label: 'Selected sound clips’ level +1 / −1 dB' },
      { keys: ['⌘C', '⌘V'], label: 'Copy the selected clips · paste them at the playhead (same tracks, overwrites)' },
      { keys: ['⌘K'], label: 'Split the selected clips at the playhead (all tracks when none)' },
      { keys: ['⇧⌘K'], label: 'Split every track at the playhead' },
      { keys: ['Delete', '⌫'], label: 'Lift — leaves a gap' },
      { keys: ['⇧Delete', '⌥Delete'], label: 'Ripple delete — closes the gap' },
      { keys: ['Q', 'W'], label: 'Ripple trim the head / tail to the playhead' },
      { keys: [';', "'"], label: 'Lift / extract the in → out range' },
      { keys: ['⌘L'], label: 'Link / unlink the selected clips' },
      { keys: ['⌘A'], label: 'Select every clip' },
      { keys: ['=', '−', '\\'], label: 'Zoom in / out / fit (also ⌘= ⌘− ⌘0)' },
      { keys: ['Ruler'], label: 'Click / drag seeks — snaps to edit points while snapping is on' },
      { keys: ['⌘ Wheel', 'Pinch'], label: 'Zoom the tracks · sideways scroll pans' },
    ],
  },
  {
    title: 'A/V sync',
    items: [
      { keys: ['⌥←', '⌥→'], label: 'Audio one frame earlier / later' },
      { keys: ['⌥⇧←', '⌥⇧→'], label: 'Audio 10 ms earlier / later' },
      { keys: ['⇧ Drag'], label: 'Audio lane: slip it — snaps to frames (⌥ 1 ms steps)' },
      { keys: ['A'], label: 'Auto-sync to the camera mic' },
      { keys: ['↵'], label: 'Apply the pending offset' },
    ],
  },
  {
    title: 'Edit',
    items: [
      { keys: ['⌘Z', 'Ctrl Z'], label: 'Undo — clips, mixer, pending A/V offset, in / out, crop frame' },
      { keys: ['⇧⌘Z', 'Ctrl ⇧Z', 'Ctrl Y'], label: 'Redo' },
      { keys: ['Apply', 'Trim', 'Export'], label: 'Rewrite the file / make a new take — not undoable' },
      { keys: ['Double-click'], label: 'Fader → 0 dB · pan → centre · track name → rename' },
      { keys: ['+'], label: 'Toolbar: add an audio / video track or import media at the playhead' },
      { keys: ['Drop'], label: 'Audio / video files from Finder onto the lanes: imported where they land' },
      { keys: ['Esc'], label: isVideoEsc },
    ],
  },
  { title: 'Help', items: [{ keys: ['?'], label: 'This cheatsheet' }] },
];
