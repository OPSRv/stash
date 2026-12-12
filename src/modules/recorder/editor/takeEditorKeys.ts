import type { Dispatch, SetStateAction } from 'react';
import type { CropState } from './useCrop';
import type { Transport } from './transport';
import { ZOOM_STEP } from './EditorLanes';

type FullscreenDoc = Document & { webkitFullscreenElement?: Element | null };

/** Letters by physical key, so a non-Latin layout (Ukrainian) works too. */
const letterOf = (e: KeyboardEvent) => (e.code.startsWith('Key') ? e.code.slice(3).toLowerCase() : e.key.toLowerCase());

/** What the take editor's keys act on. */
export type EditorKeyCtx = {
  sync: {
    pending: number;
    applied: number;
    busy: boolean;
    cancel: () => void;
    apply: () => Promise<unknown>;
    autoSync: () => Promise<unknown>;
    nudge: (ms: number) => void;
  };
  crop: Pick<CropState, 'on' | 'setOn' | 'toggle'>;
  clips: {
    selection: ReadonlySet<string>;
    clear: () => void;
    deleteSelection: (ripple: boolean) => void;
    cutRange: (range: { start: number; end: number }, ripple: boolean) => void;
    setTool: (t: 'select' | 'razor') => void;
    toggleSnap: () => void;
    rippleTrim: (edge: 'start' | 'end') => void;
    splitAtPlayhead: (all: boolean) => void;
    toggleLink: () => void;
    selectAll: () => void;
    defaultFades: () => void;
    nudgeGain: (db: number) => void;
    copy: () => void;
    paste: () => void;
    canPaste: () => boolean;
  };
  transport: Transport;
  region: { start: number; end: number } | null;
  setRegion: (r: null) => void;
  duration: number;
  locked: boolean;
  isVideo: boolean;
  frameMs: number;
  shuttleSteps: number;
  setShuttle: Dispatch<SetStateAction<number>>;
  setLoop: Dispatch<SetStateAction<boolean>>;
  setMuted: Dispatch<SetStateAction<boolean>>;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  openSheet: () => void;
  togglePlay: () => void;
  skip: (sec: number) => void;
  stepFrame: (dir: 1 | -1) => void;
  jumpEdit: (dir: 1 | -1) => void;
  seek: (t: number) => void;
  setIn: () => void;
  setOut: () => void;
  zoom: (factor: number) => void;
  fit: () => void;
  toggleFullscreen: () => void;
};

/** The take editor's plain keys (`onKey`) and modifier chords (`onChord`)
 *  for `useEditorKeys` — the cheatsheet is `editorShortcuts.ts`. */
export const editorKeyHandlers = (c: EditorKeyCtx) => {
  const { sync, crop, clips, transport, region, setRegion, duration, locked, isVideo, frameMs } = c;
  const { setShuttle, setLoop, setMuted, onClose, onPrev, onNext, togglePlay, skip, stepFrame, jumpEdit } = c;
  const { seek, setIn, setOut, zoom, fit, toggleFullscreen } = c;
  return {
    onKey: (e: KeyboardEvent): boolean => {
      const k = e.key;
      switch (k) {
        case 'Escape': {
          // In fullscreen, Esc leaves fullscreen first (the browser does it).
          const d = document as FullscreenDoc;
          if (d.fullscreenElement ?? d.webkitFullscreenElement) return true;
          // Layered dismiss: a pending offset, the crop frame, the clip
          // selection, then the editor.
          if (sync.pending !== sync.applied) sync.cancel();
          else if (crop.on) crop.setOn(false);
          else if (clips.selection.size > 0) clips.clear();
          else onClose();
          return true;
        }
        case 'Enter':
          if (sync.pending !== sync.applied) void sync.apply();
          return true;
        case '?':
          c.openSheet();
          return true;
        case ' ':
          if (!e.repeat) togglePlay();
          return true;
        case 'ArrowLeft':
        case 'ArrowRight': {
          const dir = k === 'ArrowLeft' ? -1 : 1;
          if (e.shiftKey) skip(dir);
          else stepFrame(dir);
          return true;
        }
        case ',':
        case '<':
          stepFrame(-1);
          return true;
        case '.':
        case '>':
          stepFrame(1);
          return true;
        case 'ArrowUp':
        case 'ArrowDown':
          jumpEdit(k === 'ArrowUp' ? -1 : 1);
          return true;
        case 'PageUp':
          onPrev?.();
          return true;
        case 'PageDown':
          onNext?.();
          return true;
        case 'Home':
          seek(0);
          return true;
        case 'End':
          seek(duration);
          return true;
        case 'Delete':
        case 'Backspace':
          if (!locked) clips.deleteSelection(e.shiftKey);
          return true;
        case ';':
        case "'":
          if (region && !locked) {
            clips.cutRange(region, k === "'");
            setRegion(null);
          }
          return true;
        case '=':
        case '+':
          zoom(1 / ZOOM_STEP);
          return true;
        case '-':
        case '_':
          zoom(ZOOM_STEP);
          return true;
        case '\\':
          fit();
          return true;
      }
      switch (letterOf(e)) {
        case 'i':
          setIn();
          return true;
        case 'o':
          setOut();
          return true;
        case 'l':
          if (e.shiftKey) setLoop((l) => !l);
          else if (!transport.isPlaying() || transport.reverseSpeed() > 0) {
            setShuttle(0);
            transport.play();
          } else setShuttle((n) => Math.min(c.shuttleSteps - 1, n + 1));
          return true;
        case 'k':
          transport.pause();
          setShuttle(0);
          return true;
        case 'j':
          // Reverse shuttle: 1× → 2× → 4× (K stops, L plays forward).
          setShuttle(0);
          transport.shuttleBack();
          return true;
        case 'm':
          setMuted((m) => !m);
          return true;
        case 'f':
          if (isVideo) toggleFullscreen();
          return true;
        case 'c':
          if (e.shiftKey) {
            if (isVideo) crop.toggle();
          } else clips.setTool('razor');
          return true;
        case 'v':
          clips.setTool('select');
          return true;
        case 's':
          clips.toggleSnap();
          return true;
        case 'q':
        case 'w':
          if (!locked) clips.rippleTrim(letterOf(e) === 'q' ? 'start' : 'end');
          return true;
        case 'a':
          // Auto-sync moves the audio against a picture: video takes only.
          if (isVideo) void sync.autoSync();
          return true;
      }
      return false;
    },
    onChord: (e: KeyboardEvent): boolean => {
      const mod = e.metaKey || e.ctrlKey;
      if (e.altKey && !mod) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          // A/V sync: the audio one frame (⇧ 10 ms) earlier / later.
          if (isVideo && !sync.busy) sync.nudge((e.shiftKey ? 10 : frameMs) * (e.key === 'ArrowLeft' ? -1 : 1));
          return true;
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
          if (!locked) clips.deleteSelection(true);
          return true;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          // The selected sound clips' own level ±1 dB.
          if (!locked) clips.nudgeGain(e.key === 'ArrowUp' ? 1 : -1);
          return true;
        }
        return false;
      }
      if (!mod || e.altKey) return false;
      switch (e.code) {
        case 'KeyK':
          if (!locked) clips.splitAtPlayhead(e.shiftKey);
          return true;
        case 'KeyL':
          if (!locked) clips.toggleLink();
          return true;
        case 'KeyA':
          clips.selectAll();
          return true;
        case 'KeyD':
          if (!locked) clips.defaultFades();
          return true;
        case 'KeyC':
          // Nothing selected: the system copy passes through.
          if (clips.selection.size === 0) return false;
          clips.copy();
          return true;
        case 'KeyV':
          // Nothing copied: the system paste passes through.
          if (!clips.canPaste()) return false;
          if (!locked) clips.paste();
          return true;
        case 'Equal':
          zoom(1 / ZOOM_STEP);
          return true;
        case 'Minus':
          zoom(ZOOM_STEP);
          return true;
        case 'Digit0':
          fit();
          return true;
      }
      return false;
    },
  };
};
