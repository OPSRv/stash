// In-memory Tauri IPC for the take editor e2e (`editor.spec.ts`).
//
// `installEditorMock` runs in the page (it is handed to `page.addInitScript`,
// so it must stay self-contained — no closures over Node values). It stands
// in for `window.__TAURI_INTERNALS__` + the event plugin and implements the
// recorder commands the Recorder list and the take editor call. Timeline
// edits go through the project's own TS port of the backend rules
// (`src/modules/recorder/editor/clipOps.ts`, loaded from the Vite dev server)
// with the Rust command's contract: `rev` bumps on every write, a write based
// on an older `baseRev` is refused with "stale timeline: …", time fields are
// `i64` on the wire (a fractional number fails to deserialize), and every
// write is broadcast as `recorder:timeline` like `timeline_store::mutate`.

export type EditorMockConfig = {
  /** Container the engine can decode: Playwright's Chromium has no H.264. */
  mediaExt: 'mp4' | 'webm';
  /** Plugin host state reported by `recorder_track_fx_status`. */
  fxHost: 'ready' | 'missing';
  /** Small JPEG `data:` URLs for filmstrips. */
  frames: string[];
};

export type MockCall = { cmd: string; args: Record<string, unknown>; t: number };

export const installEditorMock = (cfg: EditorMockConfig) => {
  type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const FIXTURES = '/tests/e2e/fixtures/media/';
  const TAKE_ID = 'rec-video';
  const AUDIO_TAKE_ID = 'rec-audio';
  const TAKE_LEN = 12_000;

  const rec = (id: string, over: Any): Any => ({
    id,
    name: id,
    file_path: `/mock/recordings/${id}.mp4`,
    ext: 'mp4',
    duration_ms: TAKE_LEN,
    size_bytes: 400_000,
    device: 'Mock interface',
    favorite: false,
    created_at: Date.UTC(2026, 11, 12, 10, 0),
    has_video: true,
    camera: 'Mock camera',
    av_offset_ms: 0,
    has_reference: false,
    tracks: [],
    ...over,
  });
  const recordings: Any[] = [
    rec(TAKE_ID, { name: 'Video take', file_path: '/mock/recordings/take.mp4' }),
    rec(AUDIO_TAKE_ID, {
      name: 'Audio take',
      file_path: '/mock/recordings/clip.wav',
      ext: 'wav',
      duration_ms: 6000,
      has_video: false,
      camera: null,
    }),
  ];

  /** Fixture URL for a mocked absolute path (by file name). */
  const fileUrl = (path: string): string => {
    const base = path.split('/').pop() ?? '';
    const name = base.endsWith('.mp4') ? base.replace(/\.mp4$/, `.${cfg.mediaExt}`) : base;
    return `${location.origin}${FIXTURES}${name}`;
  };

  type Store = { doc: Any; rev: number; stored: boolean; media: Any[] };
  const takeMedia = (r: Any): Any => ({
    kind: 'take',
    name: r.name,
    file_path: r.file_path,
    duration_ms: r.duration_ms,
    has_video: r.has_video,
    has_audio: true,
  });
  const clip = (id: string, stream: string, len: number, link?: string): Any => ({
    id,
    source: { kind: 'take' },
    stream,
    src_in_ms: 0,
    src_out_ms: len,
    at_ms: 0,
    gain_db: 0,
    fade_in_ms: 0,
    fade_out_ms: 0,
    ...(link ? { link } : {}),
  });
  const track = (id: string, kind: string, name: string, clips: Any[]): Any => ({
    id,
    kind,
    name,
    gain_db: 0,
    pan: 0,
    muted: false,
    solo: false,
    clips,
  });
  /** `timeline::default_for`: V1 + A1 linked for a video take, A1 alone else. */
  const defaultDoc = (r: Any): Any => ({
    version: 1,
    master: { gain_db: 0, muted: false },
    tracks: r.has_video
      ? [
          track('v1', 'video', 'Video', [clip('v1:c', 'video', r.duration_ms, 'take')]),
          track('a1', 'audio', 'Audio', [clip('a1:c', 'audio', r.duration_ms, 'take')]),
        ]
      : [track('a1', 'audio', 'Audio', [clip('a1:c', 'audio', r.duration_ms)])],
  });
  const stores = new Map<string, Store>();
  const storeOf = (id: string): Store => {
    const r = recordings.find((x) => x.id === id);
    if (!r) throw new Error(`no recording ${id}`);
    let s = stores.get(id);
    if (!s) {
      s = { doc: defaultDoc(r), rev: 0, stored: false, media: [takeMedia(r)] };
      stores.set(id, s);
    }
    return s;
  };
  const viewOf = (id: string): Any => {
    const s = storeOf(id);
    return { recording_id: id, doc: structuredClone(s.doc), rev: s.rev, stored: s.stored, media: structuredClone(s.media) };
  };
  /** `Bounds::from_spec`: source lengths by kind / id. */
  const boundsOf = (s: Store) => (src: Any): number | null =>
    s.media.find((m) => m.kind === src.kind && ((src.kind !== 'backing' && src.kind !== 'media') || m.id === src.id))
      ?.duration_ms ?? null;

  // ---- wire validation (serde: i64 / usize fields) ----
  const INT_FIELDS = [
    'at_ms', 'to_ms', 'delta_ms', 'offset_ms', 'from_ms', 'src_in_ms', 'src_out_ms', 'fade_in_ms', 'fade_out_ms',
  ];
  const USIZE_FIELDS = ['index', 'to_index'];
  const checkInts = (o: Any, where: string) => {
    for (const k of INT_FIELDS) {
      const v = o[k];
      if (v !== undefined && v !== null && !Number.isInteger(v))
        throw new Error(`invalid type: floating point \`${v}\`, expected i64 (${where}.${k})`);
    }
    for (const k of USIZE_FIELDS) {
      const v = o[k];
      if (v !== undefined && v !== null && !(Number.isInteger(v) && v >= 0))
        throw new Error(`invalid value: \`${v}\`, expected usize (${where}.${k})`);
    }
  };
  const checkDoc = (doc: Any) => {
    for (const t of doc.tracks ?? []) for (const c of t.clips ?? []) checkInts(c, `clip ${c.id}`);
  };

  let clipOps: Any | null = null;
  let mediaOps: Any | null = null;
  const ops = async () => {
    clipOps ??= await import(/* @vite-ignore */ `${location.origin}/src/modules/recorder/editor/clipOps.ts`);
    mediaOps ??= await import(/* @vite-ignore */ `${location.origin}/src/modules/recorder/editor/MediaBin.tsx`);
    return { clipOps: clipOps as Any, mediaOps: mediaOps as Any };
  };

  // ---- events ----
  type Listener = { id: number; event: string; handler: (e: Any) => void };
  const listeners = new Map<number, Listener>();
  let nextListener = 1;
  const emit = (event: string, payload: unknown) => {
    for (const l of [...listeners.values()]) {
      if (l.event === event) {
        try {
          l.handler({ event, id: l.id, payload: structuredClone(payload) });
        } catch (e) {
          console.error('mock listener threw', e);
        }
      }
    }
  };

  const calls: MockCall[] = [];
  const t0 = performance.now();
  const STALE = 'stale timeline';
  const mock = {
    calls,
    stores,
    emit,
    listeners,
    fxHost: cfg.fxHost as string,
    trackFx: [] as Any[],
    dialogPick: null as string | null,
    /** Hold `recorder_timeline_apply` answers until `release()` (in-flight edits). */
    gate: null as null | { wait: Promise<void>; release: () => void },
    plugins: [
      { format: 'vst3', path: '/Library/Audio/Plug-Ins/VST3/MockComp.vst3', uid: 'mock-comp', name: 'Mock Compressor', vendor: 'Mock Audio' },
      { format: 'au', path: 'aufx:mrev:mock', uid: 'mock-rev', name: 'Mock Reverb', vendor: 'Mock Audio' },
    ],
    view: viewOf,
    /** Mutate a take's document as "someone else" (the assistant) and broadcast it. */
    external: async (id: string, opsIn: Any[]) => {
      const s = storeOf(id);
      const { clipOps } = await ops();
      s.doc = clipOps.applyOpsStrict(s.doc, opsIn, boundsOf(s));
      s.rev += 1;
      s.stored = true;
      emit('recorder:timeline', viewOf(id));
    },
    holdApplies: () => {
      let release = () => {};
      const wait = new Promise<void>((r) => (release = r));
      mock.gate = { wait, release: () => { mock.gate = null; release(); } };
    },
    fxStatus: (id: string) => ({ recording_id: id, host: mock.fxHost, tracks: mock.trackFx, partial: false, audition: true }),
  };
  (window as Any).__mock = mock;

  const handlers: Record<string, (a: Any) => unknown> = {
    'plugin:event|listen': (a) => {
      const id = nextListener++;
      listeners.set(id, { id, event: a.event, handler: a.handler });
      return id;
    },
    'plugin:event|unlisten': (a) => {
      listeners.delete(a.eventId);
      return null;
    },
    'plugin:event|emit': (a) => {
      emit(a.event, a.payload);
      return null;
    },
    // What the shell's first tab and the other mounted modules read (same
    // stubs as `tauri-mock.ts`).
    clipboard_list: () => [],
    clipboard_search: () => [],
    dl_list: () => [],
    dl_ytdlp_version: () => ({ installed: null, latest: null, path: null }),
    rec_status: () => ({ available: false, recording: false, last_saved: null }),
    rec_list: () => [],
    notes_list: () => [],
    global_search: () => [],
    'plugin:dialog|open': () => mock.dialogPick,
    set_popup_auto_hide: () => null,
    recorder_list: () => structuredClone(recordings),
    recorder_tracks: () => [],
    recorder_fx_status: () => null,
    recorder_fx_devices: () => ({ inputs: [], outputs: [] }),
    recorder_fx_plugins: () => structuredClone(mock.plugins),
    recorder_fx_install: () => {
      mock.fxHost = 'ready';
      return null;
    },
    recorder_rename: (a) => {
      const r = recordings.find((x) => x.id === a.id);
      if (r) r.name = a.name;
      return structuredClone(r);
    },
    recorder_set_favorite: (a) => {
      const r = recordings.find((x) => x.id === a.id);
      if (r) r.favorite = a.favorite;
      return structuredClone(r);
    },
    media_stream_url: (a) => fileUrl(a.path),
    recorder_thumbnail: () => cfg.frames[0] ?? null,
    recorder_waveform: (a) => {
      const r = recordings.find((x) => x.id === a.id);
      const len = r?.duration_ms ?? TAKE_LEN;
      return { peaks: Array.from({ length: 240 }, (_, i) => 40 + ((i * 37) % 160)), start_ms: 0, duration_ms: len, first_click_ms: null, pyramid: null };
    },
    recorder_track_waveform: () => ({ peaks: [], start_ms: 0, duration_ms: 0, first_click_ms: null, pyramid: null }),
    recorder_media_waveform: (a) => {
      const m = [...stores.values()].flatMap((s) => s.media).find((x) => x.id === a.id);
      return { peaks: Array.from({ length: 80 }, (_, i) => 30 + ((i * 53) % 180)), start_ms: 0, duration_ms: m?.duration_ms ?? 0, first_click_ms: null, pyramid: null };
    },
    recorder_filmstrip: (a) => ({ frames: Array.from({ length: Math.max(1, Math.min(a.count ?? 4, 24)) }, (_, i) => cfg.frames[i % cfg.frames.length]), fps: 25, aspect: 16 / 9 }),
    recorder_media_filmstrip: (a) => ({ frames: Array.from({ length: Math.max(1, Math.min(a.count ?? 4, 24)) }, (_, i) => cfg.frames[i % cfg.frames.length]), fps: 25, aspect: 16 / 9 }),
    recorder_timeline_get: (a) => viewOf(a.id),
    recorder_timeline_apply: async (a) => {
      if (mock.gate) await mock.gate.wait;
      const s = storeOf(a.id);
      if (!Array.isArray(a.ops)) throw new Error('invalid type: expected a sequence');
      a.ops.forEach((op: Any, i: number) => checkInts(op, `ops[${i}]`));
      if (a.baseRev !== null && a.baseRev !== undefined && a.baseRev !== s.rev)
        throw new Error(`${STALE}: it is at revision ${s.rev}, this edit was based on ${a.baseRev} — reload`);
      const { clipOps } = await ops();
      s.doc = clipOps.normalizeDoc(clipOps.applyOpsStrict(s.doc, a.ops, boundsOf(s)));
      s.rev += 1;
      s.stored = true;
      const v = viewOf(a.id);
      emit('recorder:timeline', v);
      return v;
    },
    recorder_timeline_put: async (a) => {
      const s = storeOf(a.id);
      checkDoc(a.doc);
      if (a.baseRev !== null && a.baseRev !== undefined && a.baseRev !== s.rev)
        throw new Error(`${STALE}: it is at revision ${s.rev}, this edit was based on ${a.baseRev} — reload`);
      const { clipOps } = await ops();
      s.doc = clipOps.normalizeDoc(a.doc);
      s.rev += 1;
      s.stored = true;
      const v = viewOf(a.id);
      emit('recorder:timeline', v);
      return v;
    },
    recorder_timeline_reset: (a) => {
      const s = storeOf(a.id);
      const r = recordings.find((x) => x.id === a.id);
      s.doc = defaultDoc(r);
      s.stored = false;
      const v = viewOf(a.id);
      emit('recorder:timeline', v);
      return v;
    },
    recorder_media_import: async (a) => {
      const { takeId, path, atMs } = a.args ?? {};
      checkInts({ at_ms: atMs }, 'args');
      const s = storeOf(takeId);
      const base = String(path).split('/').pop() ?? 'file';
      const isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(base);
      const id = `m${s.media.length}`;
      const m = {
        kind: 'media',
        id,
        name: base.replace(/\.[^.]+$/, ''),
        file_path: `/mock/recordings/media/${isVideo ? 'import.mp4' : 'clip.wav'}`,
        duration_ms: isVideo ? 4000 : 6000,
        has_video: isVideo,
        has_audio: true,
      };
      s.media.push(m);
      const { clipOps, mediaOps } = await ops();
      const placed = mediaOps.placeMediaOps(s.doc, m, atMs ?? 0);
      s.doc = clipOps.normalizeDoc(clipOps.applyOpsStrict(s.doc, placed, boundsOf(s)));
      s.rev += 1;
      s.stored = true;
      const v = viewOf(takeId);
      emit('recorder:timeline', v);
      return v;
    },
    recorder_track_fx_status: (a) => mock.fxStatus(a.takeId),
    recorder_track_fx_freeze: (a) => mock.fxStatus(a.takeId),
    recorder_track_fx_audition_start: () => null,
    recorder_track_fx_audition_stop: () => null,
    recorder_track_fx_open_editor: () => null,
    recorder_track_fx_close_editors: () => null,
  };

  const callbacks = new Map<number, (v: unknown) => void>();
  let nextCb = 1;
  (window as Any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  (window as Any).__TAURI_INTERNALS__ = {
    // Handlers stay functions (the event mock calls them directly); channels
    // created through `transformCallback` get an id.
    transformCallback: (cb: (v: unknown) => void) => {
      const id = nextCb++;
      callbacks.set(id, cb);
      return cb ?? id;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc: (p: string) => fileUrl(p),
    invoke: async (cmd: string, args: Any = {}) => {
      // JSON copy: listen handlers are functions (dropped), raw bodies too.
      const copy = args instanceof Uint8Array ? {} : JSON.parse(JSON.stringify(args ?? {}));
      calls.push({ cmd, args: copy, t: performance.now() - t0 });
      const h = handlers[cmd];
      return h ? h(args) : null;
    },
    plugins: {},
    metadata: {
      currentWindow: { label: 'popup' },
      currentWebview: { label: 'popup', windowLabel: 'popup' },
    },
  };
};
