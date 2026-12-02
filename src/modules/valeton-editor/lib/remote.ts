/* Виконання віддалених команд асистента (Telegram / CLI / голос).
   Rust-команда `/valeton` емітить подію `valeton:remote` з частковим payload;
   тут ми мапимо кожне задане поле на ту саму високорівневу дію, яку викликає
   UI (`actions.ts`), тож поведінка ідентична ручному редагуванню. Девайс-I/O
   best-effort: якщо GP-5 не підключений, стор оновлюється, а команди підуть на
   пристрій при наступному з'єднанні. */
import {
  importPreset,
  savePatchToDevice,
  selectPatch,
  setBpm,
  setDivision,
  toggleBlock,
} from './actions';
import { transferBlock } from './blockClipboard';
import { BLOCK_BY_KEY } from './blocks';
import { parsePreset, serializePreset } from './presetIO';
import { getState } from '../store/store';
import type { BlockKey } from '../store/types';

/** Payload події `valeton:remote` (дзеркалить `ValetonRemote` у Rust). */
export interface ValetonRemote {
  // Rust serialises unset `Option` fields as `null`, hence `| null`.
  patch?: number | null;
  bpm?: number | null;
  division?: 'quarter' | 'eighth' | 'dotted' | null;
  block?: string | null;
  block_on?: boolean | null;
  save?: boolean | null;
  /** JSON AI-пресета (від `/valeton tone …`) для розбору + застосування. */
  preset_json?: string | null;
  /** Повернути JSON поточного патча в ack (асистент читає пресет). */
  get_preset?: boolean | null;
  /** Перенести блок `copy_block` з `from_patch` (або поточного) у `to_patch`;
      `save` — зберегти цільовий патч. */
  copy_block?: string | null;
  from_patch?: number | null;
  to_patch?: number | null;
  /** Echoed back on `valeton:remote:ack`; re-emits reuse the same id. */
  ack_id?: number | null;
}

const isBlockKey = (k: string): k is BlockKey => k in BLOCK_BY_KEY;

/** Відповідь для запитів, результат яких потрібен асистенту (іде в ack). */
export interface RemoteResult {
  ok: boolean;
  message: string;
  patch?: number;
  preset_json?: string;
}

/** Запити з відповіддю: ack надсилається лише після виконання, з результатом. */
export const needsResult = (p: ValetonRemote): boolean =>
  Boolean(p.get_preset || p.copy_block);

export async function remoteResult(p: ValetonRemote): Promise<RemoteResult> {
  try {
    const s = getState();
    if (s.locked) throw new Error('GP-5 is not connected — open Stash → Valeton and connect it.');
    if (p.get_preset) {
      return {
        ok: true,
        message: `patch ${s.currentPatchNumber}`,
        patch: s.currentPatchNumber,
        preset_json: serializePreset(s),
      };
    }
    const key = p.copy_block ?? '';
    if (!isBlockKey(key)) throw new Error(`Unknown block "${key}".`);
    if (p.to_patch == null) throw new Error('to_patch is required.');
    const message = await transferBlock({
      key,
      fromPatch: p.from_patch ?? undefined,
      toPatch: p.to_patch,
      save: Boolean(p.save),
    });
    return { ok: true, message, patch: p.to_patch };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Застосувати віддалену команду. Поля обробляються в порядку, що мінімізує
    гонки: вибір патча (тригерить дамп з пристрою) → AI-пресет → темп → блок →
    збереження. */
export async function applyValetonRemote(p: ValetonRemote): Promise<void> {
  if (p.patch != null) selectPatch(p.patch);

  if (p.preset_json) {
    const res = parsePreset(p.preset_json);
    if (res.ok) {
      const applied = importPreset(res.preset);
      if (applied) await applied; // дочекатися, поки вся пачка піде на пристрій
    }
  }

  if (p.bpm != null) setBpm(p.bpm);
  if (p.division != null) setDivision(p.division);

  if (p.block && p.block_on != null && isBlockKey(p.block)) {
    toggleBlock(p.block, p.block_on);
  }

  if (p.save) await savePatchToDevice({ skipConfirm: true });
}
