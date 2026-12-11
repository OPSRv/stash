import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Button } from '../../../../shared/ui/Button';
import { Card } from '../../../../shared/ui/Card';
import { EmptyState } from '../../../../shared/ui/EmptyState';
import { SegmentedControl } from '../../../../shared/ui/SegmentedControl';
import { Textarea } from '../../../../shared/ui/Textarea';

type Format = 'png' | 'jpg' | 'webp' | 'svg';
type Scale = 'auto' | '1' | '2' | '3' | '4';

const FORMAT_OPTIONS: ReadonlyArray<{ value: Format; label: string }> = [
  { value: 'png', label: 'PNG' },
  { value: 'jpg', label: 'JPG' },
  { value: 'webp', label: 'WebP' },
  { value: 'svg', label: 'SVG' },
];

const SCALE_OPTIONS: ReadonlyArray<{ value: Scale; label: string; title?: string }> = [
  { value: 'auto', label: 'Auto', title: 'Native size declared in the SVG' },
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
  { value: '3', label: '3×' },
  { value: '4', label: '4×' },
];

const MIME: Record<Format, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/// Figma exports often pull `<image href="data:image/png;base64,…"/>`
/// or `<image xlink:href="data:…"/>` into the markup. Drawing an
/// `<img src="blob:…">` that resolves to such an SVG taints the
/// canvas in WKWebView, so `canvas.toBlob` throws a SecurityError.
/// Encoding the whole SVG as a `data:` URL keeps the rasterised
/// embedded images same-origin to the SVG document itself, which
/// dodges the taint check. base64 encoding is safe for any byte; the
/// alternative (URL-encoding) blows up the size and trips up on
/// stray `#` chars from gradient ids.
const svgDataUrl = (source: string): string => {
  // `unescape(encodeURIComponent(...))` is the canonical way to fold
  // arbitrary UTF-8 markup into a Latin-1 byte string that `btoa` can
  // swallow without throwing on multi-byte chars (Cyrillic labels,
  // emoji glyphs, …).
  const utf8 = unescape(encodeURIComponent(source));
  return `data:image/svg+xml;base64,${btoa(utf8)}`;
};

const DEFAULT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#6366f1"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="84" height="84" rx="18" fill="url(#g)"/>
  <path d="M30 56 L46 40 L58 52 L70 36" fill="none" stroke="white" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

type ParsedSvg = {
  width: number;
  height: number;
  /// Normalised markup with `xmlns` injected when the source omitted it.
  source: string;
};

/// Pull width / height off the SVG root, falling back to the viewBox
/// when only one of the dimension attrs is present (common with
/// hand-authored SVGs and Figma exports). Returns `null` for empty
/// input or markup the browser parser couldn't make sense of.
export const parseSvg = (raw: string): ParsedSvg | { error: string } | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(trimmed, 'image/svg+xml');
  // DOMParser surfaces parse failures as a `<parsererror>` element in
  // the returned document rather than throwing, so we have to fish for
  // it explicitly.
  const errEl = doc.querySelector('parsererror');
  if (errEl) return { error: 'SVG markup could not be parsed.' };
  const svg = doc.documentElement;
  if (svg.tagName.toLowerCase() !== 'svg') {
    return { error: 'Root element must be <svg>.' };
  }
  const numAttr = (name: string): number => {
    const v = svg.getAttribute(name);
    if (!v) return 0;
    const m = v.match(/[-+]?\d*\.?\d+/);
    return m ? Number(m[0]) : 0;
  };
  let width = numAttr('width');
  let height = numAttr('height');
  const viewBox = svg.getAttribute('viewBox');
  if ((!width || !height) && viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      if (!width) width = parts[2];
      if (!height) height = parts[3];
    }
  }
  if (!width || !height) {
    width = width || 512;
    height = height || 512;
  }
  if (!svg.getAttribute('xmlns')) {
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }
  const source = new XMLSerializer().serializeToString(svg);
  return { width, height, source };
};

const resolveScale = (scale: Scale): number =>
  scale === 'auto' ? 1 : Number(scale);

const ext = (f: Format) => (f === 'jpg' ? 'jpg' : f);

export function SvgToImageTool() {
  const [source, setSource] = useState<string>(DEFAULT_SVG);
  const [format, setFormat] = useState<Format>('png');
  const [scale, setScale] = useState<Scale>('auto');
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  // Parse the source on every keystroke. Cheap (DOMParser is sync) and
  // gives the user immediate feedback when their paste breaks.
  const parsed = useMemo(() => parseSvg(source), [source]);
  const parsedSvg = parsed && !('error' in parsed) ? parsed : null;

  useEffect(() => {
    if (parsed && 'error' in parsed) {
      setError(parsed.error);
    } else {
      setError(null);
    }
  }, [parsed]);

  // Refresh the live preview whenever the parsed SVG changes. We
  // feed the markup through the same `data:` URL we use for the
  // raster pipeline so any rendering issue surfaces here first —
  // Blob URLs cause WKWebView to taint downstream canvases when the
  // SVG embeds a `<image data:…/>` block (Figma exports do this).
  useEffect(() => {
    if (!parsedSvg) {
      setPreviewUrl(null);
      return;
    }
    setPreviewUrl(svgDataUrl(parsedSvg.source));
  }, [parsedSvg]);

  const handleSourceChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setSource(e.target.value);
  };

  const download = useCallback(async () => {
    if (!parsedSvg) return;
    setDownloading(true);
    try {
      const factor = resolveScale(scale);
      const outW = Math.max(1, Math.round(parsedSvg.width * factor));
      const outH = Math.max(1, Math.round(parsedSvg.height * factor));

      // SVG passthrough — no canvas, no rasterisation. Useful when
      // the source has been cleaned up (xmlns injected) and the user
      // just wants the normalised markup on disk.
      if (format === 'svg') {
        const out = new Blob([parsedSvg.source], { type: MIME.svg });
        const outUrl = URL.createObjectURL(out);
        try {
          const a = document.createElement('a');
          a.href = outUrl;
          a.download = `svg-export-${parsedSvg.width}x${parsedSvg.height}.svg`;
          document.body.appendChild(a);
          a.click();
          a.remove();
        } finally {
          URL.revokeObjectURL(outUrl);
        }
        setError(null);
        return;
      }

      // Use a data: URL instead of a Blob URL. WKWebView treats
      // blob: as a foreign origin when the SVG embeds raster images
      // (Figma exports do this), which taints the canvas and makes
      // `toBlob` throw SecurityError. Data URLs are treated as same
      // origin to the SVG document, so the canvas stays clean.
      const dataUrl = svgDataUrl(parsedSvg.source);
      const img = new Image();
      img.decoding = 'async';
      img.src = dataUrl;
      try {
        await img.decode();
      } catch (e) {
        throw new Error(
          `SVG could not be rendered: ${
            e instanceof Error ? e.message : String(e)
          }. Try downloading as SVG instead.`,
        );
      }

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable');
      // JPG has no alpha — fill a white background so transparency
      // doesn't render as black. PNG/WebP keep transparency intact.
      if (format === 'jpg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);
      }
      ctx.drawImage(img, 0, 0, outW, outH);

      let out: Blob | null = null;
      try {
        out = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(
            (b) => resolve(b),
            MIME[format],
            format === 'jpg' ? 0.92 : undefined,
          ),
        );
      } catch (e) {
        // Most commonly thrown when the canvas got tainted by an
        // external resource (cross-origin font, remote `<image>`).
        // Surfacing the recovery hint is more useful than the raw
        // browser message.
        throw new Error(
          `Browser refused to export the canvas (${
            e instanceof Error ? e.message : String(e)
          }). The SVG likely references an external image or font — embed it as a data URL, or download as SVG instead.`,
        );
      }
      if (!out) throw new Error('Browser could not encode the image.');
      const outUrl = URL.createObjectURL(out);
      try {
        const a = document.createElement('a');
        a.href = outUrl;
        a.download = `svg-export-${outW}x${outH}.${ext(format)}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(outUrl);
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDownloading(false);
    }
  }, [format, parsedSvg, scale]);

  const sizeLabel = parsedSvg
    ? (() => {
        // SVG output keeps the source intact — scale is a raster knob
        // and applying it would lie about what lands on disk.
        const factor = format === 'svg' ? 1 : resolveScale(scale);
        const w = Math.round(parsedSvg.width * factor);
        const h = Math.round(parsedSvg.height * factor);
        return `${w} × ${h}`;
      })()
    : '—';

  return (
    <div className="flex-1 min-h-0 grid gap-(--sp-gap) grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(280px,0.6fr)] grid-rows-[minmax(0,1fr)] @max-2xl:flex-none @max-2xl:grid-cols-1 @max-2xl:grid-rows-[minmax(16rem,auto)_minmax(16rem,auto)_auto]">
      {/* Input card — the markup. */}
      <Card
        rounded="card"
        padding="lg"
        className="flex flex-col min-h-0"
        heading="SVG source"
        subheading={parsedSvg ? `${parsedSvg.width} × ${parsedSvg.height} declared` : 'Paste <svg>…</svg> markup'}
        headerAction={
          <Button size="sm" variant="ghost" onClick={() => setSource('')} disabled={!source}>
            Clear
          </Button>
        }
      >
        <Textarea
          value={source}
          onChange={handleSourceChange}
          spellCheck={false}
          className="flex-1 min-h-0 [resize:none] font-mono text-meta"
          placeholder="Paste <svg>…</svg> here"
          invalid={!!error}
          aria-label="SVG source"
        />
        {error && (
          <p role="alert" className="mt-3 text-meta text-[color:var(--color-danger-fg)]">
            {error}
          </p>
        )}
      </Card>

      {/* Output card — live preview on a transparency checkerboard. */}
      <Card
        rounded="card"
        padding="lg"
        className="flex flex-col min-h-0"
        heading="Preview"
        subheading="Rendered exactly as it will be rasterised"
      >
        <div
          className="flex-1 min-h-0 rounded-[var(--r-card-inner)] flex items-center justify-center overflow-hidden p-6"
          style={{
            background:
              'repeating-conic-gradient(var(--bg-hover) 0% 25%, transparent 0% 50%) 0 0/16px 16px, var(--bg-elev)',
          }}
        >
          {previewUrl ? (
            <img
              src={previewUrl}
              alt="SVG preview"
              className="max-w-full max-h-full object-contain"
            />
          ) : (
            <EmptyState
              glyph
              icon={<ImageGlyph />}
              title="No preview"
              description="Valid SVG markup in the source card renders here."
            />
          )}
        </div>
      </Card>

      {/* Export card — format, scale, the output size as the key value,
          and the primary action. */}
      <Card
        rounded="card"
        padding="lg"
        className="flex flex-col min-h-0"
        heading="Export"
        subheading="PNG, JPG, WebP or cleaned SVG"
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <span className="text-meta t-tertiary">Format</span>
            <SegmentedControl
              options={FORMAT_OPTIONS}
              value={format}
              onChange={setFormat}
              size="sm"
              ariaLabel="Output format"
            />
          </div>
          {format !== 'svg' && (
            <div className="flex flex-col gap-2">
              <span className="text-meta t-tertiary">Scale</span>
              <SegmentedControl
                options={SCALE_OPTIONS}
                value={scale}
                onChange={setScale}
                size="sm"
                ariaLabel="Output scale"
              />
            </div>
          )}
        </div>
        <div className="mt-auto pt-6 flex flex-col gap-4">
          <div>
            <div className="t-tertiary text-meta">Output size</div>
            <div className="t-primary text-display tabular-nums">{sizeLabel}</div>
            <div className="t-tertiary text-meta">px · .{ext(format)}</div>
          </div>
          <Button
            variant="solid"
            tone="accent"
            size="lg"
            onClick={download}
            disabled={!parsedSvg}
            loading={downloading}
          >
            Download
          </Button>
        </div>
      </Card>
    </div>
  );
}

const ImageGlyph = () => (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-5-5L5 21" />
  </svg>
);

export default SvgToImageTool;
