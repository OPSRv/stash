import { PageCanvas } from '../../shared/ui/PageCanvas';
import { InboxPanel } from './sections/InboxPanel';

/// Inbox-only Telegram view. Connection/alerts/memory/prompt live in
/// Settings → Telegram (reachable from the Bot card's gear) — the inbox
/// stays here because it's the one surface the user reaches for
/// repeatedly, and forcing a second hop through Settings every time would
/// be punishing. Layout: summary column (counts + bot status) beside the
/// message-thread card.
export function TelegramShell() {
  return (
    <PageCanvas scroll={false}>
      <InboxPanel />
    </PageCanvas>
  );
}
