import type { ReactNode } from 'react';
import type { ContentType, TextSubtype } from './contentType';

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

export const TextIcon = () => (
  <svg {...iconProps}>
    <path d="M5 6h14M5 12h14M5 18h10" />
  </svg>
);

/// Globe — reads as "web URL from the browser" at a glance. The old
/// chain-links glyph looked like word-processor anchor semantics;
/// users copying via ⌘⇧C in Safari/Chrome expect a web indicator.
export const LinkIcon = () => (
  <svg {...iconProps}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3a10 10 0 0 1 0 18" />
    <path d="M12 3a10 10 0 0 0 0 18" />
  </svg>
);

export const CodeIcon = () => (
  <svg {...iconProps}>
    <path d="m8 6-6 6 6 6" />
    <path d="m16 6 6 6-6 6" />
  </svg>
);

export const ImageIcon = () => (
  <svg {...iconProps}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <circle cx="9" cy="9" r="1.5" />
    <path d="m21 15-5-5L5 21" />
  </svg>
);

export const FileIcon = () => (
  <svg {...iconProps}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <path d="M14 2v6h6" />
  </svg>
);

/// Icon-tile tints per content type. Lime-dark is monochrome: the glyph
/// already identifies the type, so only links get the accent (they are
/// the actionable rows) and everything else sits on the neutral chip.
const NEUTRAL_TINT = { bg: 'var(--bg-row-active)', fg: 'var(--fg)' } as const;
const ACCENT_TINT = { bg: 'var(--accent-soft)', fg: 'rgb(var(--stash-accent-rgb))' } as const;

export const typeTint: Record<ContentType, { bg: string; fg: string }> = {
  link: ACCENT_TINT,
  code: NEUTRAL_TINT,
  image: NEUTRAL_TINT,
  text: NEUTRAL_TINT,
  file: NEUTRAL_TINT,
};

export const iconFor = (type: ContentType) => {
  switch (type) {
    case 'link':
      return <LinkIcon />;
    case 'code':
      return <CodeIcon />;
    case 'image':
      return <ImageIcon />;
    case 'file':
      return <FileIcon />;
    default:
      return <TextIcon />;
  }
};

// ---- text-subtype visuals -------------------------------------------------

export const EmailIcon = () => (
  <svg {...iconProps}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3 7 9 6 9-6" />
  </svg>
);

export const PhoneIcon = () => (
  <svg {...iconProps}>
    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

export const HashIcon = () => (
  <svg {...iconProps}>
    <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
  </svg>
);

export const BraceIcon = () => (
  <svg {...iconProps}>
    <path d="M8 3H6a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h2M16 3h2a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-2" />
  </svg>
);

export const FolderPathIcon = () => (
  <svg {...iconProps}>
    <path d="M4 4h5l2 2h9v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
  </svg>
);

export const LockIcon = () => (
  <svg {...iconProps}>
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

/// Per-subtype visuals for `kind='text'` rows. `plain` keeps the
/// original text-row tint so ordinary prose looks exactly like it did
/// before we introduced subtypes.
export const subtypeVisual: Record<
  TextSubtype,
  { icon: () => ReactNode; tint: { bg: string; fg: string } }
> = {
  plain: {
    icon: TextIcon,
    tint: typeTint.text,
  },
  email: {
    icon: EmailIcon,
    tint: ACCENT_TINT,
  },
  phone: {
    icon: PhoneIcon,
    tint: ACCENT_TINT,
  },
  'hex-color': {
    // Tint is overridden inline with the actual colour value so the
    // user sees the shade right away.
    icon: HashIcon,
    tint: NEUTRAL_TINT,
  },
  uuid: {
    icon: HashIcon,
    tint: NEUTRAL_TINT,
  },
  json: {
    icon: BraceIcon,
    tint: NEUTRAL_TINT,
  },
  'file-path': {
    icon: FolderPathIcon,
    tint: typeTint.file,
  },
  secret: {
    icon: LockIcon,
    // Semantic danger tint — telegraphs "be careful with this".
    tint: { bg: 'var(--color-danger-bg)', fg: 'var(--color-danger-fg)' },
  },
};
