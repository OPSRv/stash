import { useEffect, useRef } from 'react';
import type { ActivityTarget } from './activityStore';

/// Deep-link navigation: "go to tab X, and inside it to section Y".
///
/// Rides the existing `stash:navigate` channel. Without a section the detail
/// stays a bare tab-id string (exactly what every other dispatcher sends);
/// with one it is `{ tabId, section }`, which PopupShell already accepts
/// (it reads `tabId`) and the payload listeners (Converter / Separator) ignore
/// because there is no `file`.
///
/// The target tab may still be lazy-loading when the event fires, so the
/// section is also parked in a per-tab slot that the receiver drains on mount
/// (same race fix as `settings/pendingSettingsSection.ts`).

const pending = new Map<string, string>();

export const navigateTo = ({ tab, section }: ActivityTarget): void => {
  if (section) pending.set(tab, section);
  window.dispatchEvent(
    new CustomEvent('stash:navigate', {
      detail: section ? { tabId: tab, section } : tab,
    }),
  );
};

/** Receiver side: calls `onSection` with the requested section of `tab` —
 *  once on mount for a request parked before the tab loaded, and live for
 *  every later request while mounted. */
export const useSectionRequest = (tab: string, onSection: (section: string) => void): void => {
  const ref = useRef(onSection);
  ref.current = onSection;
  useEffect(() => {
    const take = () => {
      const section = pending.get(tab);
      if (section === undefined) return;
      pending.delete(tab);
      ref.current(section);
    };
    take();
    const onNavigate = (e: Event) => {
      const detail = (e as CustomEvent<unknown>).detail;
      if (detail && typeof detail === 'object' && (detail as { tabId?: unknown }).tabId === tab) {
        take();
      }
    };
    window.addEventListener('stash:navigate', onNavigate);
    return () => window.removeEventListener('stash:navigate', onNavigate);
  }, [tab]);
};
