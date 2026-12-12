import type { Track, TrackFxSlot, TimelineOp } from './timeline.types';

/** Most plugins a track's chain holds (`timeline_fx::MAX_FX_SLOTS`). */
export const MAX_FX_SLOTS = 8;

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const NAME_MAX = 120;

const oneLine = (s: string) => s.split(/\s+/).filter(Boolean).join(' ').slice(0, NAME_MAX);

/** A fresh slot key for an optimistic `add_track_fx` (the backend keeps it). */
export const newFxKey = (): string => `fx-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Only the fields the backend serialises, in its order (documents are
 *  compared as JSON). */
const slot = (s: TrackFxSlot): TrackFxSlot => {
  const out: TrackFxSlot = {
    key: s.key,
    format: s.format,
    path: s.path ?? '',
    uid: s.uid,
    name: oneLine(s.name ?? ''),
    vendor: oneLine(s.vendor ?? ''),
    bypass: Boolean(s.bypass),
  };
  if (s.state && HASH_RE.test(s.state)) out.state = s.state;
  return out;
};

/** Set (or drop, when empty / false) the chain fields of `t`, keeping the
 *  backend's field order. */
const withChain = (t: Track, fx: TrackFxSlot[], bypass: boolean): Track => {
  const { fx: _fx, fx_bypass: _b, ...rest } = t;
  const out: Track = { ...rest };
  if (fx.length > 0) {
    out.fx = fx;
    if (bypass) out.fx_bypass = true;
  }
  return out;
};

/** `timeline_fx::normalize_fx`: no chain on pictures, known formats, unique
 *  valid keys, at most `MAX_FX_SLOTS`, well-formed state refs. */
export const normalizeFx = (t: Track): Track => {
  if (t.fx === undefined && t.fx_bypass === undefined) return t;
  if (t.kind !== 'audio') return withChain(t, [], false);
  const seen = new Set<string>();
  const fx = (t.fx ?? [])
    .filter((s) => (s.format === 'vst3' || s.format === 'au') && s.uid.trim() !== '' && KEY_RE.test(s.key) && !seen.has(s.key) && seen.add(s.key))
    .slice(0, MAX_FX_SLOTS)
    .map(slot);
  return withChain(t, fx, Boolean(t.fx_bypass));
};

/** Index of the slot `q` names: key, 1-based position, name (exact, then a
 *  fragment; case ignored) — `timeline_fx::find_slot`. */
export const findFxSlot = (t: Track, q: string): number => {
  const fx = t.fx ?? [];
  const query = q.trim();
  if (!query) return -1;
  const byKey = fx.findIndex((s) => s.key === query);
  if (byKey >= 0) return byKey;
  if (/^\d+$/.test(query)) {
    const n = Number(query);
    return n >= 1 && n <= fx.length ? n - 1 : -1;
  }
  const l = query.toLowerCase();
  const exact = fx.findIndex((s) => s.name.toLowerCase() === l);
  return exact >= 0 ? exact : fx.findIndex((s) => s.name.toLowerCase().includes(l));
};

type FxOp = Extract<
  TimelineOp,
  { op: 'add_track_fx' | 'remove_track_fx' | 'move_track_fx' | 'set_track_fx' | 'bypass_track_fx' }
>;

/** One chain op on track `t` with the backend's rules; throws where the
 *  backend would refuse. */
export const applyFxOp = (t: Track, op: FxOp): Track => {
  if (t.kind !== 'audio') throw new Error(`"${t.name}" is a video track — plugins go on sound tracks`);
  const fx = [...(t.fx ?? [])];
  const bypass = Boolean(t.fx_bypass);
  const at = (q: string) => {
    const i = findFxSlot(t, q);
    if (i < 0) throw new Error(`no plugin matching "${q}" on "${t.name}"`);
    return i;
  };
  switch (op.op) {
    case 'add_track_fx': {
      if (fx.length >= MAX_FX_SLOTS) throw new Error(`"${t.name}" already has ${MAX_FX_SLOTS} plugins`);
      const p = op.plugin;
      let key = op.key && KEY_RE.test(op.key) && !fx.some((s) => s.key === op.key) ? op.key : '';
      for (let n = 1; !key; n++) if (!fx.some((s) => s.key === `fx${n}`)) key = `fx${n}`;
      const s = slot({ key, format: p.format, path: p.path, uid: p.uid, name: p.name.trim() ? p.name : 'Plugin', vendor: p.vendor, bypass: false });
      fx.splice(Math.min(op.index ?? fx.length, fx.length), 0, s);
      return withChain(t, fx, bypass);
    }
    case 'remove_track_fx':
      fx.splice(at(op.slot), 1);
      return withChain(t, fx, bypass);
    case 'move_track_fx': {
      const [s] = fx.splice(at(op.slot), 1);
      fx.splice(Math.min(op.to_index, fx.length), 0, s);
      return withChain(t, fx, bypass);
    }
    case 'set_track_fx': {
      if (op.bypass === undefined && op.state === undefined) throw new Error('set_track_fx needs bypass and/or state');
      if (op.state !== undefined && !HASH_RE.test(op.state)) throw new Error('bad state reference');
      const i = at(op.slot);
      fx[i] = slot({ ...fx[i], bypass: op.bypass ?? fx[i].bypass, state: op.state ?? fx[i].state });
      return withChain(t, fx, bypass);
    }
    case 'bypass_track_fx':
      if (fx.length === 0 && op.on) throw new Error(`"${t.name}" has no plugins`);
      return withChain(t, fx, op.on);
  }
};

/** The slots that process sound (none when the chain is bypassed). */
export const activeFx = (t: Track): TrackFxSlot[] => (t.fx_bypass ? [] : (t.fx ?? []).filter((s) => !s.bypass));
