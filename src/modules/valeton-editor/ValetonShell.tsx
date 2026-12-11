import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
// Cross-module import (deliberate trade-off): the Metronome no longer has its
// own tab — it is hosted here, inside the Valeton editor. The module still
// lives under `src/modules/metronome/` and keeps its own Rust state + agent
// surface; we only borrow its shell for rendering. See CLAUDE.md "Modularity".
import { MetronomeShell } from '../metronome/MetronomeShell';
// Cross-module import (deliberate trade-off): same hosting arrangement as the
// Metronome/Recorder — the circle of fifths is its own module under
// `src/modules/circle-of-fifths/` (own store, theory libs, Rust command) but
// has no tab; the `Circle` toolbar button shows it here. Lazy so the whole
// module stays off-heap until first opened. See CLAUDE.md "Modularity".
const CircleShell = lazy(() =>
  import('../circle-of-fifths').then((m) => ({ default: m.CircleShell })),
);
// Cross-module import (deliberate trade-off): the drum machine is its own
// module under `src/modules/drums/` (own Rust state + agent surface) with no
// tab; the `Drums` toolbar button shows it here. Lazy, and kept mounted once
// visited (hidden, not unmounted) so a groove keeps playing while you edit
// the pedal chain. See CLAUDE.md "Modularity".
const DrumsShell = lazy(() => import('../drums').then((m) => ({ default: m.DrumsShell })));
// Cross-module import (deliberate trade-off): same arrangement as the
// Metronome above — the Recorder is its own module (own SQLite store, audio
// dir, agent surface under `src/modules/recorder/`) but has no tab; we host
// its shell here in the tools bay (audio + camera takes; the click / drums
// reach it through `shared/audio/backingBus`). See CLAUDE.md "Modularity".
import { RecorderShell } from '../recorder/RecorderShell';
import { onDeviceDisconnected, onRx, usbPresent } from './api';
import { EffectCard } from './components/EffectCard';
import { LiveView } from './components/LiveView';
import { LoadModal } from './components/modals/LoadModal';
import { PatchModal } from './components/modals/PatchModal';
import { PresetAiModal } from './components/modals/PresetAiModal';
import { SettingsModal } from './components/modals/SettingsModal';
import { TunerModal } from './components/modals/TunerModal';
import { SignalChain } from './components/SignalChain';
import { Toolbar } from './components/Toolbar';
import { CenterSpinner } from '../../shared/ui/CenterSpinner';
import { PageCanvas } from '../../shared/ui/PageCanvas';
import { tapTempo, toggleBlock } from './lib/actions';
import { BLOCK_BY_KEY } from './lib/blocks';
import { confirmHandshake } from './lib/connection';
import { onDisconnected } from './lib/bluetooth';
import { connectMidi, disconnectMidi, handleMIDIMessage } from './lib/midi';
import { handleNotification } from './lib/bluetooth';
import {
  applyValetonRemote,
  needsResult,
  remoteResult,
  type RemoteResult,
  type ValetonRemote,
} from './lib/remote';
import {
  copyBlock,
  copyPresetJson,
  pasteBlock,
  pastePresetJson,
} from './lib/blockClipboard';
import { useNotify } from './components/useNotify';
import { runtime } from './lib/runtime';
import { nextPatch, prevPatch } from './lib/transport';
import { getState, setState, useStore } from './store/store';
import type { BlockKey } from './store/types';
import './valeton.css';

// клавіша (code) → блок ефекту (цифри + QWERTYUIOP, як у vanilla)
const KEY_TO_BLOCK: Record<string, BlockKey> = {
  Digit1: 'nr',
  KeyQ: 'nr',
  Digit2: 'pre',
  KeyW: 'pre',
  Digit3: 'dst',
  KeyE: 'dst',
  Digit4: 'ns',
  KeyR: 'ns',
  Digit5: 'amp',
  KeyT: 'amp',
  Digit6: 'cab',
  KeyY: 'cab',
  Digit7: 'eq',
  KeyU: 'eq',
  Digit8: 'mod',
  KeyI: 'mod',
  Digit9: 'dly',
  KeyO: 'dly',
  Digit0: 'rvb',
  KeyP: 'rvb',
};

export const ValetonShell = () => {
  const liveView = useStore((s) => s.liveView);
  const circleView = useStore((s) => s.circleView);
  const drumsView = useStore((s) => s.drumsView);
  const fullWidth = liveView || circleView || drumsView;
  // Drums mounts on first open (or first assistant command) and then stays.
  const [drumsMounted, setDrumsMounted] = useState(false);
  if (drumsView && !drumsMounted) setDrumsMounted(true);
  const openCard = useStore((s) => s.openCard);
  const [previewHost, setPreviewHost] = useState<HTMLDivElement | null>(null);

  const [showSettings, setShowSettings] = useState(false);
  const [showPatch, setShowPatch] = useState(false);
  const [showTuner, setShowTuner] = useState(false);
  const [tunerLive, setTunerLive] = useState(false);
  const [showPresetAi, setShowPresetAi] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const notify = useNotify();

  // Assistant drives the drum machine (`drums:remote`, emitted with re-tries
  // until acked): mount DrumsShell so it can apply + ack, and bring the
  // Drums view forward for anything but a pure status probe.
  useEffect(() => {
    const un = listen<{ action?: string | null }>('drums:remote', (e) => {
      setDrumsMounted(true);
      if (e.payload?.action !== 'status' && !getState().drumsView) {
        setState({ drumsView: true, liveView: false, circleView: false });
      }
    });
    return () => {
      void un.then((f) => f());
    };
  }, []);

  // Підписка на вхідні байти від Rust-моста + раптове від'єднання пристрою.
  useEffect(() => {
    const unRx = onRx(({ transport, bytes }) => {
      confirmHandshake(); // перша відповідь пристрою підтверджує живе підключення
      if (transport === 'usb') handleMIDIMessage(bytes);
      else handleNotification(bytes);
    });
    const unDc = onDeviceDisconnected(() => {
      if (getState().transport === 'usb') disconnectMidi();
      else onDisconnected();
    });
    return () => {
      unRx.then((f) => f());
      unDc.then((f) => f());
    };
  }, []);

  // Авто-підключення по USB: тихо опитуємо наявність порту GP-5 і конектимось,
  // щойно процесор з'являється — не лише при першому відкритті вкладки, а й коли
  // його вмикають уже після запуску програми. Поки пристрою немає, нічого не
  // логуємо (інакше «No GP-5 detected» спамив би щотіку). Поки підключені /
  // в процесі / на іншому транспорті (BLE) — не втручаємось.
  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      // Вкладка прихована (шел лишається змонтованим на інших вкладках) —
      // не ганяємо CoreMIDI-пробу даремно.
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const s = getState();
      if (s.connected || s.connecting || s.transport) return;
      if ((await usbPresent()) && !stopped) {
        const cur = getState();
        if (!cur.connected && !cur.connecting && !cur.transport) connectMidi();
      }
    };
    void tick(); // негайна спроба при відкритті (миттєвий конект, якщо вже ввімкнено)
    const id = setInterval(() => void tick(), 2000);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, []);

  // Асистент / CLI може відкрити тюнер (і задати стрій) через `tuner:remote`.
  // Сам стрій застосовує TunerShell усередині модалки; тут лише відкриваємо її.
  useEffect(() => {
    const un = listen('tuner:remote', () => setShowTuner(true));
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, []);

  // Асистент / CLI може керувати редактором (вибір патча, темп, перемикання
  // блоків, AI-тон, збереження) через `valeton:remote`. Дії виконуються тими
  // ж хелперами з actions.ts, що й ручне редагування.
  // Rust re-emits until acked (lazy first mount), so ack on receipt and
  // dedupe repeats by `ack_id`.
  const lastValetonAckRef = useRef<number | null>(null);
  // Кешована відповідь останнього запиту з результатом — для повторного ack,
  // якщо Rust перевипустив подію вже після виконання.
  const lastResultRef = useRef<{ ackId: number; result: RemoteResult } | null>(null);
  useEffect(() => {
    const ack = (ackId: number, extra: object = {}) => {
      try {
        void emit('valeton:remote:ack', { ack_id: ackId, ...extra }).catch(() => {});
      } catch {
        // Event bridge unavailable (tests / plain Vite) — Rust just times out.
      }
    };
    const un = listen<ValetonRemote>('valeton:remote', (e) => {
      const ackId = typeof e.payload.ack_id === 'number' ? e.payload.ack_id : null;
      const isNew = ackId === null || ackId !== lastValetonAckRef.current;
      lastValetonAckRef.current = ackId;

      if (needsResult(e.payload)) {
        // Асистенту потрібна відповідь: ack лише після виконання.
        if (isNew) {
          void remoteResult(e.payload).then((result) => {
            if (ackId === null) return;
            lastResultRef.current = { ackId, result };
            ack(ackId, { result });
          });
        } else if (ackId !== null && lastResultRef.current?.ackId === ackId) {
          ack(ackId, { result: lastResultRef.current.result });
        }
        return;
      }

      if (isNew) void applyValetonRemote(e.payload);
      if (ackId !== null) ack(ackId);
    });
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, []);

  // клавіатурні шорткати — лише коли вкладка редактора видима (оболонка
  // лишається змонтованою на інших вкладках, тож слухач на document інакше
  // ловив би натискання глобально).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const tag = (document.activeElement?.tagName ?? '').toUpperCase();
      const inField =
        /^(INPUT|SELECT|TEXTAREA)$/.test(tag) ||
        (document.activeElement as HTMLElement | null)?.isContentEditable ===
          true;

      // Поки фокус у текстовому полі (напр. модалка AI-пресета) — жодних
      // шорткатів редактора: інакше літери перемикають блоки, а Space
      // тригерить tap-tempo прямо під час набору.
      if (inField) return;

      // No editor shortcuts while the Circle view is up: arrows walk the
      // circle of fifths there (CircleShell's own listener), and letters /
      // Space would surprise-toggle blocks or tap the tempo.
      if (getState().circleView || getState().drumsView) return;

      // ⌘C / ⌘V — копіювати/вставити налаштування відкритого блока;
      // ⌘⇧C / ⌘⇧V — увесь патч як JSON через системний буфер.
      if (
        e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.code === 'KeyC' || e.code === 'KeyV')
      ) {
        const copy = e.code === 'KeyC';
        // Виділений текст (статус-бар тощо) — лишаємо звичайне ⌘C.
        if (copy && window.getSelection()?.toString()) return;
        const s = getState();
        if (s.locked) return;
        e.preventDefault();
        if (e.shiftKey) void notify(copy ? copyPresetJson : pastePresetJson);
        else if (!s.liveView)
          void notify(() => (copy ? copyBlock(s.openCard) : pasteBlock(s.openCard)));
        return;
      }
      // Інші ⌘-комбінації не повинні перемикати блоки (⌘O, ⌘P …).
      if (e.metaKey || e.ctrlKey) return;

      const block = KEY_TO_BLOCK[e.code];
      if (block) {
        e.preventDefault();
        const s = getState();
        if (!s.locked)
          toggleBlock(block, !s.enabled[BLOCK_BY_KEY[block].index]);
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        tapTempo();
      } else if (e.code === 'PageDown') {
        e.preventDefault();
        nextPatch();
      } else if (e.code === 'PageUp') {
        e.preventDefault();
        prevPatch();
      } else if (e.code === 'ArrowLeft' && !inField) {
        e.preventDefault();
        prevPatch();
      } else if (e.code === 'ArrowRight' && !inField) {
        e.preventDefault();
        nextPatch();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [notify]);

  // скидання tap-буфера (порт setInterval 500мс)
  useEffect(() => {
    const id = setInterval(() => {
      if (
        runtime.taps.length &&
        Date.now() - runtime.taps[runtime.taps.length - 1] > 3000
      ) {
        runtime.taps = [];
      }
    }, 500);
    return () => clearInterval(id);
  }, []);

  const card = BLOCK_BY_KEY[openCard];

  return (
    <div ref={rootRef} className="valeton-root h-full">
      <PageCanvas scroll={false} ariaLabel="Valeton GP-5 editor">
        {/* Floating header row: status · patch · levels · actions · view. */}
        <Toolbar
          onOpenPatch={() => setShowPatch(true)}
          onOpenSettings={() => setShowSettings(true)}
          onOpenTuner={() => setShowTuner(true)}
          onOpenPresetAi={() => setShowPresetAi(true)}
          tunerLive={tunerLive}
          onToggleTuner={() => setTunerLive((v) => !v)}
        />

        <main className="relative flex min-h-0 flex-1 flex-col">
          {drumsMounted && (
            <div hidden={!drumsView} className={drumsView ? 'flex min-h-0 flex-1 flex-col' : undefined}>
              <Suspense fallback={<CenterSpinner />}>
                <DrumsShell />
              </Suspense>
            </div>
          )}
          {drumsView ? null : liveView ? (
            <LiveView />
          ) : circleView ? (
            <Suspense fallback={<CenterSpinner />}>
              <CircleShell />
            </Suspense>
          ) : null}
          {/* Chain + tools stay mounted (hidden, not unmounted) behind the
              other views, so a take keeps recording and the click keeps
              ticking while you switch to the drum machine and back.
              Composition for 1500×860: left column = signal chain (hero, 5×2)
              over the metronome + recorder cards; right column = the open
              block's parameter card at full height. */}
          <div
            hidden={fullWidth}
            className={
              fullWidth
                ? undefined
                : 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_420px] gap-(--sp-gap)'
            }
          >
            <div className="flex min-h-0 flex-col gap-(--sp-gap)">
              <div className="flex h-[316px] shrink-0 flex-col">
                <SignalChain />
              </div>
              <div className="grid min-h-0 flex-1 grid-cols-2 gap-(--sp-gap)">
                <section aria-label="Metronome" className="flex min-h-0 min-w-0">
                  <MetronomeShell embedded />
                </section>
                <section aria-label="Recorder" className="flex min-h-0 min-w-0">
                  <RecorderShell embedded previewHost={previewHost} />
                </section>
              </div>
            </div>
            <aside className="min-h-0" aria-label="Block parameters">
              <EffectCard key={card.key} block={card} />
            </aside>
          </div>
          {/* Overlay layer for the recorder's floating camera preview — spans
              every view (chain, drums, live, circle) so the framing stays in
              sight. Click-through except for the preview itself. */}
          <div ref={setPreviewHost} className="pointer-events-none absolute inset-0 z-20" />
        </main>
      </PageCanvas>

      <SettingsModal
        open={showSettings}
        onClose={() => setShowSettings(false)}
      />
      <PatchModal open={showPatch} onClose={() => setShowPatch(false)} />
      <PresetAiModal
        open={showPresetAi}
        onClose={() => setShowPresetAi(false)}
      />
      <TunerModal open={showTuner} onClose={() => setShowTuner(false)} />
      <LoadModal />
    </div>
  );
};
