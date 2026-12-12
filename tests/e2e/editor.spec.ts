import type { Page } from '@playwright/test';
import { test, expect, TAKE, type Editor } from './fixtures/editor-harness';

// The take editor driven with real pointer + keyboard input against an
// in-memory recorder backend (`fixtures/editor-mock.ts`). Runs in Chromium
// and WebKit (the app's engine). Every test fails on console errors.

const SHOTS = process.env.E2E_SHOTS ?? 'test-results/editor-shots';

type Op = Record<string, unknown> & { op: string };

const lastApply = async (ed: Editor): Promise<Op[]> => {
  const all = await ed.applies();
  return (all[all.length - 1] ?? []) as Op[];
};

/** The transport is stopped (the editor autoplays on open). */
const stop = async (ed: Editor) => {
  // The editor starts playing once the media is ready: wait for that, then stop.
  await expect(ed.dialog.getByRole('button', { name: 'Pause (Space)' })).toBeVisible({ timeout: 10_000 });
  await ed.page.keyboard.press('Space');
  await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
};

/** Seek by clicking the ruler at timeline second `t` (snap pulls within 8 px). */
const seekTo = async (ed: Editor, t: number) => {
  const box = await ed.ruler.boundingBox();
  if (!box) throw new Error('no ruler');
  await ed.page.mouse.click(await ed.xOf(t), box.y + box.height / 2);
  await expect.poll(() => ed.transportTime()).toBeCloseTo(t, 1);
};

/** Pointer drag with intermediate moves (pointer capture + rAF staging). */
const drag = async (page: Page, x0: number, y0: number, x1: number, y1: number, steps = 8) => {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  }
  await page.mouse.up();
};

const clipsOf = async (ed: Editor, track: string) =>
  (await ed.doc()).tracks.find((t) => t.id === track)?.clips ?? [];

/** Seconds per pixel on the lanes right now. */
const pxPerSec = async (ed: Editor) => {
  const w = await ed.lanes.evaluate((el) => el.getBoundingClientRect().width);
  const max = Number(await ed.ruler.getAttribute('aria-valuemax'));
  return w / max;
};

const splitAt = async (ed: Editor, t: number) => {
  await seekTo(ed, t);
  const n = (await ed.applies()).length;
  await ed.page.keyboard.press('ControlOrMeta+KeyK');
  await expect.poll(async () => (await ed.applies()).length).toBe(n + 1);
  await ed.settle();
};

const clipBox = async (ed: Editor, id: string) => {
  const b = await ed.clip(id).boundingBox();
  if (!b) throw new Error(`clip ${id} not painted`);
  return b;
};

const undo = (ed: Editor) => ed.page.keyboard.press('ControlOrMeta+KeyZ');
const redo = (ed: Editor) => ed.page.keyboard.press('ControlOrMeta+Shift+KeyZ');

test.describe('take editor', () => {
  test('1 · opens: ruler, lanes, clips, no errors', async ({ editor: ed }) => {
    await expect(ed.ruler).toBeVisible();
    await expect(ed.lanes.locator('[data-track="v1"]')).toBeVisible();
    await expect(ed.lanes.locator('[data-track="a1"]')).toBeVisible();
    await expect(ed.clip('v1:c')).toBeVisible();
    await expect(ed.clip('a1:c')).toBeVisible();
    await expect(ed.ruler).toHaveAttribute('aria-valuemax', '12');
    // The clips span the lanes.
    const lanes = await ed.lanes.boundingBox();
    const v = await clipBox(ed, 'v1:c');
    expect(Math.abs(v.x - (lanes?.x ?? 0))).toBeLessThan(2);
    expect(Math.abs(v.x + v.width - ((lanes?.x ?? 0) + (lanes?.width ?? 0)))).toBeLessThan(2);
    await expect(ed.dialog.locator('.take-tr-tick').first()).toBeVisible();
    // The pointer's time readout follows it over the lanes and goes when it leaves.
    const hover = ed.dialog.locator('.take-tr-hover');
    const y = await ed.laneY('a1');
    await ed.page.mouse.move(await ed.xOf(5), y);
    await ed.page.mouse.move(await ed.xOf(6), y);
    await expect(hover).toBeVisible();
    await ed.page.mouse.move(await ed.xOf(6), y + 300);
    await expect(hover).toBeHidden();
  });

  test('2 · Space plays / pauses; video follows; Web Audio routing', async ({ editor: ed, page, browserName }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    await expect.poll(() => ed.transportTime()).toBe(0);
    await page.keyboard.press('Space');
    await expect(ed.dialog.getByRole('button', { name: 'Pause (Space)' })).toBeVisible();
    await expect.poll(() => ed.transportTime(), { timeout: 5000 }).toBeGreaterThan(0.6);
    const vt = () => page.evaluate(() => (document.querySelector('.take-pictures video') as HTMLVideoElement).currentTime);
    await expect.poll(vt).toBeGreaterThan(0.4);
    const ctx = await page.evaluate(() => (window as unknown as { __audio: { contexts: AudioContext[] } }).__audio.contexts.map((c) => c.state));
    expect(ctx.length, 'one shared AudioContext').toBe(1);
    expect(ctx[0]).toBe('running');
    await expect(ed.dialog.getByText(/Meters need the Web Audio preview/)).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
    const t1 = await ed.transportTime();
    const v1 = await vt();
    await page.waitForTimeout(400);
    expect(await ed.transportTime()).toBeCloseTo(t1, 2);
    expect(await vt()).toBeCloseTo(v1, 1);
    expect(await page.evaluate(() => (document.querySelector('.take-pictures video') as HTMLVideoElement).paused)).toBe(true);
    // The readout beside the transport agrees with the clock.
    await expect(ed.dialog.getByText(new RegExp(`^0:0${Math.floor(t1)}\\.\\d\\d / 0:12\\.00$`))).toBeVisible();
    // Space with a toolbar button focused plays — it doesn't press the button again.
    await ed.dialog.getByRole('button', { name: 'Snapping on (S)' }).click();
    // (WebKit doesn't focus a clicked button, as on macOS: focus it as Tab would.)
    await ed.dialog.getByRole('button', { name: 'Snapping off (S)' }).focus();
    await expect(ed.dialog.getByRole('button', { name: 'Snapping off (S)' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(ed.dialog.getByRole('button', { name: 'Pause (Space)' })).toBeVisible();
    await expect(ed.dialog.getByRole('button', { name: 'Snapping off (S)' })).toBeVisible();
    await page.keyboard.press('Space');
    void browserName;
  });

  test('2b · the next take (Page Down) is an audio take: A1 only, plays, no picture', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('PageDown');
    const audio = page.getByRole('dialog', { name: /Audio take: Audio take/ });
    await expect(audio).toBeVisible();
    await expect(audio.locator('[data-track="a1"] .take-clip')).toHaveCount(1);
    await expect(audio.locator('[data-track="v1"]')).toHaveCount(0);
    await expect(audio.getByRole('slider', { name: /^Seek/ })).toHaveAttribute('aria-valuemax', '6');
    await expect(audio.getByRole('button', { name: 'Pause (Space)' })).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => Number(await audio.getByRole('slider', { name: /^Seek/ }).getAttribute('aria-valuenow'))).toBeGreaterThan(0.2);
    await page.keyboard.press('Space');
    // Back to the video take: its document is untouched.
    await page.keyboard.press('PageUp');
    await expect(ed.dialog).toBeVisible();
    await expect(ed.clip('v1:c')).toBeVisible();
  });

  test('2c · mixer header: M / S, double-click a clip marks it', async ({ editor: ed, page }) => {
    await stop(ed);
    await ed.dialog.getByRole('button', { name: 'Mute Audio' }).click();
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')?.muted).toBe(true);
    expect((await lastApply(ed))[0]).toEqual({ op: 'set_track', track: 'a1', muted: true });
    await ed.dialog.getByRole('button', { name: 'Solo Audio' }).click();
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')?.solo).toBe(true);
    await ed.settle();
    await undo(ed);
    await undo(ed);
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')).toMatchObject({ muted: false, solo: false });
    await ed.settle();
    await splitAt(ed, 4);
    const [, right] = await clipsOf(ed, 'a1');
    const b = await clipBox(ed, right.id);
    await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height * 0.6);
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim start/ })).toHaveAttribute('aria-valuenow', '4');
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim end/ })).toHaveAttribute('aria-valuenow', '12');
    // Reset mix: back to the default document (undoable).
    await ed.dialog.getByRole('button', { name: 'Reset mix' }).click();
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(1);
    expect((await ed.calls('recorder_timeline_reset')).length).toBe(1);
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(2);
  });

  test('3 · ⌘Z / ⇧⌘Z: fader drag; keys work without a click; text fields keep their undo', async ({ editor: ed, page }) => {
    // Right after opening, nothing clicked: ⌘K (split all at the playhead) then ⌘Z.
    await stop(ed);
    await page.keyboard.press('ControlOrMeta+KeyK');
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(2);
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(1);
    await ed.settle();

    const fader = ed.dialog.getByRole('slider', { name: 'Audio level' });
    const box = await fader.boundingBox();
    if (!box) throw new Error('no fader');
    const y = box.y + box.height / 2;
    // From the thumb (0 dB) to the left.
    const x0 = box.x + box.width * (60 / 72);
    await drag(page, x0, y, box.x + box.width * 0.3, y);
    await ed.settle();
    const db = (await ed.doc()).tracks.find((t) => t.id === 'a1')?.gain_db ?? 0;
    expect(db).toBeLessThan(-10);
    await undo(ed);
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')?.gain_db).toBe(0);
    await redo(ed);
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')?.gain_db).toBe(db);
    await ed.settle();

    // Rename A1: ⌘Z inside the field is the field's own undo.
    await ed.dialog.locator('.take-mix-name', { hasText: 'Audio' }).first().dblclick();
    const input = ed.dialog.getByRole('textbox', { name: 'Rename Audio' });
    await expect(input).toBeFocused();
    await input.press('z');
    const puts = (await ed.calls('recorder_timeline_put')).length;
    await input.press('ControlOrMeta+KeyZ');
    await page.waitForTimeout(150);
    expect((await ed.calls('recorder_timeline_put')).length).toBe(puts);
    expect((await ed.doc()).tracks.find((t) => t.id === 'a1')?.gain_db).toBe(db);
    await input.press('Escape');
    await expect(ed.dialog).toBeVisible();
  });

  test('4 · razor: C, click at 4 s splits the clip and its link; V back to select', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    await page.keyboard.press('c');
    await expect(ed.lanes).toHaveAttribute('data-tool', 'razor');
    const a = await clipBox(ed, 'a1:c');
    await page.mouse.click(await ed.xOf(4), a.y + a.height / 2);
    await expect.poll(async () => (await ed.applies()).length).toBe(1);
    const [op] = await lastApply(ed);
    expect(op.op).toBe('split_at');
    expect(op.clip).toBe('a1:c');
    expect(Math.abs(Number(op.at_ms) - 4000)).toBeLessThanOrEqual(15);
    await expect(ed.lanes.locator('[data-track="a1"] .take-clip')).toHaveCount(2);
    await expect(ed.lanes.locator('[data-track="v1"] .take-clip')).toHaveCount(2);
    await page.keyboard.press('v');
    await expect(ed.lanes).toHaveAttribute('data-tool', 'select');
  });

  test('5 · ⌘K splits every track with nothing selected, only the selection’s tracks otherwise', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 3);
    expect((await lastApply(ed))[0]).toEqual({ op: 'split_at', at_ms: expect.any(Number) });
    expect(await clipsOf(ed, 'v1')).toHaveLength(2);
    expect(await clipsOf(ed, 'a1')).toHaveLength(2);
    // ⌥-click selects one clip without its link.
    await seekTo(ed, 8);
    const right = (await clipsOf(ed, 'a1'))[1];
    const b = await clipBox(ed, right.id);
    await page.keyboard.down('Alt');
    await page.mouse.click(b.x + b.width * 0.3, b.y + b.height / 2);
    await page.keyboard.up('Alt');
    await expect(ed.clip(right.id)).toHaveAttribute('data-selected', 'true');
    await expect.poll(() => ed.transportTime()).toBeCloseTo(8, 1);
    await page.keyboard.press('ControlOrMeta+KeyK');
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(3);
    const op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'split_at', tracks: ['a1'] });
    expect(await clipsOf(ed, 'v1')).toHaveLength(2);
  });

  test('6 · Delete lifts, ⌘Z restores, ⇧Delete ripples', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 4);
    const [first, second] = await clipsOf(ed, 'a1');
    const b = await clipBox(ed, first.id);
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await expect(ed.clip(first.id)).toHaveAttribute('data-selected', 'true');
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(1);
    expect(await lastApply(ed)).toEqual([{ op: 'delete_clips', clips: expect.arrayContaining([first.id]), ripple: false, only: true }]);
    expect((await clipsOf(ed, 'a1'))[0].at_ms).toBe(second.at_ms);
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(2);
    await ed.settle();
    const b2 = await clipBox(ed, first.id);
    await page.mouse.click(b2.x + b2.width / 2, b2.y + b2.height / 2);
    await page.keyboard.press('Shift+Delete');
    await expect.poll(async () => (await clipsOf(ed, 'a1')).length).toBe(1);
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'delete_clips', ripple: true });
    expect((await clipsOf(ed, 'a1'))[0].at_ms).toBe(0);
    expect((await clipsOf(ed, 'v1'))[0].at_ms).toBe(0);
  });

  test('7 · move: drag the body (snap off → exact, snap on → edge); one apply, one undo step', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 6);
    await page.keyboard.press('Home');
    await page.keyboard.press('s');
    await expect(ed.dialog.getByRole('button', { name: 'Snapping off (S)' })).toBeVisible();
    const [, right] = await clipsOf(ed, 'a1');
    const pps = await pxPerSec(ed);
    const b = await clipBox(ed, right.id);
    const n = (await ed.applies()).length;
    const y = b.y + b.height * 0.6;
    await drag(page, b.x + 40, y, b.x + 40 + 45, y);
    await expect.poll(async () => (await ed.applies()).length).toBe(n + 1);
    await ed.settle();
    const ops = await lastApply(ed);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ op: 'move_clip', clip: right.id });
    const want = 6000 + Math.round((45 / pps) * 1000);
    expect(Math.abs(Number(ops[0].to_ms) - want)).toBeLessThanOrEqual(Math.ceil(1000 / pps));
    expect(Number.isInteger(ops[0].to_ms)).toBe(true);
    // One undo step.
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[1]?.at_ms).toBe(6000);
    await ed.settle();
    // Snap on: a drop 5 px past the left neighbour's end lands on it.
    await page.keyboard.press('s');
    await expect(ed.dialog.getByRole('button', { name: 'Snapping on (S)' })).toBeVisible();
    // First open a gap (snap off would be exact; use the handle-free body).
    const b2 = await clipBox(ed, right.id);
    await drag(page, b2.x + 40, y, b2.x + 40 + 5, y);
    await ed.settle();
    // 5 px is inside the 8 px snap radius of the cut it came from.
    expect((await clipsOf(ed, 'a1'))[1].at_ms).toBe(6000);
  });

  test('8 · trim: edge drag, ⌘ ripple, clamps at the neighbour', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 6);
    await page.keyboard.press('Home');
    await page.keyboard.press('s'); // snap off: exact positions
    const [left] = await clipsOf(ed, 'a1');
    const pps = await pxPerSec(ed);
    let b = await clipBox(ed, left.id);
    const y = b.y + b.height * 0.6;
    // Right edge of the first clip, 1 s to the left.
    await drag(page, b.x + b.width - 2, y, b.x + b.width - 2 - pps, y);
    await ed.settle();
    let op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'trim_clip', clip: left.id, edge: 'end', ripple: false });
    expect(Math.abs(Number(op.to_ms) - 5000)).toBeLessThanOrEqual(Math.ceil(1000 / pps) + 1);
    const end1 = (await clipsOf(ed, 'a1'))[0].src_out_ms;
    expect((await clipsOf(ed, 'a1'))[1].at_ms).toBe(6000);
    // Back past the neighbour: clamped at 6 s.
    b = await clipBox(ed, left.id);
    await drag(page, b.x + b.width - 2, y, b.x + b.width - 2 + 2 * pps, y);
    await ed.settle();
    expect((await clipsOf(ed, 'a1'))[0].src_out_ms).toBe(6000);
    expect(end1).toBeLessThan(6000);
    // ⌘-drag: ripple — the next clip follows.
    b = await clipBox(ed, left.id);
    await page.keyboard.down('ControlOrMeta');
    await drag(page, b.x + b.width - 2, y, b.x + b.width - 2 - pps, y);
    await page.keyboard.up('ControlOrMeta');
    await ed.settle();
    op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'trim_clip', edge: 'end', ripple: true });
    const [l2, r2] = await clipsOf(ed, 'a1');
    expect(r2.at_ms).toBe(l2.at_ms + (l2.src_out_ms - l2.src_in_ms));
    expect(r2.at_ms).toBeLessThan(5200);
    // The start edge of the second clip, 1 s later: its head goes.
    const rb = await clipBox(ed, r2.id);
    const n = (await ed.applies()).length;
    await drag(page, rb.x + 2, y, rb.x + 2 + pps, y);
    await expect.poll(async () => (await ed.applies()).length).toBe(n + 1);
    await ed.settle();
    op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'trim_clip', clip: r2.id, edge: 'start', ripple: false });
    // Snapping is on: the edge may land on a nearby snap point.
    const to = (op as { to_ms: number }).to_ms;
    expect(Math.abs(to - (r2.at_ms + 1000))).toBeLessThan(150);
    const r3 = (await clipsOf(ed, 'a1'))[1];
    expect([r3.at_ms, r3.src_in_ms]).toEqual([to, r2.src_in_ms + (to - r2.at_ms)]);
  });

  test('9 · slip: ⌥⌘-drag moves the material, the frame stays', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 4);
    await splitAt(ed, 8);
    await page.keyboard.press('Home');
    await page.keyboard.press('s'); // snap off
    const mid = (await clipsOf(ed, 'a1'))[1];
    expect(mid).toMatchObject({ at_ms: 4000, src_in_ms: 4000, src_out_ms: 8000 });
    const pps = await pxPerSec(ed);
    const b = await clipBox(ed, mid.id);
    const y = b.y + b.height * 0.6;
    await page.keyboard.down('Meta');
    await page.keyboard.down('Alt');
    await drag(page, b.x + b.width / 2, y, b.x + b.width / 2 + pps, y);
    await page.keyboard.up('Alt');
    await page.keyboard.up('Meta');
    await ed.settle();
    const op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'slip_clip', clip: mid.id });
    expect(Math.abs(Number(op.delta_ms) + 1000)).toBeLessThanOrEqual(Math.ceil(1000 / pps) + 1);
    const after = (await clipsOf(ed, 'a1'))[1];
    expect(after.at_ms).toBe(4000);
    expect(after.src_out_ms - after.src_in_ms).toBe(4000);
    expect(after.src_in_ms).toBe(4000 + Number(op.delta_ms));
    // The linked picture slipped with it.
    expect((await clipsOf(ed, 'v1'))[1].src_in_ms).toBe(after.src_in_ms);
  });

  test('10 · fades and clip level: handle drag, ⌘D, ⌥↑, inspector coalesces', async ({ editor: ed, page }) => {
    await stop(ed);
    const pps = await pxPerSec(ed);
    const b = await clipBox(ed, 'a1:c');
    await page.mouse.click(b.x + b.width / 2, b.y + b.height * 0.6);
    await expect(ed.clip('a1:c')).toHaveAttribute('data-selected', 'true');
    // The fade-in handle sits in the clip's top-left corner.
    await drag(page, b.x + 2, b.y + 4, b.x + 2 + pps, b.y + 4);
    await ed.settle();
    const op = (await lastApply(ed))[0];
    expect(op).toMatchObject({ op: 'set_clip', clip: 'a1:c' });
    expect(Math.abs(Number(op.fade_in_ms) - 1000)).toBeLessThanOrEqual(Math.ceil(1000 / pps) + 2);
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].fade_in_ms).toBe(0);
    await ed.settle();

    await page.keyboard.press('ControlOrMeta+KeyD');
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].fade_in_ms).toBe(10);
    expect((await clipsOf(ed, 'v1'))[0].fade_in_ms).toBe(500);
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].gain_db).toBe(1);

    // Inspector: typing a fade is one undo step.
    const fadeIn = ed.dialog.getByRole('textbox', { name: 'Fade in (ms)' }).or(ed.dialog.getByLabel('Fade in (ms)'));
    await fadeIn.first().click();
    await fadeIn.first().fill('250');
    await fadeIn.first().press('Enter');
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].fade_in_ms).toBe(250);
    const level = ed.dialog.getByRole('slider', { name: 'Clip level' });
    await level.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].gain_db).toBe(2.5);
    await ed.settle();
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].gain_db).toBe(1);
    expect((await clipsOf(ed, 'a1'))[0].fade_in_ms).toBe(250);
    await ed.settle();
    await undo(ed);
    await expect.poll(async () => (await clipsOf(ed, 'a1'))[0].fade_in_ms).toBe(10);
  });

  test('11 · marquee selects across clips, ⇧ adds, a click on empty space clears', async ({ editor: ed, page }) => {
    await stop(ed);
    await splitAt(ed, 6);
    await page.keyboard.press('Home');
    // An empty audio track to start the band on.
    await ed.dialog.getByRole('button', { name: 'Add a track or import media' }).click();
    await page.getByRole('menuitem', { name: 'Audio track' }).click();
    await expect(ed.lanes.locator('[data-track="a2"]')).toBeVisible();
    await ed.settle();
    const a2 = await ed.laneY('a2');
    const v1 = await ed.laneY('v1');
    await drag(page, await ed.xOf(5), a2, await ed.xOf(7), v1);
    const [l, r] = await clipsOf(ed, 'a1');
    const [vl, vr] = await clipsOf(ed, 'v1');
    for (const id of [l.id, r.id, vl.id, vr.id]) await expect(ed.clip(id)).toHaveAttribute('data-selected', 'true');
    // Click on the empty lane: cleared.
    await page.mouse.click(await ed.xOf(9), a2);
    for (const id of [l.id, r.id]) await expect(ed.clip(id)).not.toHaveAttribute('data-selected', 'true');
    // Band over the first clips only, then ⇧-band adds the second ones.
    await drag(page, await ed.xOf(2), a2, await ed.xOf(3), v1);
    await expect(ed.clip(l.id)).toHaveAttribute('data-selected', 'true');
    await expect(ed.clip(r.id)).not.toHaveAttribute('data-selected', 'true');
    await page.keyboard.down('Shift');
    await drag(page, await ed.xOf(8), a2, await ed.xOf(9), v1);
    await page.keyboard.up('Shift');
    await expect(ed.clip(l.id)).toHaveAttribute('data-selected', 'true');
    await expect(ed.clip(r.id)).toHaveAttribute('data-selected', 'true');
  });

  test('12 · ⌘L unlinks; then only the audio clip moves', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    await page.keyboard.press('s'); // snap off
    const b = await clipBox(ed, 'a1:c');
    await page.mouse.click(b.x + b.width / 2, b.y + b.height * 0.6);
    await page.keyboard.press('ControlOrMeta+KeyL');
    await expect.poll(async () => (await lastApply(ed))[0]?.op).toBe('set_link');
    expect((await lastApply(ed))[0]).toMatchObject({ linked: false });
    await ed.settle();
    expect((await clipsOf(ed, 'a1'))[0].link).toBeUndefined();
    // Esc clears the selection (else the selected picture would move along).
    await page.keyboard.press('Escape');
    await expect(ed.clip('a1:c')).not.toHaveAttribute('data-selected', 'true');
    const b2 = await clipBox(ed, 'a1:c');
    await drag(page, b2.x + 60, b2.y + b2.height * 0.6, b2.x + 140, b2.y + b2.height * 0.6);
    await ed.settle();
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'move_clip', clip: 'a1:c' });
    expect((await clipsOf(ed, 'a1'))[0].at_ms).toBeGreaterThan(500);
    expect((await clipsOf(ed, 'v1'))[0].at_ms).toBe(0);
  });

  test('13 · tracks: add, rename, move, remove (confirm), Esc closes only a menu', async ({ editor: ed, page }) => {
    await stop(ed);
    const add = async () => {
      await ed.dialog.getByRole('button', { name: 'Add a track or import media' }).click();
      await page.getByRole('menuitem', { name: 'Audio track' }).click();
      await ed.settle();
    };
    await add();
    expect((await lastApply(ed))[0]).toEqual({ op: 'add_track', kind: 'audio' });
    await add();
    expect((await ed.doc()).tracks.map((t) => t.id)).toEqual(['v1', 'a1', 'a2', 'a3']);
    // Rename by double-click.
    await ed.dialog.locator('.take-mix-name', { hasText: 'Audio 3' }).dblclick();
    const input = ed.dialog.getByRole('textbox', { name: 'Rename Audio 3' });
    await input.fill('Bass');
    await input.press('Enter');
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a3')?.name).toBe('Bass');
    await ed.settle();
    // Move up via its menu.
    const head = ed.dialog.locator('.take-mix-head', { hasText: 'Bass' });
    await head.hover();
    await head.getByRole('button', { name: 'Bass options' }).click();
    const menu = page.getByRole('menu', { name: 'Bass track actions' });
    await expect(menu).toBeVisible();
    // Esc closes only the menu (selection, editor and popup stay).
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(ed.dialog).toBeVisible();
    await head.hover();
    await head.getByRole('button', { name: 'Bass options' }).click();
    await page.getByRole('menuitem', { name: 'Move up' }).click();
    await expect.poll(async () => (await ed.doc()).tracks.map((t) => t.id)).toEqual(['v1', 'a1', 'a3', 'a2']);
    expect((await lastApply(ed))[0]).toEqual({ op: 'move_track', track: 'a3', to_index: 1 });
    await ed.settle();
    // Give "Bass" a clip (⌥-drag the A1 clip down onto it), then remove it: confirmed.
    await page.keyboard.press('s');
    const b = await clipBox(ed, 'a1:c');
    const bass = await ed.laneY('a3');
    await page.keyboard.down('Alt');
    await drag(page, b.x + b.width / 2, b.y + b.height * 0.6, b.x + b.width / 2, bass);
    await page.keyboard.up('Alt');
    await ed.settle();
    await expect.poll(async () => (await clipsOf(ed, 'a3')).length).toBe(1);
    await head.hover();
    await head.getByRole('button', { name: 'Bass options' }).click();
    await page.getByRole('menuitem', { name: 'Remove track' }).click();
    const confirm = page.getByRole('dialog', { name: /Remove “Bass”/ });
    await expect(confirm).toBeVisible();
    // A destructive confirm opens on Cancel: Enter cancels — and reaches
    // nothing else in the editor (no A/V apply, no transport, no edit).
    const before = (await ed.applies()).length;
    await page.keyboard.press('Enter');
    await expect(confirm).toBeHidden();
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
    await page.waitForTimeout(200);
    expect((await ed.applies()).length).toBe(before);
    expect((await ed.doc()).tracks.map((t) => t.id)).toEqual(['v1', 'a1', 'a3', 'a2']);
    // Tab to "Remove track", Enter confirms.
    await head.hover();
    await head.getByRole('button', { name: 'Bass options' }).click();
    await page.getByRole('menuitem', { name: 'Remove track' }).click();
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(confirm.getByRole('button', { name: 'Remove track' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirm).toBeHidden();
    await expect.poll(async () => (await ed.doc()).tracks.map((t) => t.id)).toEqual(['v1', 'a1', 'a2']);
    const after = await ed.applies();
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]).toEqual([{ op: 'remove_track', track: 'a3' }]);
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
  });

  test('14 · clip context menu items issue their ops', async ({ editor: ed, page }) => {
    await stop(ed);
    await seekTo(ed, 5);
    const menuOf = async (id: string) => {
      const b = await clipBox(ed, id);
      await page.mouse.click(b.x + b.width * 0.75, b.y + b.height * 0.6, { button: 'right' });
      const m = page.getByRole('menu', { name: 'Clip actions' });
      await expect(m).toBeVisible();
      return m;
    };
    const pick = async (id: string, label: RegExp | string) => {
      const n = (await ed.applies()).length;
      await (await menuOf(id)).getByRole('menuitem', { name: label }).click();
      await expect.poll(async () => (await ed.applies()).length).toBe(n + 1);
      await ed.settle();
      return (await lastApply(ed))[0];
    };
    expect(await pick('a1:c', /^Split at playhead/)).toMatchObject({ op: 'split_at', at_ms: 5000 });
    const [, right] = await clipsOf(ed, 'a1');
    expect(await pick(right.id, /^Duplicate after it/)).toMatchObject({ op: 'duplicate_clips', at_ms: 12000 });
    await undo(ed);
    await ed.settle();
    expect(await pick(right.id, /^Unlink/)).toMatchObject({ op: 'set_link', linked: false });
    await undo(ed);
    await ed.settle();
    expect(await pick(right.id, /^Default fades/)).toMatchObject({ op: 'set_clip', fade_in_ms: expect.any(Number) });
    expect(await pick(right.id, /^Reset level and fades/)).toMatchObject({ op: 'set_clip', fade_in_ms: 0, fade_out_ms: 0 });
    // IN / OUT is not a timeline op: the region shows on the ruler.
    await (await menuOf(right.id)).getByRole('menuitem', { name: /^Set IN \/ OUT/ }).click();
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim start/ })).toHaveAttribute('aria-valuenow', '5');
    expect(await pick(right.id, /^Delete \(leave the gap\)/)).toMatchObject({ op: 'delete_clips', ripple: false });
    await undo(ed);
    await ed.settle();
    const [left] = await clipsOf(ed, 'a1');
    expect(await pick(left.id, /^Ripple delete/)).toMatchObject({ op: 'delete_clips', ripple: true });
    expect((await clipsOf(ed, 'a1'))[0].at_ms).toBe(0);
  });

  test('15 · J / K / L shuttle', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    await page.keyboard.press('l');
    await expect(ed.dialog.getByRole('button', { name: 'Pause (Space)' })).toBeVisible();
    await expect.poll(() => ed.transportTime()).toBeGreaterThan(0.1);
    // The clock follows the picture: measure 2× against 1× in this engine
    // (headless WebKit decodes below real time).
    const rateOver = async (ms: number) => {
      const a = await ed.transportTime();
      const t0 = Date.now();
      await page.waitForTimeout(ms);
      return ((await ed.transportTime()) - a) / ((Date.now() - t0) / 1000);
    };
    const one = await rateOver(800);
    await page.keyboard.press('l');
    await page.waitForTimeout(250);
    const two = await rateOver(800);
    expect(two / one).toBeGreaterThan(1.5);
    expect(await page.evaluate(() => (document.querySelector('.take-pictures video') as HTMLVideoElement).playbackRate)).toBe(2);
    await page.keyboard.press('k');
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
    const stopped = await ed.transportTime();
    await page.waitForTimeout(250);
    expect(await ed.transportTime()).toBeCloseTo(stopped, 2);
    // J: backwards, the picture seeks along, stops at 0.
    const seeks = await page.evaluate(() => {
      const v = document.querySelector('.take-pictures video') as HTMLVideoElement;
      (window as unknown as { __seeks: number }).__seeks = 0;
      v.addEventListener('seeking', () => ((window as unknown as { __seeks: number }).__seeks += 1));
      return 0;
    });
    await page.keyboard.press('j');
    await expect.poll(() => ed.transportTime()).toBeLessThan(stopped - 0.3);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __seeks: number }).__seeks)).toBeGreaterThan(seeks);
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect.poll(() => ed.transportTime(), { timeout: 10_000 }).toBe(0);
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
  });

  test('16 · zoom / scroll / ruler seek; I / O; ; lift and \' extract', async ({ editor: ed, page }) => {
    await stop(ed);
    await seekTo(ed, 9);
    const ph = ed.lanes.locator('.take-tr-playhead');
    const visible = async () => {
      const [p, l] = [await ph.boundingBox(), await ed.lanes.boundingBox()];
      return !!p && !!l && p.x >= l.x - 1 && p.x <= l.x + l.width + 1 && (await ph.evaluate((e) => getComputedStyle(e).display)) !== 'none';
    };
    const ticks = () => ed.dialog.locator('.take-tr-tick').allTextContents();
    const before = await ticks();
    await page.keyboard.press('=');
    await page.keyboard.press('=');
    await page.keyboard.press('=');
    await expect.poll(async () => (await ticks()).join()).not.toBe(before.join());
    expect(await visible()).toBe(true);
    await expect(ed.dialog.getByRole('button', { name: 'Fit' })).toBeEnabled();
    // ⌘-wheel zooms further, still around / showing the playhead.
    const l = (await ed.lanes.boundingBox())!;
    await page.mouse.move(await ph.boundingBox().then((b) => b!.x), l.y + l.height / 2);
    const beforeWheel = (await ticks()).join();
    await page.keyboard.down('ControlOrMeta');
    await page.mouse.wheel(0, -200);
    await page.keyboard.up('ControlOrMeta');
    await expect.poll(async () => (await ticks()).join()).not.toBe(beforeWheel);
    expect(await visible()).toBe(true);
    // Sideways scroll pans: the first tick moves.
    const first = (await ticks())[0];
    await page.mouse.wheel(-300, 0);
    await expect.poll(async () => (await ticks())[0]).not.toBe(first);
    await page.keyboard.press('-');
    await page.keyboard.press('\\');
    await expect(ed.dialog.getByRole('button', { name: 'Fit' })).toBeDisabled();
    expect(await visible()).toBe(true);

    // Ruler click seeks; I / O mark 2 → 4; ; lifts the range, ' extracts.
    await seekTo(ed, 2);
    await page.keyboard.press('i');
    await seekTo(ed, 4);
    await page.keyboard.press('o');
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim start/ })).toHaveAttribute('aria-valuenow', '2');
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim end/ })).toHaveAttribute('aria-valuenow', '4');
    await page.keyboard.press(';');
    await expect.poll(async () => (await lastApply(ed))[0]?.op).toBe('delete_range');
    expect((await lastApply(ed))[0]).toEqual({ op: 'delete_range', from_ms: 2000, to_ms: 4000, ripple: false });
    await ed.settle();
    await undo(ed);
    await ed.settle();
    // ⌘Z restored the doc AND the marks.
    await expect(ed.dialog.getByRole('slider', { name: /Loop \/ trim end/ })).toHaveAttribute('aria-valuenow', '4');
    await page.keyboard.press("'");
    await expect.poll(async () => (await lastApply(ed))[0]?.ripple).toBe(true);
    await ed.settle();
    const a1 = await clipsOf(ed, 'a1');
    expect(a1.map((c) => [c.at_ms, c.src_in_ms])).toEqual([
      [0, 0],
      [2000, 4000],
    ]);
  });

  test('17 · ⌘C / ⌘V at the playhead; ⌘V passes through with nothing copied', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.evaluate(() => {
      const w = window as unknown as { __prevented: boolean[] };
      w.__prevented = [];
      window.addEventListener('keydown', (e) => {
        if (e.code === 'KeyV' && (e.metaKey || e.ctrlKey)) w.__prevented.push(e.defaultPrevented);
      });
    });
    await page.keyboard.press('ControlOrMeta+KeyV');
    expect(await page.evaluate(() => (window as unknown as { __prevented: boolean[] }).__prevented)).toEqual([false]);
    expect(await ed.applies()).toHaveLength(0);
    await splitAt(ed, 3);
    const [first] = await clipsOf(ed, 'a1');
    const b = await clipBox(ed, first.id);
    await page.mouse.click(b.x + b.width / 2, b.y + b.height * 0.6);
    await page.keyboard.press('ControlOrMeta+KeyC');
    await seekTo(ed, 7);
    await page.keyboard.press('ControlOrMeta+KeyV');
    await expect.poll(async () => (await lastApply(ed))[0]?.op).toBe('duplicate_clips');
    expect((await lastApply(ed))[0]).toMatchObject({ at_ms: 7000, only: true });
    await ed.settle();
    expect((await clipsOf(ed, 'a1')).some((c) => c.at_ms === 7000 && c.src_in_ms === 0)).toBe(true);
    // In a text field ⌘V is the field's (even with clips copied).
    await ed.dialog.locator('.take-mix-name', { hasText: 'Audio' }).first().dblclick();
    const input = ed.dialog.getByRole('textbox', { name: 'Rename Audio' });
    await expect(input).toBeFocused();
    const n = (await ed.applies()).length;
    await input.press('ControlOrMeta+KeyV');
    expect(await page.evaluate(() => (window as unknown as { __prevented: boolean[] }).__prevented.at(-1))).toBe(false);
    expect((await ed.applies()).length).toBe(n);
    await input.press('Escape');
  });

  test('19 · media: import through the dialog → linked clips, a second picture layer', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    await page.evaluate(() => {
      (window as unknown as { __mock: { dialogPick: string } }).__mock.dialogPick = '/Users/me/Movies/import.mp4';
    });
    await ed.dialog.getByRole('button', { name: 'Add a track or import media' }).click();
    await page.getByRole('menuitem', { name: 'Import media…' }).click();
    await expect.poll(async () => (await ed.calls('recorder_media_import')).length).toBe(1);
    expect((await ed.calls('recorder_media_import'))[0].args).toEqual({ args: { takeId: TAKE, path: '/Users/me/Movies/import.mp4', atMs: 0 } });
    await expect.poll(async () => (await ed.doc()).tracks.map((t) => t.id)).toEqual(['v2', 'v1', 'a1', 'a2']);
    const v2 = await clipsOf(ed, 'v2');
    const a2 = await clipsOf(ed, 'a2');
    expect(v2[0].link).toBeTruthy();
    expect(v2[0].link).toBe(a2[0].link);
    await expect(ed.lanes.locator('[data-track="v2"] .take-clip')).toHaveCount(1);
    await expect(ed.dialog.getByRole('list', { name: 'Imported media' })).toContainText('import');
    // The imported picture is a layer of its own, shown while its clip is under the playhead.
    const layer = ed.dialog.locator('.take-pictures video.take-picture-layer');
    await expect(layer).toHaveCount(1);
    await seekTo(ed, 2);
    await expect(layer).not.toHaveCSS('visibility', 'hidden');
    await seekTo(ed, 6);
    await expect(layer).toHaveCSS('visibility', 'hidden');
    // ⌘Z takes the placement back.
    await undo(ed);
    await expect.poll(async () => (await ed.doc()).tracks.map((t) => t.id)).toEqual(['v1', 'a1']);
  });

  test('20 · an external edit mid-gesture is adopted without losing ours; undo still works', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.keyboard.press('Home');
    // Our edit is in flight (the backend answers late)…
    await page.evaluate(() => (window as unknown as { __mock: { holdApplies: () => void } }).__mock.holdApplies());
    const fader = ed.dialog.getByRole('slider', { name: 'Audio level' });
    await fader.focus();
    await page.keyboard.press('ArrowLeft'); // −0.5 dB
    await expect.poll(async () => (await ed.calls('recorder_timeline_apply')).length).toBe(1);
    // …while the assistant renames the take's audio track (rev 1 → stale for us).
    await page.evaluate(() =>
      (window as unknown as { __mock: { external: (id: string, ops: unknown[]) => Promise<void> } }).__mock.external('rec-video', [
        { op: 'set_track', track: 'a1', name: 'Vocals' },
      ]),
    );
    await page.evaluate(() => (window as unknown as { __mock: { gate: { release: () => void } } }).__mock.gate.release());
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')).toMatchObject({ name: 'Vocals', gain_db: -0.5 });
    await ed.settle();
    await expect(ed.dialog.locator('.take-mix-name', { hasText: 'Vocals' })).toBeVisible();
    await expect(ed.dialog.getByRole('slider', { name: 'Vocals level' })).toHaveValue('-0.5');
    // Undo takes our step back, the external rename stays.
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await ed.dialog.getByRole('slider', { name: 'Vocals level' }).focus();
    await undo(ed);
    await expect.poll(async () => (await ed.doc()).tracks.find((t) => t.id === 'a1')?.gain_db).toBe(0);
    expect((await ed.doc()).tracks.find((t) => t.id === 'a1')?.name).toBe('Vocals');
  });

  test('21 · closing releases media and stops the clock', async ({ editor: ed, page }) => {
    await page.keyboard.press('Home');
    await expect(ed.dialog.getByRole('button', { name: 'Pause (Space)' })).toBeVisible();
    await expect.poll(() => ed.transportTime()).toBeGreaterThan(0.2);
    // Esc chain: selection first, then the editor.
    const b = await clipBox(ed, 'a1:c');
    await page.mouse.click(b.x + b.width / 2, b.y + b.height * 0.6);
    await page.keyboard.press('Escape');
    await expect(ed.dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ed.dialog).toBeHidden();
    const media = await page.evaluate(() =>
      (window as unknown as { __audio: { media: HTMLMediaElement[] } }).__audio.media.map((m) => ({ paused: m.paused, src: m.getAttribute('src') })),
    );
    expect(media.length).toBeGreaterThan(0);
    expect(media.filter((m) => !m.paused)).toEqual([]);
    const n = (await ed.calls()).filter((c) => c.cmd.startsWith('recorder_') || c.cmd === 'media_stream_url').length;
    await page.waitForTimeout(600);
    const later = (await ed.calls()).filter((c) => c.cmd.startsWith('recorder_') || c.cmd === 'media_stream_url');
    expect(later.slice(n).map((c) => c.cmd).filter((c) => c !== 'recorder_track_fx_close_editors')).toEqual([]);
    expect(later.some((c) => c.cmd === 'recorder_track_fx_close_editors')).toBe(true);
  });

  test('22 · responsive: 920×520 popup and a 390 px phone', async ({ editor: ed, page }) => {
    await stop(ed);
    for (const size of [
      { width: 920, height: 520 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(150);
      const over = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      expect(over[0], `${size.width}px: no horizontal overflow`).toBeLessThanOrEqual(over[1]);
      const editorOver = await ed.dialog.evaluate((el) => [el.scrollWidth, el.clientWidth]);
      expect(editorOver[0], `${size.width}px: editor fits`).toBeLessThanOrEqual(editorOver[1]);
      // Toolbar stays usable: the tools are on screen and clickable.
      const razor = ed.dialog.getByRole('button', { name: /^Razor tool/ });
      await razor.scrollIntoViewIfNeeded();
      const rb = await razor.boundingBox();
      expect(rb && rb.x >= 0 && rb.x + rb.width <= size.width).toBe(true);
      await razor.click();
      await expect(ed.lanes).toHaveAttribute('data-tool', 'razor');
      await ed.dialog.getByRole('button', { name: 'Select tool (V)' }).click();
      await expect(ed.lanes).toHaveAttribute('data-tool', 'select');
      await page.screenshot({ path: `${SHOTS}/editor-${size.width}x${size.height}-${test.info().project.name}.png` });
    }
  });

  test('23 · light and dark theme screenshots', async ({ editor: ed, page }) => {
    await stop(ed);
    await page.setViewportSize({ width: 920, height: 520 });
    await splitAt(ed, 4);
    const b = await clipBox(ed, (await clipsOf(ed, 'a1'))[1].id);
    await page.mouse.click(b.x + b.width / 2, b.y + b.height * 0.6);
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        document.documentElement.classList.toggle('dark', t === 'dark');
        document.documentElement.classList.toggle('light', t === 'light');
      }, theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${SHOTS}/editor-${theme}-${test.info().project.name}.png` });
    }
  });
});

test.describe('track FX (host missing)', () => {
  test.use({ mockConfig: { fxHost: 'missing' } });
  test('18a · host missing → install CTA', async ({ editor: ed, page }) => {
    await stop(ed);
    await ed.dialog.locator('.track-fx-btn').first().getByRole('button').click();
    const drawer = page.getByRole('dialog', { name: 'Track effects' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('button', { name: /Install|Download/ })).toBeVisible();
  });
});

test.describe('track FX (host ready)', () => {
  test('18b · add, bypass, reorder, remove; freeze events; audition', async ({ editor: ed, page }) => {
    await stop(ed);
    const fxBtn = ed.dialog.locator('.track-fx-btn').first();
    await fxBtn.getByRole('button').click();
    const drawer = page.getByRole('dialog', { name: 'Track effects' });
    await expect(drawer).toBeVisible();
    const addPlugin = async (name: string) => {
      await drawer.getByRole('button', { name: 'Add plugin' }).click();
      await drawer.getByText(name, { exact: true }).click();
      await ed.settle();
    };
    await addPlugin('Mock Compressor');
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'add_track_fx', track: 'a1', plugin: { uid: 'mock-comp' } });
    await addPlugin('Mock Reverb');
    expect((await ed.doc()).tracks.find((t) => t.id === 'a1')?.fx?.map((s: { name: string }) => s.name)).toEqual(['Mock Compressor', 'Mock Reverb']);
    await drawer.getByRole('switch', { name: 'Bypass Mock Compressor' }).or(drawer.getByRole('checkbox', { name: 'Bypass Mock Compressor' })).click();
    await ed.settle();
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'set_track_fx', bypass: true });
    // Reorder / remove reveal on hover of the row.
    await drawer.locator('.fx-slot').first().hover();
    await drawer.getByRole('button', { name: 'Move down' }).first().click();
    await ed.settle();
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'move_track_fx', to_index: 1 });
    expect((await ed.doc()).tracks.find((t) => t.id === 'a1')?.fx?.map((s: { name: string }) => s.name)).toEqual(['Mock Reverb', 'Mock Compressor']);
    // Freeze progress from the backend updates the header chip.
    await page.evaluate(() =>
      (window as unknown as { __mock: { emit: (e: string, p: unknown) => void } }).__mock.emit('recorder:trackfx', {
        recording_id: 'rec-video',
        host: 'ready',
        partial: false,
        audition: true,
        tracks: [{ track_id: 'a1', state: 'rendering', progress: 0.4, fresh: false, tail_ms: 0 }],
      }),
    );
    await expect(fxBtn).toHaveAttribute('data-state', 'rendering');
    await expect(drawer.getByText('Rendering… 40%')).toBeVisible();
    await page.evaluate(() =>
      (window as unknown as { __mock: { emit: (e: string, p: unknown) => void } }).__mock.emit('recorder:trackfx', {
        recording_id: 'rec-video',
        host: 'ready',
        partial: false,
        audition: true,
        tracks: [{ track_id: 'a1', state: 'ready', fresh: true, tail_ms: 0, file_path: '/mock/recordings/clip.wav', wet_len_ms: 6000 }],
      }),
    );
    await expect(fxBtn).toHaveAttribute('data-state', 'ready');
    // Audition: start / stop commands; the preview is stopped while it runs.
    await page.keyboard.press('Space').catch(() => {});
    await drawer.getByRole('button', { name: 'Audition' }).click();
    await expect.poll(async () => (await ed.calls('recorder_track_fx_audition_start')).length).toBe(1);
    await expect(ed.dialog.getByRole('button', { name: 'Play (Space)' })).toBeVisible();
    await drawer.getByRole('button', { name: 'Stop' }).click();
    await expect.poll(async () => (await ed.calls('recorder_track_fx_audition_stop')).length).toBe(1);
    // Remove both.
    await page.screenshot({ path: `${SHOTS}/fx-drawer-${test.info().project.name}.png` });
    await drawer.locator('.fx-slot').first().hover();
    await drawer.getByRole('button', { name: 'Remove from chain' }).first().click();
    await ed.settle();
    expect((await lastApply(ed))[0]).toMatchObject({ op: 'remove_track_fx' });
    await drawer.locator('.fx-slot').first().hover();
    await drawer.getByRole('button', { name: 'Remove from chain' }).first().click();
    await ed.settle();
    expect((await ed.doc()).tracks.find((t) => t.id === 'a1')?.fx).toBeUndefined();
    await drawer.getByRole('button', { name: 'Close' }).click();
    await expect(drawer).toBeHidden();
  });
});
