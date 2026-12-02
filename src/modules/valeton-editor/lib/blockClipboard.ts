/* Копіювання налаштувань між пресетами.

   - Блок: ⌘C на відкритій картці знімає точну копію блока (модель + усі
     параметри, включно з прихованими слотами, on/off, CTL) у `copiedBlock`
     стора й кладе її JSON у системний буфер. ⌘V на картці того ж блока в
     іншому патчі застосовує її тим самим пайплайном, що й AI-пресет
     (`importPreset`). Нічого не зберігається на пристрій автоматично.
   - Пресет: увесь патч як JSON у системний буфер / вставка JSON із буфера
     (частковий JSON, напр. лише `{"blocks":{"dly":…}}`, змінює тільки свої блоки).
   - Перенесення: `transferBlock` — відкрити цільовий патч, застосувати блок,
     за потреби зберегти. Спільне для UI та асистента (`valeton:remote`).

   Усі функції повертають/кидають людський текст — UI показує його тостом,
   remote віддає асистенту. */
import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { copyText } from '../../../shared/util/clipboard';
import { getState, setState } from '../store/store';
import type { BlockKey } from '../store/types';
import { importPreset, savePatchToDevice, selectPatch } from './actions';
import { BLOCK_BY_KEY } from './blocks';
import {
  extractJsonObject,
  parsePreset,
  serializeBlock,
  serializePreset,
  snapshotBlock,
  type ParsedBlock,
} from './presetIO';
import { waitForPatchSync } from './sync';
import { sleep } from './utils';

const NOT_CONNECTED = 'Connect a GP-5 first.';
const label = (key: BlockKey) => BLOCK_BY_KEY[key].label;
const patchLabel = (n: number) => {
  const name = getState().patchNames[n];
  return `${String(n).padStart(2, '0')}${name ? ` · ${name}` : ''}`;
};

/** Зняти блок у буфер (стор + системний буфер як JSON). */
export async function copyBlock(key: BlockKey): Promise<string> {
  const s = getState();
  if (s.locked) throw new Error(NOT_CONNECTED);
  setState({ copiedBlock: snapshotBlock(s, key) });
  await copyText(serializeBlock(s, key));
  return `${label(key)} copied from patch ${patchLabel(s.currentPatchNumber)}`;
}

async function applyBlock(block: ParsedBlock): Promise<void> {
  const started = importPreset({ blocks: [block], warnings: [] });
  if (started === false) throw new Error(NOT_CONNECTED);
  await started;
}

/** Вставити скопійований блок у поточний патч (лише в той самий тип блока). */
export async function pasteBlock(key: BlockKey): Promise<string> {
  const s = getState();
  if (s.locked) throw new Error(NOT_CONNECTED);
  const b = s.copiedBlock;
  if (!b) throw new Error('Nothing copied yet — open a block and press ⌘C.');
  if (b.key !== key)
    throw new Error(
      `Clipboard holds ${label(b.key)} — open the ${label(b.key)} card to paste it.`,
    );
  await applyBlock(b);
  return `${label(key)} pasted into patch ${patchLabel(s.currentPatchNumber)} — save to keep it`;
}

/** Увесь поточний патч як JSON у системний буфер. */
export async function copyPresetJson(): Promise<string> {
  const s = getState();
  if (s.locked) throw new Error(NOT_CONNECTED);
  const ok = await copyText(serializePreset(s));
  if (!ok) throw new Error('Could not write to the clipboard.');
  return `Patch ${patchLabel(s.currentPatchNumber)} copied as JSON`;
}

/** Розібрати і застосувати preset-JSON (повний чи частковий) на поточний патч. */
export async function applyPresetJson(text: string): Promise<string> {
  const s = getState();
  if (s.locked) throw new Error(NOT_CONNECTED);
  const res = parsePreset(extractJsonObject(text));
  if (!res.ok) throw new Error(res.error);
  const started = importPreset(res.preset);
  if (started === false) throw new Error(NOT_CONNECTED);
  await started;
  const keys = res.preset.blocks.map((b) => label(b.key)).join(', ');
  const warn = res.preset.warnings.length
    ? ` (${res.preset.warnings.length} unknown param(s) ignored)`
    : '';
  return `Applied ${keys} to patch ${patchLabel(s.currentPatchNumber)}${warn} — save to keep it`;
}

/** Вставити preset-JSON із системного буфера. */
export async function pastePresetJson(): Promise<string> {
  let text = '';
  try {
    text = await readText();
  } catch {
    text = await navigator.clipboard.readText().catch(() => '');
  }
  if (!text.trim()) throw new Error('Clipboard is empty.');
  return applyPresetJson(text);
}

/** Вибрати патч і дочекатися його дампа з пристрою (no-op, якщо вже на ньому). */
async function gotoPatch(n: number): Promise<void> {
  if (getState().currentPatchNumber === n) return;
  const synced = waitForPatchSync(); // підписка ДО запиту — дамп може прийти швидко
  selectPatch(n);
  await synced;
}

export interface TransferOptions {
  key: BlockKey;
  /** Звідки брати блок; за замовчуванням — поточний патч (з незбереженими правками). */
  fromPatch?: number;
  toPatch: number;
  /** Записати цільовий патч на пристрій після застосування. */
  save: boolean;
}

/** Перенести блок з одного патча в інший. Лишає редактор на цільовому патчі,
    щоб результат було видно одразу. */
export async function transferBlock(o: TransferOptions): Promise<string> {
  if (getState().locked) throw new Error(NOT_CONNECTED);
  if (o.toPatch < 0 || o.toPatch > 99) throw new Error('Target patch must be 0..99.');
  if (o.fromPatch !== undefined) await gotoPatch(o.fromPatch);

  const source = getState().currentPatchNumber;
  if (source === o.toPatch) throw new Error('Source and target patch are the same.');
  const block = snapshotBlock(getState(), o.key);

  await gotoPatch(o.toPatch);
  await applyBlock(block);
  if (o.save) {
    await sleep(200); // settle, як у «Apply & Save» AI-пресета
    await savePatchToDevice({ skipConfirm: true });
  }
  return `${label(o.key)} from ${patchLabel(source)} → ${patchLabel(o.toPatch)}${
    o.save ? ' (saved)' : ' — not saved yet'
  }`;
}
