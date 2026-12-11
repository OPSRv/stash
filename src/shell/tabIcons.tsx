import type { ReactNode } from 'react';

/// Per-tab visual identity. Shared between the popup tab bar and the tray
/// context menu (see `trayMenu.ts`) so adding or tweaking an icon is a
/// one-line edit here rather than touching each surface independently.

const Stroke = ({ d }: { d: string }) => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d={d} />
  </svg>
);

/// Per-tab accent colour for the popup tab-bar icons. Kept separate from the
/// icon SVGs (which stay `currentColor` so the tray can re-tint them to a
/// neutral grey — see `trayMenu.ts`). `PopupShell` wraps each icon in a span
/// with `color: TAB_ICON_COLORS[id]` so the glyphs inherit a vivid tint while
/// the tab label text continues to follow the theme's foreground colour.
export const TAB_ICON_COLORS: Record<string, string> = {
  clipboard: '#a78bfa',
  downloads: '#38bdf8',
  notes: '#fbbf24',
  translator: '#34d399',
  ai: '#f472b6',
  web: '#818cf8',
  telegram: '#3ba9ee',
  music: '#fb7185',
  studio: '#e879f9',
  separator: '#22d3ee',
  converter: '#facc15',
  'valeton-editor': '#5b9dff',
  canvas: '#fb923c',
  pomodoro: '#ef4444',
  reminders: '#fde047',
  terminal: '#84cc16',
  dev: '#10b981',
  system: '#94a3b8',
  settings: '#a1a1aa',
};

export const TAB_ICONS: Record<string, ReactNode> = {
  clipboard: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="8" y="2" width="8" height="4" rx="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    </svg>
  ),
  downloads: <Stroke d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" />,
  notes: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6M9 13h6M9 17h4" />
    </svg>
  ),
  translator: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 5h7M7 4v2M5 11s1.5 4 5 4M11 11s-1.5 4-5 4" />
      <path d="M13 19l4-9 4 9M14.5 16h5" />
    </svg>
  ),
  ai: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </svg>
  ),
  music: (
    /* Three equalizer bars. When the parent span has data-playing="true",
       CSS in tokens.css drives a staggered scaleY animation (each bar at a
       different phase). No motion when prefers-reduced-motion is set. */
    <svg
      width="13"
      height="8"
      viewBox="0 0 18 12"
      fill="currentColor"
      aria-hidden
      className="music-eq"
    >
      <rect className="music-eq-bar music-eq-bar-1" x="0" y="0" width="4" height="12" rx="1" />
      <rect className="music-eq-bar music-eq-bar-2" x="7" y="0" width="4" height="12" rx="1" />
      <rect className="music-eq-bar music-eq-bar-3" x="14" y="0" width="4" height="12" rx="1" />
    </svg>
  ),
  separator: (
    /* Three stacked horizontal "stem" lines of decreasing length —
       reads as a multitrack mixer / source-separated waveform stack.
       Sized to match the rest of the tab-bar glyphs (13×13). */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 6h18" />
      <path d="M3 12h13" />
      <path d="M3 18h16" />
      <circle cx="20" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  ),
  converter: (
    /* Two opposing arrows — the universal "convert / swap" glyph.
       Top arrow points right with its head on the right edge, bottom
       points left with the head on the left. Reads as in-out media
       transcoding without needing the explicit A→B framing other
       glyphs in this set use. */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 8h14m0 0-3-3m3 3-3 3" />
      <path d="M20 16H6m0 0 3-3m-3 3 3 3" />
    </svg>
  ),
  studio: (
    /* Studio microphone on a stand — the recording / practice workspace. */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="9" y="2.5" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
      <path d="M12 17.5V21.5M8.5 21.5h7" />
    </svg>
  ),
  'valeton-editor': (
    /* Guitar stompbox / multi-FX pedal — rounded chassis with two control
       knobs up top and a round footswitch below. Reads as a Valeton GP-5
       processor at 13×13 without merging into a featureless box. */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="6" y="2.5" width="12" height="19" rx="2" />
      <circle cx="9.5" cy="7" r="1.2" />
      <circle cx="14.5" cy="7" r="1.2" />
      <circle cx="12" cy="16" r="2.6" />
    </svg>
  ),
  canvas: (
    /* Image frame with an annotation pen reaching into it — reads as a
       screenshot markup / Canvas editor at 13×13. */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="3" width="13" height="13" rx="2" />
      <path d="M3 12l3-3 3 3" />
      <circle cx="7" cy="7" r="1" />
      <path d="M13 21l1-4 5-5 3 3-5 5z" />
    </svg>
  ),
  pomodoro: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="13" r="8" />
      <path d="M12 13V8M9 3h6" />
    </svg>
  ),
  reminders: (
    /* Classic bell glyph — universal "reminder / notification" affordance.
       Sized to match the other tab-bar icons (13×13). */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2H4.5z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </svg>
  ),
  terminal: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="4 7 9 12 4 17" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  ),
  dev: (
    /* Code chevrons + slash — the universal "developer tools" glyph.
       Left `<`, right `>`, diagonal `/` between them so it reads at
       13×13 without merging into a horizontal blur. */
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m8 8-4 4 4 4" />
      <path d="m16 8 4 4-4 4" />
      <path d="m14 5-4 14" />
    </svg>
  ),
  system: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  ),
  telegram: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 4 3 11l6 2 2 6 3-4 5 4z" />
      <path d="m9 13 8-6-6 8" />
    </svg>
  ),
  web: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
    </svg>
  ),
  settings: (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  ),
};
