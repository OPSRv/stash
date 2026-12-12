import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { installEditorMock, type EditorMockConfig, type MockCall } from './editor-mock';

const frame = (n: number) =>
  `data:image/jpeg;base64,${readFileSync(fileURLToPath(new URL(`./media/frame${n}.jpg`, import.meta.url))).toString('base64')}`;
const FRAMES = [0, 1, 2, 3].map(frame);

/** A timeline document as the mock stores it (loose — the spec asserts on fields). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Doc = { tracks: { id: string; kind: string; name: string; gain_db: number; clips: any[]; fx?: any[]; fx_bypass?: boolean }[]; master: { gain_db: number } };

export type Editor = {
  page: Page;
  /** Problems the page reported (console errors, uncaught exceptions). */
  errors: string[];
  dialog: Locator;
  lanes: Locator;
  ruler: Locator;
  calls: (cmd?: string) => Promise<MockCall[]>;
  doc: (id?: string) => Promise<Doc>;
  rev: (id?: string) => Promise<number>;
  /** Ops of every `recorder_timeline_apply` since the editor opened. */
  applies: () => Promise<unknown[][]>;
  /** Client x of timeline second `t` on the lanes (current zoom). */
  xOf: (t: number) => Promise<number>;
  /** Centre y of a track's lane row. */
  laneY: (trackId: string) => Promise<number>;
  clip: (id: string) => Locator;
  /** Wait until the timeline queue drained (no apply / put in flight). */
  settle: () => Promise<void>;
  transportTime: () => Promise<number>;
};

type Fixtures = { mockConfig: Partial<EditorMockConfig>; editor: Editor };

export const TAKE = 'rec-video';

export const test = base.extend<Fixtures>({
  mockConfig: [{}, { option: true }],
  editor: async ({ page, browserName, mockConfig }, use) => {
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`);
    });
    const cfg: EditorMockConfig = {
      mediaExt: browserName === 'chromium' ? 'webm' : 'mp4',
      fxHost: 'ready',
      frames: FRAMES,
      ...mockConfig,
    };
    // Hermetic: nothing leaves the machine (the shell checks GitHub for updates).
    await page.route(
      (url) => url.hostname !== 'localhost' && url.hostname !== '127.0.0.1',
      (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: { 'access-control-allow-origin': '*' } }),
    );
    await page.addInitScript(installEditorMock, cfg);
    // 960 px of lanes = 80 px per second of the 12 s take: whole seconds land
    // on whole pixels (WebKit rounds pointer coordinates).
    await page.setViewportSize({ width: 1276, height: 720 });
    // Instruments: every AudioContext and every media element that played.
    await page.addInitScript(() => {
      const audio = { contexts: [] as AudioContext[], media: [] as HTMLMediaElement[] };
      (window as unknown as { __audio: typeof audio }).__audio = audio;
      const Base = window.AudioContext;
      window.AudioContext = class extends Base {
        constructor(o?: AudioContextOptions) {
          super(o);
          audio.contexts.push(this);
        }
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        if (!audio.media.includes(this)) audio.media.push(this);
        return play.call(this);
      };
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Studio', exact: true }).first().click();
    const recorder = page.getByRole('button', { name: /^Recorder/ }).first();
    if ((await recorder.getAttribute('aria-expanded')) === 'false') await recorder.click();
    const row = page.getByText('Video take', { exact: true }).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Play in the editor' }).first().click();
    const dialog = page.getByRole('dialog', { name: /take: Video take/ });
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    const lanes = dialog.locator('.take-tr-lanes');
    await expect(lanes.locator('[data-clip]').first()).toBeVisible({ timeout: 15_000 });

    const ed: Editor = {
      page,
      errors,
      dialog,
      lanes,
      ruler: dialog.getByRole('slider', { name: /^Seek/ }),
      calls: (cmd) =>
        page.evaluate((c) => {
          const all = (window as unknown as { __mock: { calls: MockCall[] } }).__mock.calls;
          return c ? all.filter((x) => x.cmd === c) : all;
        }, cmd ?? null),
      doc: (id = TAKE) =>
        page.evaluate((i) => (window as unknown as { __mock: { view: (id: string) => { doc: Doc } } }).__mock.view(i).doc, id),
      rev: (id = TAKE) =>
        page.evaluate((i) => (window as unknown as { __mock: { view: (id: string) => { rev: number } } }).__mock.view(i).rev, id),
      applies: async () => (await ed.calls('recorder_timeline_apply')).map((c) => c.args.ops as unknown[]),
      xOf: async (t) => {
        const ruler = await ed.ruler.boundingBox();
        const max = Number(await ed.ruler.getAttribute('aria-valuemax'));
        const span = await page.evaluate(() => {
          const el = document.querySelector('.take-tr-lanes') as HTMLElement;
          return el.getBoundingClientRect().width;
        });
        if (!ruler) throw new Error('no ruler');
        // Unzoomed: the lanes show 0 … duration.
        return ruler.x + (t / max) * span;
      },
      laneY: async (trackId) => {
        const box = await lanes.locator(`[data-track="${trackId}"]`).first().boundingBox();
        if (!box) throw new Error(`no lane ${trackId}`);
        return box.y + box.height / 2;
      },
      clip: (id) => lanes.locator(`[data-clip="${id}"]`).first(),
      settle: async () => {
        await expect
          .poll(async () => {
            const [a, p] = await Promise.all([ed.calls('recorder_timeline_apply'), ed.calls('recorder_timeline_put')]);
            const n = a.length + p.length;
            const rev = await ed.rev();
            return n === rev || n <= rev;
          })
          .toBe(true);
        // One more frame for React to adopt the answer.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
      },
      transportTime: async () => Number(await ed.ruler.getAttribute('aria-valuenow')),
    };
    await use(ed);
    expect(errors, 'console errors / uncaught exceptions').toEqual([]);
    // No key the editor (or its menus / dialogs) handled may reach the shell's
    // Esc → hide-the-popup.
    expect((await ed.calls('hide_popup')).length, 'popup hidden by a leaked key').toBe(0);
  },
});

export { expect };
