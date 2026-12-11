import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Button } from '../../../../shared/ui/Button';
import { Card } from '../../../../shared/ui/Card';
import { EmptyState } from '../../../../shared/ui/EmptyState';
import { IconButton } from '../../../../shared/ui/IconButton';
import { SegmentedControl } from '../../../../shared/ui/SegmentedControl';
import { Textarea } from '../../../../shared/ui/Textarea';
import { CopyIcon, CheckIcon } from '../../../../shared/ui/icons';
import { copyText } from '../../../../shared/util/clipboard';
import { useContainerTier } from '../../../../shared/hooks/useContainerTier';
import { JsonTreeDiff } from './JsonTreeDiff';
import {
  type CompareOptions,
  type LineCell,
  type Seg,
  type SplitRow,
  detectKind,
  diffJson,
  diffLines,
  diffWords,
  statsFromRows,
  toSplitRows,
  tryParseJson,
  unifiedText,
} from './diff';

type View = 'tree' | 'split' | 'unified';

const prettyJson = (s: string): string => {
  const parsed = tryParseJson(s);
  return parsed.ok ? JSON.stringify(parsed.value, null, 2) : s;
};

// ── Line rendering ────────────────────────────────────────────────────

const CELL_BG: Record<LineCell['type'], string | undefined> = {
  eq: undefined,
  del: 'color-mix(in srgb, var(--color-danger-fg) 10%, transparent)',
  ins: 'color-mix(in srgb, var(--color-success-fg) 10%, transparent)',
  chg: 'color-mix(in srgb, var(--color-warning-fg) 10%, transparent)',
};

/// Token background for the word-level highlight — a touch stronger than
/// the line tint so the changed span pops within an already-tinted line.
const SEG_BG: Record<Seg['type'], string | undefined> = {
  eq: undefined,
  del: 'color-mix(in srgb, var(--color-danger-fg) 30%, transparent)',
  ins: 'color-mix(in srgb, var(--color-success-fg) 30%, transparent)',
};

const SegRun = ({ segs }: { segs: Seg[] }) => (
  <>
    {segs.map((s, i) => (
      <span
        key={i}
        style={s.type === 'eq' ? undefined : { background: SEG_BG[s.type], borderRadius: 2 }}
      >
        {s.text}
      </span>
    ))}
  </>
);

/// Click-to-copy line body that never steals an active text selection
/// (so Cmd-C on a manual selection still wins).
const useLineCopy = (text: string) => {
  const [flash, setFlash] = useState(false);
  const onClick = () => {
    const sel = window.getSelection?.()?.toString() ?? '';
    if (sel.trim().length > 0) return;
    void copyText(text).then((ok) => {
      if (!ok) return;
      setFlash(true);
      window.setTimeout(() => setFlash(false), 600);
    });
  };
  return { flash, onClick };
};

const Gutter = ({ no, sign }: { no: number | null; sign?: string }) => (
  <span
    className="select-none shrink-0 text-right tabular-nums t-tertiary"
    style={{ width: 36, paddingRight: 8 }}
    aria-hidden
  >
    {sign ? <span className="mr-0.5">{sign}</span> : null}
    {no ?? ''}
  </span>
);

const LineCellView = ({
  cell,
  segs,
  sign,
}: {
  cell: LineCell | null;
  segs?: Seg[];
  sign?: string;
}) => {
  const { flash, onClick } = useLineCopy(cell?.text ?? '');
  if (!cell) {
    return <div className="min-w-0" style={{ background: 'var(--bg-pane)' }} />;
  }
  return (
    <div
      className="group flex items-start gap-1 px-2 cursor-pointer hover:brightness-110"
      style={{ background: flash ? 'var(--accent-soft)' : CELL_BG[cell.type] }}
      onClick={onClick}
      title="Click to copy line"
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <Gutter no={cell.no} sign={sign} />
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
        {segs ? <SegRun segs={segs} /> : cell.text === '' ? ' ' : cell.text}
      </span>
    </div>
  );
};

const SplitView = ({ rows, opts }: { rows: SplitRow[]; opts: CompareOptions }) => (
  <div className="font-mono text-meta leading-relaxed">
    {rows.map((row, i) => {
      const chg = row.left?.type === 'chg' && row.right?.type === 'chg';
      const words = chg ? diffWords(row.left!.text, row.right!.text, opts) : null;
      return (
        <div key={i} className="grid" style={{ gridTemplateColumns: '1fr 1fr', columnGap: 1 }}>
          <LineCellView cell={row.left} segs={words?.left} />
          <LineCellView cell={row.right} segs={words?.right} />
        </div>
      );
    })}
  </div>
);

const UnifiedView = ({ rows, opts }: { rows: SplitRow[]; opts: CompareOptions }) => (
  <div className="font-mono text-meta leading-relaxed">
    {rows.flatMap((row, i) => {
      if (row.left?.type === 'eq' && row.right) {
        return [<LineCellView key={`e${i}`} cell={row.left} sign=" " />];
      }
      const chg = row.left?.type === 'chg' && row.right?.type === 'chg';
      const words = chg ? diffWords(row.left!.text, row.right!.text, opts) : null;
      const out: ReactElement[] = [];
      if (row.left) out.push(<LineCellView key={`d${i}`} cell={row.left} segs={words?.left} sign="−" />);
      if (row.right) out.push(<LineCellView key={`i${i}`} cell={row.right} segs={words?.right} sign="+" />);
      return out;
    })}
  </div>
);

// ── Toolbar bits ──────────────────────────────────────────────────────

const SwapIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M7 4 L3 8 L7 12" />
    <path d="M3 8 H21" />
    <path d="M17 20 L21 16 L17 12" />
    <path d="M21 16 H3" />
  </svg>
);

const Toggle = ({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: ReactNode; title: string }) => (
  <Button
    size="sm"
    variant={on ? 'soft' : 'ghost'}
    tone={on ? 'accent' : 'neutral'}
    onClick={onClick}
    title={title}
    aria-pressed={on}
  >
    {children}
  </Button>
);

const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={!text}
      leadingIcon={copied ? <CheckIcon /> : <CopyIcon />}
      onClick={async () => {
        if (!(await copyText(text))) return;
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      }}
    >
      {copied ? 'Copied' : label}
    </Button>
  );
};

// ── Inputs ────────────────────────────────────────────────────────────

const InputCard = ({
  heading,
  subheading,
  value,
  onChange,
  placeholder,
  action,
}: {
  heading: string;
  subheading: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  action?: ReactNode;
}) => (
  <Card
    rounded="card"
    padding="lg"
    className="flex flex-col min-h-0"
    heading={heading}
    subheading={subheading}
    headerAction={
      <>
        {action}
        <CopyButton text={value} label="Copy" />
      </>
    }
  >
    <Textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      spellCheck={false}
      aria-label={heading}
      className="flex-1 min-h-0 [resize:none] font-mono text-meta"
    />
  </Card>
);

// ── Main ──────────────────────────────────────────────────────────────

export function DiffTool() {
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [view, setView] = useState<View>('split');
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [inputsOpen, setInputsOpen] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  // Two side-by-side columns are unreadable in the compact tier (~160 px
  // each on a phone): show the unified view there without touching the
  // stored choice, and drop the Split option while compact.
  const compact = useContainerTier(rootRef) === 'compact';

  const opts: CompareOptions = { ignoreWhitespace, ignoreCase };
  const both = a.trim() !== '' && b.trim() !== '';
  const kind = useMemo(() => (both ? detectKind(a, b) : 'text'), [a, b, both]);

  // For JSON, normalise formatting before the line diff so indentation /
  // key-spacing noise doesn't drown the real changes.
  const aText = kind === 'json' ? prettyJson(a) : a;
  const bText = kind === 'json' ? prettyJson(b) : b;

  const { rows, stats, unified } = useMemo(() => {
    if (!both) return { rows: [] as SplitRow[], stats: { added: 0, removed: 0, changed: 0 }, unified: '' };
    const ops = diffLines(aText, bText, opts);
    const r = toSplitRows(ops);
    return { rows: r, stats: statsFromRows(r), unified: unifiedText(ops) };
  }, [aText, bText, both, ignoreWhitespace, ignoreCase]);

  const jsonRoot = useMemo(() => {
    if (kind !== 'json' || view !== 'tree') return null;
    const pa = tryParseJson(a);
    const pb = tryParseJson(b);
    if (!pa.ok || !pb.ok) return null;
    return diffJson(pa.value!, pb.value!);
  }, [a, b, kind, view]);

  // Tree only exists for JSON; fall back to split when the inputs stop
  // being valid JSON while the user is mid-edit.
  const preferredView: View = view === 'tree' && kind !== 'json' ? 'split' : view;
  const effectiveView: View = compact && preferredView === 'split' ? 'unified' : preferredView;

  const viewOptions = (
    [
      { value: 'tree', label: 'Tree' },
      { value: 'split', label: 'Split' },
      { value: 'unified', label: 'Unified' },
    ] as const
  ).filter((o) => (o.value !== 'tree' || kind === 'json') && (o.value !== 'split' || !compact));

  const swap = () => {
    setA(b);
    setB(a);
  };

  const lineCount = (t: string) => {
    const n = t === '' ? 0 : t.split('\n').length;
    return `${n} ${n === 1 ? 'line' : 'lines'}`;
  };

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col gap-(--sp-gap) @max-2xl:flex-none">
      {/* Input cards — A and B side by side; swap lives in A's header. */}
      {inputsOpen && (
        <div
          className="grid grid-cols-2 h-60 gap-(--sp-gap) shrink-0 @max-2xl:grid-cols-1 @max-2xl:h-auto @max-2xl:grid-rows-[12rem_12rem]"
        >
          <InputCard
            heading="Original"
            subheading={`A · ${lineCount(a)}`}
            value={a}
            onChange={setA}
            placeholder="Paste the original text or JSON…"
            action={
              <IconButton onClick={swap} title="Swap A ↔ B" disabled={!a && !b} size="lg">
                <SwapIcon />
              </IconButton>
            }
          />
          <InputCard
            heading="Changed"
            subheading={`B · ${lineCount(b)}`}
            value={b}
            onChange={setB}
            placeholder="Paste the changed text or JSON…"
          />
        </div>
      )}

      {/* Output card — view + options in the header, diff below. */}
      <Card
        rounded="card"
        padding="lg"
        className="flex-1 min-h-0 flex flex-col @max-2xl:min-h-[60dvh]"
        heading={
          <span className="inline-flex items-center gap-3">
            Differences
            {kind === 'json' && (
              <span
                className="text-meta px-2 py-0.5 rounded-full t-secondary [background:var(--bg-elev)]"
                title="Both inputs parsed as JSON"
              >
                JSON
              </span>
            )}
          </span>
        }
        subheading={
          both ? (
            <span className="font-mono tabular-nums inline-flex items-center gap-2" aria-label="diff stats">
              <span style={{ color: 'var(--color-success-fg)' }}>+{stats.added}</span>
              <span style={{ color: 'var(--color-danger-fg)' }}>−{stats.removed}</span>
              <span style={{ color: 'var(--color-warning-fg)' }}>~{stats.changed}</span>
            </span>
          ) : (
            'Waiting for both inputs'
          )
        }
        headerAction={
          <>
            {/* Compact plain text leaves a single option — no picker then. */}
            {viewOptions.length > 1 && (
              <SegmentedControl
                size="sm"
                options={viewOptions as ReadonlyArray<{ value: View; label: string }>}
                value={effectiveView}
                onChange={(v) => setView(v)}
                ariaLabel="Diff view"
              />
            )}
            <Toggle on={ignoreWhitespace} onClick={() => setIgnoreWhitespace((v) => !v)} title="Ignore whitespace differences">
              Ignore WS
            </Toggle>
            <Toggle on={ignoreCase} onClick={() => setIgnoreCase((v) => !v)} title="Ignore case differences">
              Ignore case
            </Toggle>
            <CopyButton text={unified} label="Copy diff" />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setInputsOpen((v) => !v)}
              title={inputsOpen ? 'Hide input cards' : 'Show input cards'}
            >
              {inputsOpen ? 'Hide inputs' : 'Edit inputs'}
            </Button>
          </>
        }
      >
        <div className="flex-1 min-h-0 overflow-auto rounded-[var(--r-card-inner)] [background:var(--bg-elev)]">
          {!both ? (
            <EmptyState
              glyph
              icon={<CompareGlyph />}
              className="h-full"
              title="Paste text in both cards"
              description="Valid JSON on both sides unlocks the structural Tree view. Click any line to copy it."
            />
          ) : effectiveView === 'tree' && jsonRoot ? (
            <JsonTreeDiff root={jsonRoot} />
          ) : effectiveView === 'unified' ? (
            <UnifiedView rows={rows} opts={opts} />
          ) : (
            <>
              {/* Sticky A / B header with whole-content copy. */}
              <div
                className="sticky top-0 z-10 grid text-meta t-tertiary uppercase tracking-wider"
                style={{ gridTemplateColumns: '1fr 1fr', columnGap: 1, background: 'var(--bg-elev)' }}
              >
                <div className="flex items-center justify-between px-3 py-1.5">
                  <span>A · original</span>
                  <CopyButton text={aText} label="Copy" />
                </div>
                <div className="flex items-center justify-between px-3 py-1.5">
                  <span>B · changed</span>
                  <CopyButton text={bText} label="Copy" />
                </div>
              </div>
              <SplitView rows={rows} opts={opts} />
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

const CompareGlyph = () => (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M5 3v14a2 2 0 0 0 2 2h4" />
    <path d="M9 7h6" />
    <path d="M19 21V7a2 2 0 0 0-2-2h-4" />
    <path d="M15 17H9" />
  </svg>
);

export default DiffTool;
